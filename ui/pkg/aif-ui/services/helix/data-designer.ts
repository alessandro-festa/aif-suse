// Helix Data Designer: synthetic datasets from a column config. Samplers run
// locally in the job; LLM columns call a model through the inference gateway
// by provider (`workspace/provider`) and the provider's served model name.
// Preview streams NDJSON frames (at most 10 rows); jobs write parquet into the
// job's fileset under the `artifacts` result, plus an `analysis` profile.
import { helixFetch, helixJobs, helixRawFetch, readNdjson, type HelixInstance } from './helix-client';
import type { HelixProvider } from './models';

export const DD_COLLECTION = 'jobs/create';
export const PREVIEW_MAX_RECORDS = 10;
const MODEL_ALIAS = 'default';

export interface DataDesignerJob {
  id?:         string;
  name:        string;
  workspace:   string;
  status:      string;
  created_at?: string;
  spec?:       { job_config?: { num_records?: number; config?: DataDesignerConfig } };
}

export interface DataDesignerConfig {
  columns:        Record<string, unknown>[];
  model_configs?: Record<string, unknown>[];
  [key: string]:  unknown;
}

export interface ColumnStatistic {
  column_name:           string;
  column_type?:          string;
  sampler_type?:         string;
  simple_dtype?:         string;
  num_records?:          number;
  num_null?:             number;
  num_unique?:           number;
  output_tokens_mean?:   number;
  distribution?:         { histogram?: { categories?: unknown[]; counts?: number[] } } | null;
}

export interface DatasetAnalysis {
  num_records:        number;
  target_num_records: number;
  column_statistics:  ColumnStatistic[];
}

export interface JobResult {
  name:          string;
  artifact_url:  string;
}

export function dataDesignerJobs(inst: HelixInstance, workspace: string) {
  return helixJobs(inst, 'data-designer', workspace, DD_COLLECTION);
}

export function deleteDataDesignerJob(inst: HelixInstance, workspace: string, name: string): Promise<void> {
  return helixFetch<void>(inst, `/apis/data-designer/v2/workspaces/${ encodeURIComponent(workspace) }/${ DD_COLLECTION }/${ encodeURIComponent(name) }`, { method: 'DELETE' });
}

// ── Models ──────────────────────────────────────────────────────────────────

export interface ModelChoice {
  provider: string;
  model:    string;
  label:    string;
}

/** One choice per served model; `served_models` holds strings or `{served_model_name, model_entity_id}`. */
export function modelChoices(providers: HelixProvider[]): ModelChoice[] {
  return providers.flatMap((p) => {
    const provider = `${ p.workspace }/${ p.name }`;
    return ((p.served_models || []) as unknown[]).map((m) => {
      const model = typeof m === 'string' ? m : (m as any)?.served_model_name;
      const entity = typeof m === 'string' ? '' : (m as any)?.model_entity_id;
      return model ? { provider, model, label: `${ entity || model } (${ p.name })` } : null;
    }).filter((c): c is ModelChoice => !!c);
  });
}

// ── Builder ─────────────────────────────────────────────────────────────────

export type ColumnKind = 'category' | 'uniform' | 'uuid' | 'person' | 'datetime' | 'expression' | 'llm-text';

export const COLUMN_KINDS: { kind: ColumnKind; label: string; llm?: boolean }[] = [
  { kind: 'category', label: 'Category (pick from a list)' },
  { kind: 'uniform', label: 'Number (uniform range)' },
  { kind: 'person', label: 'Person (name, age, city, …)' },
  { kind: 'datetime', label: 'Date' },
  { kind: 'uuid', label: 'ID' },
  { kind: 'expression', label: 'Expression (Jinja over other columns)' },
  { kind: 'llm-text', label: 'LLM text', llm: true },
];

export interface BuilderColumn {
  name:   string;
  kind:   ColumnKind;
  values?: string;   // category: comma-separated
  low?:    number;
  high?:   number;
  decimals?: number | null;
  locale?: string;
  start?:  string;
  end?:    string;
  expr?:   string;
  prompt?: string;
  systemPrompt?: string;
}

export interface BuilderForm {
  model:       ModelChoice | null;
  temperature: number;
  maxTokens:   number;
  columns:     BuilderColumn[];
}

function sampler(name: string, type: string, params: Record<string, unknown>) {
  return { name, column_type: 'sampler', sampler_type: type, params: { sampler_type: type, ...params } };
}

