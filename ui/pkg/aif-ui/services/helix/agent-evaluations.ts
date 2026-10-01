// Helix evaluator: agent evaluations. Each dataset row becomes a task; a job
// pod (CPU profile, no Docker) sends the task's instruction to one deployment's
// chat route and scores the reply. Agent jobs have their own collection,
// `agent-evaluate/jobs`. The aggregate lands in `agent-eval-results/{job}`, and
// per-task replies and scores in a bundle (tasks/trials/scores.jsonl) in the
// job's fileset.
import { helixFetch, helixJobs, helixList, type HelixInstance, type HelixPage } from './helix-client';
import { metricBundle, parseJsonl, type EvalForm, type EvalMetric, type ScoreStat } from './evaluations';
import { downloadFilesetFile, parseFilesetRef } from './files';

export const AGENT_EVALUATE_COLLECTION = 'agent-evaluate/jobs';

export interface AgentEvalJob {
  id?:         string;
  name:        string;
  workspace:   string;
  status:      string;
  created_at?: string;
  spec?:       {
    tasks?:  unknown[];
    target?: { kind?: string; agent?: { name?: string; url?: string } };
    labels?: Record<string, string>;
  };
}

export interface AgentEvalResult {
  name:         string;
  job_id:       string;
  target_name?: string;
  scores?:      { scores?: ScoreStat[] };
  bundle_ref?:  string | null;
  created_at?:  string;
}

/** One task joined with its reply and scores. */
export interface AgentEvalRow {
  taskId:     string;
  input:      string;
  reference?: unknown;
  output:     string | null;
  status:     string;
  error?:     string;
  scores:     Record<string, number | string | null>;
}

export function agentEvaluateJobs(inst: HelixInstance, workspace: string) {
  return helixJobs(inst, 'evaluator', workspace, AGENT_EVALUATE_COLLECTION);
}

/** Jobs that target this agent, including ones created in Studio. */
export function listAgentEvalJobs(inst: HelixInstance, workspace: string, agent: string): Promise<HelixPage<AgentEvalJob>> {
  return helixList<AgentEvalJob>(inst, `/apis/evaluator/v2/workspaces/${ encodeURIComponent(workspace) }/${ AGENT_EVALUATE_COLLECTION }`, {
    pageSize: 100, sort: '-created_at', filter: { 'spec.target.agent.name': agent },
  });
}

export function deleteAgentEvalJob(inst: HelixInstance, workspace: string, name: string): Promise<void> {
  return helixFetch<void>(inst, `/apis/evaluator/v2/workspaces/${ encodeURIComponent(workspace) }/${ AGENT_EVALUATE_COLLECTION }/${ encodeURIComponent(name) }`, { method: 'DELETE' });
}

/** The result is named after its job; saving it is best effort, so it may be missing. */
export function getAgentEvalResult(inst: HelixInstance, workspace: string, job: string): Promise<AgentEvalResult> {
  return helixFetch<AgentEvalResult>(inst, `/apis/evaluator/v2/workspaces/${ encodeURIComponent(workspace) }/agent-eval-results/${ encodeURIComponent(job) }`);
}

/** A deployment's chat route as the job pod reaches it, inside the cluster. */
export function deploymentChatUrl(inst: HelixInstance, workspace: string, deployment: string): string {
  return `http://${ inst.service }.${ inst.namespace }.svc.cluster.local:${ inst.port }`
    + `/apis/agents/v2/workspaces/${ encodeURIComponent(workspace) }/deployments/${ encodeURIComponent(deployment) }/-/v1/chat/completions`;
}

export interface AgentEvalForm extends Pick<EvalForm, 'inputColumn' | 'referenceColumn' | 'judgeModel' | 'judgeScore' | 'parallelism'> {
  name:           string;
  agent:          string;
  deployment:     string;
  rows:           Record<string, unknown>[];
  metrics:        EvalMetric[];
  requestTimeout: number; // seconds; an agent on CPU can take minutes per task
}

// Metric rows are {task, inputs, reference, trial}; the reply is the sample
const AGENT_TEMPLATES = { input: '{{item.inputs.instruction}}', reference: '{{item.reference.expected}}', output: '{{sample.output_text}}' };

const text = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));

export function buildAgentEvaluateRequest(form: AgentEvalForm, inst: HelixInstance, workspace: string) {
  const metrics = form.metrics.map(m => metricBundle(m, form, inst, workspace, AGENT_TEMPLATES)).filter(Boolean);
  const tasks = form.rows.map((row, i) => {
    const instruction = text(row[form.inputColumn] ?? '');
    const ref = form.referenceColumn ? row[form.referenceColumn] : undefined;

    return {
      id:      `row-${ i + 1 }`,
      intent:  instruction,
      inputs:  { instruction },
      ...(ref !== undefined && ref !== null ? { reference: { expected: text(ref) } } : {}),
      metrics,
    };
  });

  return {
    ...(form.name ? { name: form.name } : {}),
    spec: {
      tasks,
      target: {
        kind:  'agent',
        agent: {
          format:        'generic',
          name:          form.agent,
          url:           deploymentChatUrl(inst, workspace, form.deployment),
          body:          { model: form.deployment, messages: [{ role: 'user', content: '{{ instruction }}' }], stream: false },
          response_path: '$.choices[0].message.content',
          stream:        false,
        },
        // One retry: on a busy CPU a retry mostly doubles the load
        params: {
          parallelism: form.parallelism, request_timeout: form.requestTimeout, max_retries: 1, ignore_request_failure: true,
        },
      },
      max_concurrent_tasks: form.parallelism,
      labels:               { deployment: form.deployment },
    },
  };
}

/** Per-row metric outputs repeat as `.pass@k` aggregates; one trial per task makes them noise. */
export function summaryScores(result: AgentEvalResult | null): ScoreStat[] {
  return (result?.scores?.scores || []).filter(s => !/\.pass@\d+$/.test(s.name));
}

/** Joins the bundle's tasks, trials and scores by task id, in task order. */
export async function fetchAgentEvalRows(inst: HelixInstance, bundleRef: string): Promise<AgentEvalRow[]> {
  const loc = parseFilesetRef(bundleRef);
  if (!loc) throw new Error(`Unexpected result location ${ bundleRef }`);
  const read = async(file: string) => parseJsonl(await (await downloadFilesetFile(inst, loc, `${ loc.path }/${ file }`)).text()) as any[];
  const [tasks, trials, scores] = await Promise.all([read('tasks.jsonl'), read('trials.jsonl'), read('scores.jsonl')]);

  return tasks.map((task) => {
    const trial = trials.find(t => t.task_id === task.id);
    const values: AgentEvalRow['scores'] = {};
    scores.filter(s => s.task_id === task.id).forEach((s) => {
      (s.outputs || []).forEach((o: { name: string; value: number | string | null }) => {
        values[`${ s.metric_type }.${ o.name }`] = o.value;
      });
    });

    return {
      taskId:    task.id,
      input:     text(task.inputs?.instruction ?? task.intent),
      reference: task.reference?.expected,
      output:    trial?.output?.output_text ?? null,
      status:    trial?.status || 'missing',
      ...(trial?.error ? { error: trial.error.message || text(trial.error) } : {}),
      scores:    values,
    };
  });
}
