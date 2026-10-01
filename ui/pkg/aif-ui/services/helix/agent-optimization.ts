// Helix agent optimization (Preview): a `run-strategy` job with the `legacy`
// strategy runs an Optuna study over an agent's model settings. Its input is a
// bundle fileset (`{agent}-optimize-*`) holding an optimize YAML and a dataset.
// The job pod runs the agent in-process (no sandbox), so the YAML's `models:`
// overlay must route the agent's model through the in-cluster inference
// gateway: `https://inference.local` only exists inside a sandbox. Results land
// as files under the job's fileset (`optimizer_results`).
import yaml from 'js-yaml';
import { helixFetch, helixJobs, helixList, type HelixInstance, type HelixPage } from './helix-client';
import { downloadFilesetFile, parseFilesetRef, type FilesetLocation } from './files';
import { deleteFileset } from './system';

export const OPTIMIZE_CONFIG_FILE = 'optimize.yaml';
export const OPTIMIZE_DATASET_FILE = 'dataset.json';

export interface OptimizeJob {
  name:           string;
  workspace:      string;
  status:         string;
  created_at?:    string;
  spec?:          { strategy?: string; agent?: string; optimize_config?: string; optimize_config_fileset?: string };
  custom_fields?: { studio_bundle_fileset?: string } & Record<string, unknown>;
  error_details?: { message?: string } | null;
}

const base = (workspace: string) => `/apis/agent-optimization/v2/workspaces/${ encodeURIComponent(workspace) }/jobs/run-strategy`;

export function runStrategyJobs(inst: HelixInstance, workspace: string) {
  return helixJobs(inst, 'agent-optimization', workspace, 'jobs/run-strategy');
}

export function listOptimizeJobs(inst: HelixInstance, workspace: string, agent: string): Promise<HelixPage<OptimizeJob>> {
  return helixList<OptimizeJob>(inst, base(workspace), { pageSize: 100, sort: '-created_at', filter: { 'spec.agent': agent } });
}

/** Deletes the job (409 until it has finished) and then its bundle fileset. */
export async function deleteOptimizeJob(inst: HelixInstance, workspace: string, job: OptimizeJob): Promise<void> {
  await helixFetch<void>(inst, `${ base(workspace) }/${ encodeURIComponent(job.name) }`, { method: 'DELETE' });
  const bundle = job.custom_fields?.studio_bundle_fileset;
  if (bundle) await deleteFileset(inst, workspace, bundle).catch(() => undefined);
}

export function optimizeFilesetName(agent: string, now = Date.now()): string {
  return `${ agent }-optimize-${ now.toString(36) }`;
}

export interface OptimizeForm {
  name:           string;
  model:          string; // `<workspace>/<model>` the agent runs on
  keyEnv:         string; // env var the agent's own config sets for its model key
  temperatures:   string; // comma-separated values to try
  topPs:          string; // optional
  trials:         number;
  reps:           number;
  judgeModel:     string;
  rows:           Record<string, unknown>[];
  questionColumn: string;
  answerColumn:   string;
  timeoutSeconds: number;
}

const numbers = (s: string) => s.split(/[\s,]+/).filter(Boolean).map(Number);

/** The gateway's OpenAI route as the job pod reaches it, inside the cluster. */
export function gatewayOpenAiUrl(inst: HelixInstance, workspace: string): string {
  return `http://${ inst.service }.${ inst.namespace }.svc.cluster.local:${ inst.port }/apis/inference-gateway/v2/workspaces/${ encodeURIComponent(workspace) }/openai/-/v1`;
}

/** What the form can prefill from the agent: its default model and the env var its key comes from. */
export function agentModelDefaults(config: Record<string, any> | undefined): { model: string; keyEnv: string } {
  const m = config?.models?.default || {};

  return { model: m.model || '', keyEnv: m.api_key_env || 'INFERENCE_LOCAL_API_KEY' };
}