export function buildColumn(c: BuilderColumn): Record<string, unknown> {
  switch (c.kind) {
    case 'category':
      return sampler(c.name, 'category', { values: (c.values || '').split(',').map(v => v.trim()).filter(Boolean) });
    case 'uniform':
      return sampler(c.name, 'uniform', { low: Number(c.low ?? 0), high: Number(c.high ?? 1), ...(c.decimals !== null && c.decimals !== undefined ? { decimal_places: Number(c.decimals) } : {}) });
    case 'person':
      return sampler(c.name, 'person_from_faker', { locale: c.locale || 'en_US' });
    case 'datetime':
      return sampler(c.name, 'datetime', { start: c.start || '', end: c.end || '' });
    case 'uuid':
      return sampler(c.name, 'uuid', { short_form: true });
    case 'expression':
      return { name: c.name, column_type: 'expression', expr: c.expr || '' };
    case 'llm-text':
      return {
        name: c.name, column_type: 'llm-text', model_alias: MODEL_ALIAS, prompt: c.prompt || '',
        ...(c.systemPrompt ? { system_prompt: c.systemPrompt } : {}),
      };
  }
}

/** Problems that would make the server reject the config, per column. */
export function builderErrors(form: BuilderForm): string[] {
  const errs: string[] = [];
  const names = new Set<string>();
  if (!form.columns.length) errs.push('Add at least one column');
  form.columns.forEach((c, i) => {
    const label = c.name || `Column ${ i + 1 }`;
    if (!c.name.trim()) errs.push(`${ label }: a name is required`);
    else if (names.has(c.name)) errs.push(`${ label }: duplicate name`);
    names.add(c.name);
    if (c.kind === 'category' && !(c.values || '').split(',').some(v => v.trim())) errs.push(`${ label }: add at least one value`);
    if (c.kind === 'uniform' && Number(c.low) >= Number(c.high)) errs.push(`${ label }: low must be below high`);
    if (c.kind === 'datetime' && (!c.start || !c.end)) errs.push(`${ label }: start and end dates are required`);
    if (c.kind === 'expression' && !c.expr?.trim()) errs.push(`${ label }: an expression is required`);
    if (c.kind === 'llm-text' && !c.prompt?.trim()) errs.push(`${ label }: a prompt is required`);
  });
  if (form.columns.some(c => c.kind === 'llm-text') && !form.model) errs.push('LLM columns need a model');
  return errs;
}

export function buildConfig(form: BuilderForm): DataDesignerConfig {
  const config: DataDesignerConfig = { columns: form.columns.map(buildColumn) };
  if (form.model && form.columns.some(c => c.kind === 'llm-text')) {
    config.model_configs = [{
      alias:                MODEL_ALIAS,
      provider:             form.model.provider,
      model:                form.model.model,
      inference_parameters: { generation_type: 'chat-completion', temperature: form.temperature, max_tokens: form.maxTokens },
    }];
  }
  return config;
}

export const DD_TEMPLATES: { id: string; label: string; description: string; columns: BuilderColumn[] }[] = [
  {
    id:          'support-qa',
    label:       'Support Q&A',
    description: 'Customer-support questions per topic, each with an answer.',
    columns:     [
      { name: 'topic', kind: 'category', values: 'billing, shipping, returns, account' },
      { name: 'question', kind: 'llm-text', prompt: 'Write one realistic customer-support question about {{ topic }}. Reply with the question only.' },
      { name: 'answer', kind: 'llm-text', prompt: 'Answer this customer-support question briefly and politely:\n\n{{ question }}' },
    ],
  },
  {
    id:          'reviews',
    label:       'Product reviews',
    description: 'Synthetic customers with a rating and a review written in their voice.',
    columns:     [
      { name: 'customer', kind: 'person', locale: 'en_US' },
      { name: 'rating', kind: 'uniform', low: 1, high: 5, decimals: 0 },
      { name: 'review', kind: 'llm-text', prompt: 'Write a two-sentence product review from {{ customer.first_name }}, a {{ customer.age }}-year-old {{ customer.occupation }} from {{ customer.city }}, who gave {{ rating }} out of 5 stars. Reply with the review only.' },
    ],
  },
  {
    id:          'samplers',
    label:       'Samplers only',
    description: 'No model calls: IDs, people, dates and numbers. Fast, good for trying things out.',
    columns:     [
      { name: 'id', kind: 'uuid' },
      { name: 'person', kind: 'person', locale: 'en_US' },
      { name: 'signup_date', kind: 'datetime', start: '2025-01-01', end: '2025-12-31' },
      { name: 'plan', kind: 'category', values: 'free, pro, enterprise' },
      { name: 'full_name', kind: 'expression', expr: '{{ person.first_name }} {{ person.last_name }}' },
    ],
  },
];

