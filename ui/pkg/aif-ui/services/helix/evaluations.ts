// Helix evaluator: online evaluation of a model over a dataset. The job pod
// calls the model (and an LLM judge) through the inference gateway's
// in-cluster URL; aggregates land in eval-results, per-row scores in the job's
// `row-scores` artifact (JSONL). Metric bundles mirror Studio's
// buildEvaluationSpec, which is the wire contract the evaluator accepts.
import { helixFetch, helixJobs, helixList, helixRawFetch, type HelixInstance, type HelixListParams, type HelixPage } from './helix-client';

export interface EvalJob {
  id?:             string;
  name:            string;
  workspace:       string;
  status:          string;
  created_at?:     string;
  updated_at?:     string;
  spec?:           { target?: { name?: string }; metrics?: { metric_type?: string }[]; dataset?: unknown };
}

export interface EvalJobStatus {
  name:           string;
  status:         string;
  error_details?: Record<string, unknown> | null;
  steps?:         { name: string; status: string; status_details?: { message?: string }; error_details?: Record<string, unknown> }[];
}

export interface ScoreStat {
  name:       string;
  count:      number;
  nan_count:  number;
  mean:       number | null;
  min:        number | null;
  max:        number | null;
}

export interface EvalResult {
  name:         string;
  job_id:       string;
  target_name?: string;
  scores?:      { scores?: ScoreStat[] };
  created_at?:  string;
}

export interface RowScore {
  row_index: number;
  item:      Record<string, unknown>;
  sample?:   { output_text?: string };
  metrics:   Record<string, { name: string; value: number | string | null }[]>;
}

export interface JobLogPage {
  data:      { timestamp: string; message: string; job_step?: string }[];
  total:     number;
  next_page: string | null;
}

export const EVALUATE_COLLECTION = 'evaluate/jobs';

export function evaluateJobs(inst: HelixInstance, workspace: string) {
  return helixJobs(inst, 'evaluator', workspace, EVALUATE_COLLECTION);
}

export function deleteEvaluateJob(inst: HelixInstance, workspace: string, name: string): Promise<void> {
  return helixFetch<void>(inst, `/apis/evaluator/v2/workspaces/${ encodeURIComponent(workspace) }/${ EVALUATE_COLLECTION }/${ encodeURIComponent(name) }`, { method: 'DELETE' });
}

export function listEvalResults(inst: HelixInstance, workspace: string, params?: HelixListParams): Promise<HelixPage<EvalResult>> {
  return helixList<EvalResult>(inst, `/apis/evaluator/v2/workspaces/${ encodeURIComponent(workspace) }/eval-results`, params);
}

export function getEvalResult(inst: HelixInstance, workspace: string, name: string): Promise<EvalResult> {
  return helixFetch<EvalResult>(inst, `/apis/evaluator/v2/workspaces/${ encodeURIComponent(workspace) }/eval-results/${ encodeURIComponent(name) }`);
}

export async function fetchRowScores(inst: HelixInstance, workspace: string, job: string): Promise<RowScore[]> {
  const path = `/apis/evaluator/v2/workspaces/${ encodeURIComponent(workspace) }/${ EVALUATE_COLLECTION }/${ encodeURIComponent(job) }/results/row-scores/download`;
  const res = await helixRawFetch(inst, path, { headers: { Accept: '*/*' } });
  return parseJsonl(await res.text()) as RowScore[];
}

/** A row's scores keyed `metric.output`, the same names eval-results uses. */
export function rowScoreValues(row: RowScore): Record<string, number | string | null> {
  const out: Record<string, number | string | null> = {};
  Object.entries(row.metrics || {}).forEach(([metric, scores]) => {
    (scores || []).forEach((s) => {
      out[`${ metric }.${ s.name }`] = s.value;
    });
  });
  return out;
}

/** Where pods in the cluster reach a model through the inference gateway. */
export function gatewayChatUrl(inst: HelixInstance, workspace: string, model: string): string {
  return `http://${ inst.service }.${ inst.namespace }.svc.cluster.local:${ inst.port }`
    + `/apis/inference-gateway/v2/workspaces/${ encodeURIComponent(workspace) }/model/${ encodeURIComponent(model) }/-/v1/chat/completions`;
}

export function parseJsonl(text: string): unknown[] {
  return text.split('\n').map(l => l.trim()).filter(Boolean).map(l => JSON.parse(l));
}

/** Dataset rows from a JSON array or JSONL text. Throws on anything else. */
export function parseDataset(text: string): Record<string, unknown>[] {
  const t = text.trim();
  const rows = t.startsWith('[') ? JSON.parse(t) : parseJsonl(t);
  if (!Array.isArray(rows) || !rows.length || rows.some(r => !r || typeof r !== 'object' || Array.isArray(r))) {
    throw new Error('The dataset must be a non-empty list of JSON objects');
  }
  return rows;
}

// ── Building a job ──────────────────────────────────────────────────────────

export type EvalMetric = 'exact-match' | 'f1' | 'bleu' | 'rouge' | 'string-check' | 'llm-judge';

export const EVAL_METRICS: { type: EvalMetric; label: string; needsReference: boolean }[] = [
  { type: 'llm-judge', label: 'LLM-as-a-Judge', needsReference: false },
  { type: 'exact-match', label: 'Exact match', needsReference: true },
  { type: 'string-check', label: 'Contains reference', needsReference: true },
  { type: 'f1', label: 'F1', needsReference: true },
  { type: 'bleu', label: 'BLEU', needsReference: true },
  { type: 'rouge', label: 'ROUGE', needsReference: true },
];