export function optimizeFormProblem(form: OptimizeForm): string | null {
  if (!form.model.includes('/')) return 'Pick the model the agent runs on.';
  const temps = numbers(form.temperatures);
  if (!temps.length || temps.some(t => Number.isNaN(t) || t < 0 || t > 2)) return 'Temperatures must be numbers between 0 and 2.';
  const tops = numbers(form.topPs);
  if (tops.some(t => Number.isNaN(t) || t <= 0 || t > 1)) return 'Top-p values must be numbers above 0 and up to 1.';
  if (!(form.trials >= 1)) return 'Run at least one trial.';
  if (!form.judgeModel) return 'Pick a judge model.';
  if (!form.rows.length) return 'Add a dataset with at least one row.';
  if (!form.questionColumn || !form.answerColumn) return 'Pick the question and answer columns.';

  return null;
}

export function buildOptimizeConfig(form: OptimizeForm, inst: HelixInstance, workspace: string): Record<string, unknown> {
  const route = (model: string, temperature = 0) => ({
    provider: 'openai', model, base_url: gatewayOpenAiUrl(inst, workspace), api_key_env: form.keyEnv, temperature,
  });
  const temps = numbers(form.temperatures);
  const tops = numbers(form.topPs);

  return {
    models:    { default: route(form.model, temps[0]), judge: route(form.judgeModel) },
    optimizer: {
      numeric:            { enabled: true, n_trials: form.trials },
      reps_per_param_set: form.reps,
      eval_metrics:       { average_score: { evaluator_name: 'average_score', direction: 'maximize', weight: 1.0 } },
      search_space:       {
        temperature: { type: 'fabric', path: 'models.default.temperature', values: temps },
        ...(tops.length ? { top_p: { type: 'fabric', path: 'models.default.top_p', values: tops } } : {}),
      },
    },
    eval: {
      general:    { dataset: { file_path: OPTIMIZE_DATASET_FILE }, max_concurrency: 1 },
      fabric:     { base_dir: '.', capture_trajectory: false, timeout_s: form.timeoutSeconds },
      evaluators: {
        accuracy: {
          _type:                 'tunable_rag_evaluator',
          llm_name:              'judge',
          default_scoring:       true,
          default_score_weights: { coverage: 0.5, correctness: 0.3, relevance: 0.2 },
          judge_llm_prompt:      'Score whether the generated answer correctly addresses the question compared to the expected answer. Return JSON only.',
        },
      },
    },
  };
}

export function optimizeConfigYaml(config: Record<string, unknown>): string {
  return yaml.dump(config, { lineWidth: 120, noRefs: true });
}

export function buildOptimizeDataset(rows: Record<string, unknown>[], questionColumn: string, answerColumn: string) {
  const text = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v ?? ''));

  return rows.map((r, i) => ({ id: `row-${ i + 1 }`, question: text(r[questionColumn]), answer: text(r[answerColumn]) }));
}

