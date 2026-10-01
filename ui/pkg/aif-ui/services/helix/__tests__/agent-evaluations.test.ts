import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  listAgentEvalJobs, deleteAgentEvalJob, getAgentEvalResult, agentEvaluateJobs, buildAgentEvaluateRequest, fetchAgentEvalRows, summaryScores,
  type AgentEvalForm,
} from '../agent-evaluations';
import type { HelixInstance } from '../helix-client';

const inst: HelixInstance = {
  workloadName: 'h', workloadNamespace: 'h-system', displayName: 'h', blueprintName: 'b', blueprintVersion: '1',
  phase: 'Running', clusterId: 'local', namespace: 'nemo-helix', releaseName: 'nemo-helix', service: 'nemo-helix-api', port: 8080,
};
const PROXY = '/k8s/clusters/local/api/v1/namespaces/nemo-helix/services/http:nemo-helix-api:8080/proxy';
const BASE = `${ PROXY }/apis/evaluator/v2/workspaces/default`;

afterEach(() => vi.unstubAllGlobals());

function stubFetch(body: unknown = {}, status = 200) {
  const fetchMock = vi.fn(async() => (status === 204 ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })));
  vi.stubGlobal('fetch', fetchMock);

  return fetchMock;
}

const call = (m: ReturnType<typeof vi.fn>, i = 0) => m.mock.calls[i] as unknown as [string, RequestInit];

const form = (over: Partial<AgentEvalForm> = {}): AgentEvalForm => ({
  name:            '',
  agent:           'live-chat',
  deployment:      'live-chat-8f548817',
  rows:            [{ q: 'Capital of France?', a: 'Paris' }, { q: '12 x 12?', a: 144 }],
  inputColumn:     'q',
  referenceColumn: 'a',
  metrics:         ['string-check'],
  judgeModel:      'default/qwen2-5-1-5b',
  judgeScore:      { name: 'correctness', description: '', minimum: 1, maximum: 5 },
  parallelism:     1,
  requestTimeout:  600,
  ...over,
});

