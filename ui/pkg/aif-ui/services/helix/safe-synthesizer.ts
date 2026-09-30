// Helix Safe Synthesizer: fine-tunes a small LLM on a tabular dataset (LoRA,
// optionally with differential privacy) and samples a synthetic copy of it,
// then scores quality and privacy. PII replacement runs first by default.
// Every job runs on the GPU executor, including PII-only runs with synthesis
// off, so the page is gated on `nvidia.com/gpu` allocatable.
// Results: `summary` (JSON scores), `synthetic-data`, `evaluation-report`
// (HTML) and `adapter`, each downloadable by name.
import { helixFetch, helixJobs, helixRawFetch, type HelixInstance } from './helix-client';

export const DEFAULT_PRETRAINED_MODEL = 'HuggingFaceTB/SmolLM3-3B';

export interface SafeSynthSpec {
  data_source:          string;
  config:               Record<string, unknown>;
  hf_token_secret?:     string;
}

export interface SafeSynthJob {
  id?:         string;
  name:        string;
  workspace:   string;
  status:      string;
  created_at?: string;
  spec?:       SafeSynthSpec;
}

export interface SafeSynthForm {
  source:          string;
  // false means PII replacement only, no training or generation
  synthesize:      boolean;
  replacePii:      boolean;
  numRecords:      number;
  pretrainedModel: string;
  dpEnabled:       boolean;
  epsilon:         number;
  evaluate:        boolean;
  groupBy?:        string;
  orderBy?:        string;
  hfTokenSecret?:  string;
}

export type SafeSynthSummary = Record<string, number | null | undefined>;

export const SUMMARY_SCORES: { key: string; label: string }[] = [
  { key: 'synthetic_data_quality_score', label: 'Synthetic data quality' },
  { key: 'data_privacy_score', label: 'Data privacy' },
  { key: 'column_correlation_stability_score', label: 'Column correlation stability' },
  { key: 'column_distribution_stability_score', label: 'Column distribution stability' },
  { key: 'deep_structure_stability_score', label: 'Deep structure stability' },
  { key: 'text_semantic_similarity_score', label: 'Text semantic similarity' },
  { key: 'membership_inference_protection_score', label: 'Membership inference protection' },
  { key: 'attribute_inference_protection_score', label: 'Attribute inference protection' },
];

export const RESULT_DOWNLOADS: { name: string; label: string; ext: string }[] = [
  { name: 'synthetic-data', label: 'Synthetic data', ext: 'csv' },
  { name: 'evaluation-report', label: 'Evaluation report', ext: 'html' },
  { name: 'adapter', label: 'LoRA adapter', ext: 'tar.gz' },
];

const base = (workspace: string) => `/apis/safe-synthesizer/v2/workspaces/${ encodeURIComponent(workspace) }/jobs`;

export function safeSynthJobs(inst: HelixInstance, workspace: string) {
  return helixJobs(inst, 'safe-synthesizer', workspace);
}

export function deleteSafeSynthJob(inst: HelixInstance, workspace: string, name: string): Promise<void> {
  return helixFetch<void>(inst, `${ base(workspace) }/${ encodeURIComponent(name) }`, { method: 'DELETE' });
}

export function fetchSafeSynthSummary(inst: HelixInstance, workspace: string, job: string): Promise<SafeSynthSummary> {
  return helixFetch<SafeSynthSummary>(inst, `${ base(workspace) }/${ encodeURIComponent(job) }/results/summary/download`);
}

export async function downloadSafeSynthResult(inst: HelixInstance, workspace: string, job: string, result: string): Promise<Blob> {
  const res = await helixRawFetch(inst, `${ base(workspace) }/${ encodeURIComponent(job) }/results/${ encodeURIComponent(result) }/download`);
  return res.blob();
}

export function safeSynthErrors(f: SafeSynthForm): string[] {
  const errors: string[] = [];
  if (!f.source.trim()) errors.push('Choose an input file');
  if (!f.synthesize && !f.replacePii) errors.push('Turn on synthesis, PII replacement or both');
  if (f.synthesize) {
    if (!(Number(f.numRecords) >= 1)) errors.push('Generate at least one record');
    if (!f.pretrainedModel.trim()) errors.push('Name the base model');
    if (f.dpEnabled && !(Number(f.epsilon) > 0)) errors.push('Epsilon must be greater than 0');
    if (f.orderBy?.trim() && !f.groupBy?.trim()) errors.push('Ordering needs a group-by column');
  }

  return errors;
}

export function buildSafeSynthSpec(f: SafeSynthForm): SafeSynthSpec {
  const config: Record<string, unknown> = {
    enable_synthesis:   f.synthesize,
    enable_replace_pii: f.replacePii,
  };
  if (f.synthesize) {
    const data: Record<string, unknown> = {};
    if (f.groupBy?.trim()) data.group_training_examples_by = f.groupBy.trim();
    if (f.orderBy?.trim()) data.order_training_examples_by = f.orderBy.trim();
    if (Object.keys(data).length) config.data = data;
    config.training = { pretrained_model: f.pretrainedModel.trim() };
    config.generation = { num_records: Number(f.numRecords) };
    config.privacy = f.dpEnabled ? { dp_enabled: true, epsilon: Number(f.epsilon) } : null;
    config.evaluation = { enabled: f.evaluate };
  }

  return {
    data_source: f.source.trim(),
    config,
    ...(f.hfTokenSecret?.trim() ? { hf_token_secret: f.hfTokenSecret.trim() } : {}),
  };
}

/** Scores come back in 0–10; null when the evaluation didn't produce them. */
export function formatScore(v: number | null | undefined): string {
  return typeof v === 'number' ? v.toFixed(1) : '—';
}