export interface EvalForm {
  name:            string;
  model:           string;
  // Inline rows, or a fileset reference (`workspace/fileset`)
  dataset:         Record<string, unknown>[] | string;
  inputColumn:     string;
  referenceColumn: string;
  metrics:         EvalMetric[];
  judgeModel:      string;
  judgeScore:      { name: string; description: string; minimum: number; maximum: number };
  parallelism:     number;
  limitSamples:    number | null;
}

const CONTINUOUS = { description: 'Continuous numeric metric value.', title: 'ContinuousScore', type: 'number' };
const ROUGE_OUTPUTS = ['rouge_1_score', 'rouge_2_score', 'rouge_3_score', 'rouge_L_score'];

function bundle(type: EvalMetric, metric: Record<string, unknown>, outputs: string[], description: string) {
  return {
    bundle_kind:           'metric-bundle',
    bundle_format_version: 'v1',
    metric_type:           type,
    metadata:              { description, labels: {} },
    outputs:               outputs.map(name => ({ name, description: null, value_json_schema: { ...CONTINUOUS } })),
    secrets:               {},
    payload:               { kind: 'inline', metric: { type, ...metric } },
  };
}

const INPUT = '{{input}}';
const REFERENCE = '{{reference}}';
const OUTPUT = '{{sample.output_text}}';

/** Where a metric finds the input, reference and response in its row. */
export interface MetricTemplates { input: string; reference: string; output: string }

const DATASET_TEMPLATES: MetricTemplates = { input: INPUT, reference: REFERENCE, output: OUTPUT };

export function metricBundle(
  type: EvalMetric, form: Pick<EvalForm, 'referenceColumn' | 'judgeModel' | 'judgeScore'>, inst: HelixInstance, workspace: string,
  t: MetricTemplates = DATASET_TEMPLATES,
) {
  const hasRef = !!form.referenceColumn;
  switch (type) {
    case 'exact-match':
    case 'f1':
      return hasRef ? bundle(type, { reference: t.reference }, [type], `${ type } against the reference`) : null;
    case 'rouge':
      return hasRef ? bundle(type, { reference: t.reference }, ROUGE_OUTPUTS, 'rouge against the reference') : null;
    case 'bleu':
      return hasRef ? bundle(type, { references: [t.reference] }, ['sentence'], 'bleu against the reference') : null;
    case 'string-check':
      return hasRef ? bundle(type, { operation: 'contains', left_template: t.output, right_template: t.reference }, [type], 'response contains the reference') : null;
    case 'llm-judge': {
      const s = form.judgeScore;
      const lines = [`Input: ${ t.input }`];
      if (hasRef) lines.push(`Ground Truth: ${ t.reference }`);
      lines.push('', `Response to evaluate: ${ t.output }`);
      return bundle(type, {
        // A concrete Model: a bare ref resolves to an unreachable endpoint
        model:           { url: gatewayChatUrl(inst, workspace, form.judgeModel), name: form.judgeModel },
        system_prompt:   [
          `You are an expert evaluator for answers to user queries. Score the response on ${ s.name }.`,
          'Judge only the content of the response; length, tone and formatting do not affect the score.',
          'If the response is empty or refuses to answer, give the lowest score.',
          '',
          `${ s.name } with a score range from ${ s.minimum } to ${ s.maximum }${ s.description ? `: ${ s.description }` : '' }`,
        ].join('\n'),
        // Chat form: a bare string would route the judge to /completions
        prompt_template: { messages: [{ role: 'user', content: lines.join('\n') }] },
        scores:          [{ name: s.name, ...(s.description ? { description: s.description } : {}), minimum: s.minimum, maximum: s.maximum }],
      }, [s.name], `LLM-as-a-Judge scoring ${ s.name }`);
    }
  }
}

export function buildEvaluateRequest(form: EvalForm, inst: HelixInstance, workspace: string) {
  const metrics = form.metrics.map(m => metricBundle(m, form, inst, workspace)).filter(Boolean);
  // Templates use the canonical names; map them onto the dataset's columns
  const fieldMapping: Record<string, string> = {};
  if (form.inputColumn && form.inputColumn !== 'input') fieldMapping.input = form.inputColumn;
  if (form.referenceColumn && form.referenceColumn !== 'reference') fieldMapping.reference = form.referenceColumn;

  return {
    ...(form.name ? { name: form.name } : {}),
    spec: {
      dataset:         form.dataset,
      metrics,
      // A Model target needs online params; an online-only key selects them
      params:          { ignore_request_failure: false, parallelism: form.parallelism, ...(form.limitSamples ? { limit_samples: form.limitSamples } : {}) },
      target:          { url: gatewayChatUrl(inst, workspace, form.model), name: form.model },
      prompt_template: { messages: [{ role: 'user', content: INPUT }] },
      ...(Object.keys(fieldMapping).length ? { field_mapping: fieldMapping } : {}),
    },
  };
}

/** Columns seen across the first rows, for the input/reference pickers. */
export function datasetColumns(rows: Record<string, unknown>[]): string[] {
  const cols = new Set<string>();
  rows.slice(0, 20).forEach(r => Object.keys(r).forEach(k => cols.add(k)));
  return [...cols];
}

export function jobLogs(inst: HelixInstance, workspace: string, job: string, pageCursor?: string): Promise<JobLogPage> {
  return evaluateJobs(inst, workspace).logs<JobLogPage>(job, pageCursor);
}