describe('agent evaluations', () => {
  it('lists the agent\'s jobs by target name and uses the agent collection', async() => {
    let fetchMock = stubFetch({ data: [] });
    await listAgentEvalJobs(inst, 'default', 'live-chat');
    expect(call(fetchMock)[0]).toBe(`${ BASE }/agent-evaluate/jobs?page_size=100&sort=-created_at&filter%5Bspec.target.agent.name%5D=live-chat`);

    fetchMock = stubFetch({ name: 'e1', status: 'completed' });
    await agentEvaluateJobs(inst, 'default').cancel('e1');
    expect(call(fetchMock)[0]).toBe(`${ BASE }/agent-evaluate/jobs/e1/cancel`);

    fetchMock = stubFetch(undefined, 204);
    await deleteAgentEvalJob(inst, 'default', 'e1');
    expect(call(fetchMock)[0]).toBe(`${ BASE }/agent-evaluate/jobs/e1`);
    expect(call(fetchMock)[1].method).toBe('DELETE');

    fetchMock = stubFetch({ name: 'e1', job_id: 'e1' });
    await getAgentEvalResult(inst, 'default', 'e1');
    expect(call(fetchMock)[0]).toBe(`${ BASE }/agent-eval-results/e1`);
  });

  it('turns rows into tasks aimed at one deployment\'s in-cluster chat route', () => {
    const body = buildAgentEvaluateRequest(form({ name: 'probe' }), inst, 'default');
    expect(body.name).toBe('probe');
    expect(body.spec.tasks).toHaveLength(2);
    expect(body.spec.tasks[1]).toMatchObject({ id: 'row-2', intent: '12 x 12?', inputs: { instruction: '12 x 12?' }, reference: { expected: '144' } });
    expect(body.spec.target.agent).toMatchObject({
      format:        'generic',
      name:          'live-chat',
      url:           'http://nemo-helix-api.nemo-helix.svc.cluster.local:8080/apis/agents/v2/workspaces/default/deployments/live-chat-8f548817/-/v1/chat/completions',
      body:          { model: 'live-chat-8f548817', messages: [{ role: 'user', content: '{{ instruction }}' }], stream: false },
      response_path: '$.choices[0].message.content',
    });
    expect(body.spec.target.params).toEqual({ parallelism: 1, request_timeout: 600, max_retries: 1, ignore_request_failure: true });
    expect(body.spec.max_concurrent_tasks).toBe(1);
    expect(body.spec.labels).toEqual({ deployment: 'live-chat-8f548817' });
  });

  it('points metric templates at the task row and the agent\'s reply', () => {
    const body = buildAgentEvaluateRequest(form({ metrics: ['string-check', 'llm-judge'] }), inst, 'default');
    const [check, judge] = body.spec.tasks[0].metrics as any[];
    expect(check.payload.metric).toMatchObject({ left_template: '{{sample.output_text}}', right_template: '{{item.reference.expected}}' });
    const prompt = judge.payload.metric.prompt_template.messages[0].content;
    expect(prompt).toContain('Input: {{item.inputs.instruction}}');
    expect(prompt).toContain('Ground Truth: {{item.reference.expected}}');
    expect(judge.outputs.map((o: any) => o.name)).toEqual(['correctness']);
  });

  it('drops reference metrics and the reference without a reference column', () => {
    const body = buildAgentEvaluateRequest(form({ referenceColumn: '', metrics: ['string-check', 'llm-judge'] }), inst, 'default');
    expect(body.spec.tasks[0]).not.toHaveProperty('reference');
    expect((body.spec.tasks[0].metrics as any[]).map(m => m.metric_type)).toEqual(['llm-judge']);
  });

  it('hides pass@k duplicates from the summary', () => {
    const s = (name: string) => ({ name, count: 2, nan_count: 0, mean: 1, min: 1, max: 1 });
    expect(summaryScores({ name: 'e1', job_id: 'e1', scores: { scores: [s('string-check.string-check'), s('string-check.string-check.pass@1')] } }).map(x => x.name))
      .toEqual(['string-check.string-check']);
    expect(summaryScores(null)).toEqual([]);
  });

  it('joins the bundle\'s tasks, trials and scores by task', async() => {
    const files: Record<string, string> = {
      'tasks.jsonl':  [{ id: 'row-1', intent: 'Capital?', inputs: { instruction: 'Capital?' }, reference: { expected: 'Paris' } }, { id: 'row-2', intent: '12 x 12?', inputs: { instruction: '12 x 12?' } }].map(r => JSON.stringify(r)).join('\n'),
      'trials.jsonl': [{ task_id: 'row-1', status: 'completed', output: { output_text: 'Paris' } }, { task_id: 'row-2', status: 'failed', error: { message: 'timed out' }, output: {} }].map(r => JSON.stringify(r)).join('\n'),
      'scores.jsonl': JSON.stringify({ task_id: 'row-1', metric_type: 'string-check', outputs: [{ name: 'string-check', value: 1 }] }),
    };
    const fetchMock = vi.fn(async(url: string) => new Response(files[url.split('/').pop()!]));
    vi.stubGlobal('fetch', fetchMock);

    const rows = await fetchAgentEvalRows(inst, 'default/job-fileset-e1#results/attempt-1/agent-eval-results');
    expect(call(fetchMock)[0]).toBe(`${ PROXY }/apis/files/v2/workspaces/default/filesets/job-fileset-e1/-/results/attempt-1/agent-eval-results/tasks.jsonl`);
    expect(rows).toEqual([
      { taskId: 'row-1', input: 'Capital?', reference: 'Paris', output: 'Paris', status: 'completed', scores: { 'string-check.string-check': 1 } },
      { taskId: 'row-2', input: '12 x 12?', reference: undefined, output: null, status: 'failed', error: 'timed out', scores: {} },
    ]);
  });
});