// ── Preview ─────────────────────────────────────────────────────────────────

export interface PreviewResult {
  records:   Record<string, unknown>[];
  analysis?: DatasetAnalysis;
}

/**
 * Streams a preview. Log frames go to `onLog`; an `error` frame throws.
 * Validation errors arrive before the stream as a normal HTTP error.
 */
export async function previewDataset(
  inst: HelixInstance, workspace: string, config: DataDesignerConfig, numRecords: number,
  onLog: (level: string, message: string) => void, signal?: AbortSignal,
): Promise<PreviewResult> {
  const res = await helixRawFetch(inst, `/apis/data-designer/v2/workspaces/${ encodeURIComponent(workspace) }/preview`, {
    method:  'POST',
    body:    JSON.stringify({ config, num_records: Math.min(numRecords, PREVIEW_MAX_RECORDS) }),
    headers: { Accept: 'application/x-ndjson, application/json' },
    signal,
  });
  const out: PreviewResult = { records: [] };
  let failure: string | null = null;
  await readNdjson(res, (item) => {
    const f = item as Record<string, any>;
    switch (f?.kind) {
      case 'log':      onLog(f.level, f.message); break;
      case 'dataset':  out.records = f.records || []; break;
      case 'analysis': out.analysis = f.analysis; break;
      case 'error':    failure = f.message || 'Preview failed'; break;
    }
  }, signal);
  if (failure) throw new Error(failure);
  return out;
}

// ── Results ─────────────────────────────────────────────────────────────────

export interface FilesetLocation { workspace: string; fileset: string; path: string }

/** `workspace/fileset#path` as used by job results and seed sources. */
export function parseFilesetRef(ref: string): FilesetLocation | null {
  const m = /^([^/#]+)\/([^/#]+)#(.*)$/.exec(ref || '');
  return m ? { workspace: m[1], fileset: m[2], path: m[3].replace(/\/+$/, '') } : null;
}

function filesetPath(loc: Pick<FilesetLocation, 'workspace' | 'fileset'>, rest: string): string {
  return `/apis/files/v2/workspaces/${ encodeURIComponent(loc.workspace) }/filesets/${ encodeURIComponent(loc.fileset) }${ rest }`;
}

export async function listResultFiles(inst: HelixInstance, loc: FilesetLocation): Promise<{ path: string; size?: number }[]> {
  const res = await helixFetch<{ data: { path: string; size?: number }[] }>(inst, filesetPath(loc, `/files?path=${ encodeURIComponent(`${ loc.path }/`) }`));
  return res.data || [];
}

export async function downloadFilesetFile(inst: HelixInstance, loc: Pick<FilesetLocation, 'workspace' | 'fileset'>, path: string): Promise<Blob> {
  const res = await helixRawFetch(inst, filesetPath(loc, `/-/${ path.split('/').map(encodeURIComponent).join('/') }`), { headers: { Accept: '*/*' } });
  return res.blob();
}

export function fetchAnalysis(inst: HelixInstance, workspace: string, job: string): Promise<DatasetAnalysis> {
  return helixFetch<DatasetAnalysis>(inst, `/apis/data-designer/v2/workspaces/${ encodeURIComponent(workspace) }/${ DD_COLLECTION }/${ encodeURIComponent(job) }/results/analysis/download`, { headers: { Accept: '*/*' } });
}

/** One-line summary of a profiled column for the results table. */
export function columnSummary(s: ColumnStatistic): string {
  const h = s.distribution?.histogram;
  if (h?.categories?.length) {
    return h.categories.slice(0, 5).map((c, i) => `${ c } (${ h.counts?.[i] ?? 0 })`).join(', ') + (h.categories.length > 5 ? ', …' : '');
  }
  if (s.output_tokens_mean !== undefined) return `~${ Math.round(s.output_tokens_mean) } output tokens per row`;
  return s.simple_dtype || '';
}
