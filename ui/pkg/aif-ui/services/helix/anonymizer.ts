// Helix Anonymizer: finds PII in a text column of a CSV or Parquet file and
// replaces it (redact, annotate, hash, substitute) or rewrites the whole text.
// The pipeline has twelve model roles; this layer collapses them to two
// choices, an entity detector (GLiNER-style NER endpoint) and one LLM for the
// other roles. When the detector is a chat model its output doesn't parse,
// and the validator and augmenter LLM still find the entities.
// Preview streams NDJSON (at most 10 rows); jobs write dataset.parquet and
// trace.parquet into the job's fileset under the `artifacts` result.
import { helixFetch, helixJobs, helixRawFetch, readNdjson, type HelixInstance } from './helix-client';
import type { ModelChoice } from './data-designer';

export const ANON_COLLECTION = 'jobs/run';
export const ANON_PREVIEW_MAX_RECORDS = 10;

const DETECTOR_ALIAS = 'detector';
const LLM_ALIAS = 'llm';
const MODEL_TIMEOUT_SECONDS = 500;

const DETECTION_ROLES = ['entity_validator', 'entity_augmenter', 'latent_detector'];
const REPLACE_ROLE = 'replacement_generator';
const REWRITE_ROLES = ['domain_classifier', 'disposition_analyzer', 'meaning_extractor', 'qa_generator', 'rewriter', 'repairer', 'evaluator'];

export type Strategy = 'redact' | 'annotate' | 'hash' | 'substitute' | 'rewrite';
export type RiskTolerance = 'minimal' | 'low' | 'moderate' | 'high';

export const STRATEGIES: { value: Strategy; label: string; description: string; template?: string }[] = [
  {
    value: 'redact', label: 'Redact', template: '[REDACTED_{label}]', description: 'Replace each entity with a label marker. The original text is removed.',
  },
  {
    value: 'annotate', label: 'Annotate', template: '<{text}, {label}>', description: 'Tag each entity with its label and keep the text. Useful for review.',
  },
  {
    value: 'hash', label: 'Hash', template: '<{label}_{digest}>', description: 'Replace each entity with a deterministic hash, so the same value always maps to the same token.',
  },
  { value: 'substitute', label: 'Substitute', description: 'Replace entities with realistic fake values written by the LLM.' },
  { value: 'rewrite', label: 'Rewrite', description: 'Rewrite the whole text to remove explicit and inferable identifiers while keeping its meaning.' },
];

export const RISK_TOLERANCES: RiskTolerance[] = ['minimal', 'low', 'moderate', 'high'];

export interface AnonymizerSpec {
  config:           Record<string, unknown>;
  data:             { source: string; text_column?: string; data_summary?: string };
  model_configs:    Record<string, unknown>[];
  selected_models:  Record<string, Record<string, string>>;
}

export interface AnonymizerJob {
  id?:         string;
  name:        string;
  workspace:   string;
  status:      string;
  created_at?: string;
  spec?:       { request?: AnonymizerSpec };
}

export interface AnonForm {
  source:        string;
  textColumn:    string;
  dataSummary?:  string;
  strategy:      Strategy;
  template?:     string;
  digestLength?: number;
  instructions?: string;
  riskTolerance: RiskTolerance;
  // Empty means the server's default label set
  entityLabels:  string[];
  threshold?:    number;
  detector:      ModelChoice | null;
  llm:           ModelChoice | null;
  temperature:   number;
  maxTokens:     number;
}

export function anonymizerJobs(inst: HelixInstance, workspace: string) {
  return helixJobs(inst, 'anonymizer', workspace, ANON_COLLECTION);
}

export function deleteAnonymizerJob(inst: HelixInstance, workspace: string, name: string): Promise<void> {
  return helixFetch<void>(inst, `/apis/anonymizer/v2/workspaces/${ encodeURIComponent(workspace) }/${ ANON_COLLECTION }/${ encodeURIComponent(name) }`, { method: 'DELETE' });
}

export async function listEntityLabels(inst: HelixInstance, workspace: string): Promise<string[]> {
  const res = await helixFetch<{ data: string[] }>(inst, `/apis/anonymizer/v2/workspaces/${ encodeURIComponent(workspace) }/entity-labels`);
  return [...(res.data || [])].sort();
}

/** GLiNER and privacy-filter models are the known NER detectors. */
export function isDetectorModel(m: ModelChoice): boolean {
  return /gliner|privacy[-_ ]?filter/i.test(`${ m.model } ${ m.label }`);
}

export function anonymizerErrors(f: AnonForm): string[] {
  const errors: string[] = [];
  if (!f.source.trim()) errors.push('Choose an input file');
  if (!f.textColumn.trim()) errors.push('Name the text column');
  if (!f.detector) errors.push('Choose an entity detector model');
  if (!f.llm) errors.push('Choose an LLM');
  if (f.strategy === 'hash' && f.template && !f.template.includes('{digest}')) errors.push('The hash template needs {digest}');

  return errors;
}