/** Checks Studio runs on a bundle before launching: a YAML mapping with a search space, and a dataset it can find. */
export function optimizeConfigProblems(text: string): string[] {
  let doc: any;
  try {
    doc = yaml.load(text);
  } catch (e: any) {
    return [`The YAML does not parse: ${ e?.reason || e?.message || e }`];
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return ['The YAML must be a mapping.'];
  const problems: string[] = [];
  const space = doc.optimizer?.search_space;
  if (!space || typeof space !== 'object' || !Object.keys(space).length) problems.push('`optimizer.search_space` needs at least one parameter.');
  const dataset = doc.eval?.general?.dataset?.file_path;
  if (dataset && dataset !== OPTIMIZE_DATASET_FILE) problems.push(`\`eval.general.dataset.file_path\` must be ${ OPTIMIZE_DATASET_FILE }, the file the dataset is uploaded as.`);
  if (doc.fabric?.apiVersion && doc.fabric.apiVersion !== 'fabric.agent/v1alpha1') problems.push('`fabric.apiVersion` must be fabric.agent/v1alpha1.');

  return problems;
}

/** Uploads the bundle and starts the study; the bundle is removed again if the job is rejected. */
export async function launchStudy(
  inst: HelixInstance, workspace: string, agent: string, configYaml: string, dataset: unknown[], name = '', now = Date.now(),
): Promise<OptimizeJob> {
  const fileset = optimizeFilesetName(agent, now);
  const files = `/apis/files/v2/workspaces/${ encodeURIComponent(workspace) }/filesets`;
  await helixFetch(inst, files, {
    method: 'POST',
    body:   JSON.stringify({
      name: fileset, description: `Optimization bundle for ${ agent }`, purpose: 'generic', custom_fields: { studio_optimize_bundle: agent },
    }),
  });
  try {
    const put = (path: string, body: string) => helixFetch(inst, `${ files }/${ encodeURIComponent(fileset) }/-/${ path }`, {
      method: 'PUT', body: new Blob([body]), headers: { 'Content-Type': 'application/octet-stream' },
    });
    await put(OPTIMIZE_CONFIG_FILE, configYaml);
    await put(OPTIMIZE_DATASET_FILE, JSON.stringify(dataset, null, 2));

    return await runStrategyJobs(inst, workspace).create<OptimizeJob>({
      ...(name ? { name } : {}),
      spec:          {
        strategy: 'legacy', optimize_config: OPTIMIZE_CONFIG_FILE, optimize_config_fileset: `${ workspace }/${ fileset }`, agent,
      },
      custom_fields: { studio_bundle_fileset: fileset },
    });
  } catch (e) {
    await deleteFileset(inst, workspace, fileset).catch(() => undefined);
    throw e;
  }
}

export interface StudySummary {
  status:           string;
  n_trials?:        number;
  executed_trials?: number;
  best_trial?:      number;
  best_params?:     Record<string, unknown>;
  best_values?:     number[];
  metric_names?:    string[];
  error?:           string;
}

export interface StudyResults {
  summary:     StudySummary | null; // study_summary.json, or the failure record
  trials:      Record<string, string>[];
  finalConfig: string | null;
  trialError:  string | null; // the first trial's error, when trials failed
}

/** RFC 4180-ish CSV: quoted fields with doubled quotes; returns one object per row keyed by header. */
export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = '';
  let quoted = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') quoted = false; else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cur); cur = ''; } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(cur); rows.push(row); row = []; cur = '';
    } else cur += ch;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  const [header = [], ...body] = rows.filter(r => r.some(c => c !== ''));

  return body.map(r => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])));
}

async function readOptional(inst: HelixInstance, loc: FilesetLocation, file: string): Promise<string | null> {
  try {
    return await (await downloadFilesetFile(inst, loc, `${ loc.path }/${ file }`)).text();
  } catch (e: any) {
    if (e?.status === 404) return null;
    throw e;
  }
}

async function firstTrialError(inst: HelixInstance, loc: FilesetLocation): Promise<string | null> {
  const res = await helixFetch<{ data: { path: string }[] }>(inst,
    `/apis/files/v2/workspaces/${ encodeURIComponent(loc.workspace) }/filesets/${ encodeURIComponent(loc.fileset) }/files?path=${ encodeURIComponent(`${ loc.path }/evidence/`) }`);
  const file = (res.data || []).find(f => f.path.endsWith('/error.json'));
  if (!file) return null;
  const err = JSON.parse(await (await downloadFilesetFile(inst, loc, file.path)).text());
  const message = String(err.error || '').split('\n')[0];

  return [err.error_type, message].filter(Boolean).join(': ') || null;
}

export async function fetchStudyResults(inst: HelixInstance, workspace: string, job: string): Promise<StudyResults | null> {
  const results = await runStrategyJobs(inst, workspace).results<{ data: { name: string; artifact_url?: string }[] }>(job);
  const ref = (results.data || []).find(r => r.name === 'optimizer_results')?.artifact_url;
  const loc = ref ? parseFilesetRef(ref) : null;
  if (!loc) return null;
  const [summary, failure, csv, finalConfig] = await Promise.all(
    ['study_summary.json', 'numeric_phase_failure.json', 'trials_dataframe_params.csv', 'final_optimized_config.yml'].map(f => readOptional(inst, loc, f)),
  );
  const parsed: StudySummary | null = summary ? JSON.parse(summary) : (failure ? JSON.parse(failure) : null);

  return {
    summary:    parsed,
    trials:     csv ? parseCsv(csv) : [],
    finalConfig,
    trialError: parsed?.status === 'failed' ? await firstTrialError(inst, loc).catch(() => null) : null,
  };
}