function buildStrategy(f: AnonForm): Record<string, unknown> {
  const template = f.template?.trim();
  switch (f.strategy) {
    case 'redact':
    case 'annotate':
      return { replace: { kind: f.strategy, ...(template ? { format_template: template } : {}) } };
    case 'hash':
      return {
        replace: {
          kind: 'hash', ...(template ? { format_template: template } : {}), ...(f.digestLength ? { digest_length: f.digestLength } : {})
        }
      };
    case 'substitute':
      return { replace: { kind: 'substitute', ...(f.instructions?.trim() ? { instructions: f.instructions.trim() } : {}) } };
    case 'rewrite':
      return { rewrite: { risk_tolerance: f.riskTolerance, ...(f.instructions?.trim() ? { instructions: f.instructions.trim() } : {}) } };
  }
}

export function buildAnonymizerSpec(f: AnonForm): AnonymizerSpec {
  const detect: Record<string, unknown> = {};
  if (f.entityLabels.length) detect.entity_labels = f.entityLabels;
  if (f.threshold !== undefined && f.threshold !== null && `${ f.threshold }` !== '') detect.gliner_threshold = Number(f.threshold);

  const llmRoles = Object.fromEntries(DETECTION_ROLES.map(r => [r, LLM_ALIAS]));
  const selected: AnonymizerSpec['selected_models'] = { detection: { entity_detector: DETECTOR_ALIAS, ...llmRoles } };
  // Rewrite reuses the replacement generator, so both need it
  if (f.strategy === 'substitute' || f.strategy === 'rewrite') selected.replace = { [REPLACE_ROLE]: LLM_ALIAS };
  if (f.strategy === 'rewrite') selected.rewrite = Object.fromEntries(REWRITE_ROLES.map(r => [r, LLM_ALIAS]));

  return {
    config: { ...(Object.keys(detect).length ? { detect } : {}), ...buildStrategy(f) },
    data:   {
      source:      f.source.trim(),
      text_column: f.textColumn.trim(),
      ...(f.dataSummary?.trim() ? { data_summary: f.dataSummary.trim() } : {}),
    },
    model_configs: [
      // The detector takes labels and a threshold, not sampling parameters
      {
        alias: DETECTOR_ALIAS, provider: f.detector?.provider, model: f.detector?.model, inference_parameters: { timeout: MODEL_TIMEOUT_SECONDS }
      },
      {
        alias:                LLM_ALIAS,
        provider:             f.llm?.provider,
        model:                f.llm?.model,
        inference_parameters: {
          timeout: MODEL_TIMEOUT_SECONDS, temperature: Number(f.temperature), top_p: 0.95, max_tokens: Number(f.maxTokens)
        },
      },
    ],
    selected_models: selected,
  };
}

// ── Preview ─────────────────────────────────────────────────────────────────

export interface AnonPreviewResult {
  records: Record<string, unknown>[];
  failed:  Record<string, unknown>[];
}

export async function previewAnonymizer(
  inst: HelixInstance, workspace: string, spec: AnonymizerSpec, numRecords: number,
  onLog: (level: string, message: string) => void, signal?: AbortSignal,
): Promise<AnonPreviewResult> {
  const res = await helixRawFetch(inst, `/apis/anonymizer/v2/workspaces/${ encodeURIComponent(workspace) }/preview`, {
    method:  'POST',
    body:    JSON.stringify({ ...spec, num_records: Math.min(Math.max(numRecords, 1), ANON_PREVIEW_MAX_RECORDS) }),
    headers: { Accept: 'application/x-ndjson, application/json' },
    signal,
  });
  const out: AnonPreviewResult = { records: [], failed: [] };
  let failure: string | null = null;
  await readNdjson(res, (item) => {
    const f = item as Record<string, any>;
    switch (f?.kind) {
      case 'log':             onLog(f.level, f.message); break;
      case 'preview_dataset': out.records = f.records || []; break;
      case 'failed_records':  out.failed = f.records || []; break;
      case 'error':           failure = f.message || 'Preview failed'; break;
    }
  }, signal);
  if (failure) throw new Error(failure);
  return out;
}

// ── Records ─────────────────────────────────────────────────────────────────

export interface AnonEntity { value: string; label: string; source?: string; score?: number }

/** The anonymized text: `<col>_replaced` for replace strategies, `<col>_rewritten` for rewrite. */
export function outputText(record: Record<string, unknown>, textColumn: string): string {
  const v = record[`${ textColumn }_replaced`] ?? record[`${ textColumn }_rewritten`];
  return v === undefined || v === null ? '' : String(v);
}

export function recordEntities(record: Record<string, unknown>): AnonEntity[] {
  const fe = record.final_entities as { entities?: AnonEntity[] } | undefined;
  return fe?.entities || [];
}

/** Splits `text_with_spans` (`<label>value</label>`) into plain and labelled runs. */
export function spanSegments(tagged: string): { text: string; label?: string }[] {
  const out: { text: string; label?: string }[] = [];
  const re = /<([a-z0-9_]+)>([\s\S]*?)<\/\1>/g;
  let last = 0;
  let m;
  while ((m = re.exec(tagged))) {
    if (m.index > last) out.push({ text: tagged.slice(last, m.index) });
    out.push({ text: m[2], label: m[1] });
    last = m.index + m[0].length;
  }
  if (last < tagged.length) out.push({ text: tagged.slice(last) });

  return out;
}
