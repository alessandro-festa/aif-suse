import { describe, it, expect, vi, afterEach } from 'vitest';
import yaml from 'js-yaml';
import {
  listOptimizeJobs, deleteOptimizeJob, optimizeFilesetName, buildOptimizeConfig, buildOptimizeDataset, optimizeConfigProblems,
  optimizeFormProblem, launchStudy, parseCsv, fetchStudyResults, agentModelDefaults, optimizeConfigYaml, type OptimizeForm,
} from '../agent-optimization';
import type { HelixInstance } from '../helix-client';

const inst: HelixInstance = {
  workloadName: 'h', workloadNamespace: 'h-system', displayName: 'h', blueprintName: 'b', blueprintVersion: '1',
  phase: 'Running', clusterId: 'local', namespace: 'nemo-helix', releaseName: 'nemo-helix', service: 'nemo-helix-api', port: 8080,
};
const PROXY = '/k8s/clusters/local/api/v1/namespaces/nemo-helix/services/http:nemo-helix-api:8080/proxy';
const JOBS = `${ PROXY }/apis/agent-optimization/v2/workspaces/default/jobs/run-strategy`;
const FILES = `${ PROXY }/apis/files/v2/workspaces/default/filesets`;

afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown, status = 200) => (status === 204 ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));
const call = (m: ReturnType<typeof vi.fn>, i = 0) => m.mock.calls[i] as unknown as [string, RequestInit];

const form = (over: Partial<OptimizeForm> = {}): OptimizeForm => ({
  name:           '',
  model:          'default/qwen2-5-1-5b',
  keyEnv:         'INFERENCE_LOCAL_API_KEY',
  temperatures:   '0, 0.7',
  topPs:          '',
  trials:         2,
  reps:           1,
  judgeModel:     'default/qwen2-5-1-5b',
  rows:           [{ q: 'Capital of France?', a: 'Paris' }],
  questionColumn: 'q',
  answerColumn:   'a',
  timeoutSeconds: 300,
  ...over,
});

describe('agent optimization', () => {
  it('lists the agent\'s studies and deletes the job, then its bundle', async() => {
    let fetchMock = vi.fn(async() => json({ data: [] }));
    vi.stubGlobal('fetch', fetchMock);
    await listOptimizeJobs(inst, 'default', 'live-chat');
    expect(call(fetchMock)[0]).toBe(`${ JOBS }?page_size=100&sort=-created_at&filter%5Bspec.agent%5D=live-chat`);

    fetchMock = vi.fn(async() => json(undefined, 204));
    vi.stubGlobal('fetch', fetchMock);
    await deleteOptimizeJob(inst, 'default', { name: 's1', workspace: 'default', status: 'completed', custom_fields: { studio_bundle_fileset: 'live-chat-optimize-x' } });
    expect(fetchMock.mock.calls.map(c => [(c as any)[0], (c as any)[1].method])).toEqual([
      [`${ JOBS }/s1`, 'DELETE'], [`${ FILES }/live-chat-optimize-x`, 'DELETE'],
    ]);
  });

  it('names bundles like Studio', () => {
    expect(optimizeFilesetName('live-chat', 36 ** 3)).toBe('live-chat-optimize-1000');
  });

  it('routes the agent and the judge through the in-cluster gateway and searches the given values', () => {
    const c = buildOptimizeConfig(form({ topPs: '0.9 1' }), inst, 'default') as any;
    const url = 'http://nemo-helix-api.nemo-helix.svc.cluster.local:8080/apis/inference-gateway/v2/workspaces/default/openai/-/v1';
    expect(c.models.default).toEqual({ provider: 'openai', model: 'default/qwen2-5-1-5b', base_url: url, api_key_env: 'INFERENCE_LOCAL_API_KEY', temperature: 0 });
    expect(c.models.judge.base_url).toBe(url);
    expect(c.optimizer.numeric).toEqual({ enabled: true, n_trials: 2 });
    expect(c.optimizer.search_space).toEqual({
      temperature: { type: 'fabric', path: 'models.default.temperature', values: [0, 0.7] },
      top_p:       { type: 'fabric', path: 'models.default.top_p', values: [0.9, 1] },
    });
    expect(c.eval.general.dataset.file_path).toBe('dataset.json');
    expect(c.eval.evaluators.accuracy.llm_name).toBe('judge');
    expect(optimizeConfigProblems(optimizeConfigYaml(c))).toEqual([]);
  });

  it('prefills from the agent and validates the form', () => {
    expect(agentModelDefaults({ models: { default: { model: 'default/m', api_key_env: 'K' } } })).toEqual({ model: 'default/m', keyEnv: 'K' });
    expect(agentModelDefaults(undefined)).toEqual({ model: '', keyEnv: 'INFERENCE_LOCAL_API_KEY' });
    expect(optimizeFormProblem(form())).toBeNull();
    expect(optimizeFormProblem(form({ temperatures: '0, hot' }))).toMatch(/Temperatures/);
    expect(optimizeFormProblem(form({ topPs: '1.5' }))).toMatch(/Top-p/);
    expect(optimizeFormProblem(form({ rows: [] }))).toMatch(/dataset/);
  });

  it('turns rows into question/answer records', () => {
    expect(buildOptimizeDataset([{ q: 'x', a: 144 }], 'q', 'a')).toEqual([{ id: 'row-1', question: 'x', answer: '144' }]);
  });

  it('checks a hand-edited bundle', () => {
    expect(optimizeConfigProblems('a: [')[0]).toMatch(/does not parse/);
    expect(optimizeConfigProblems('- 1')).toEqual(['The YAML must be a mapping.']);
    expect(optimizeConfigProblems(yaml.dump({ optimizer: {}, eval: { general: { dataset: { file_path: 'x.json' } } } }))).toHaveLength(2);
  });

  it('uploads the bundle, starts the job, and removes the bundle when the job is rejected', async() => {
    const fetchMock = vi.fn(async(url: string, init: RequestInit) => (url === JOBS ? json({ detail: 'bad' }, 422) : json(init.method === 'DELETE' ? undefined : {}, init.method === 'DELETE' ? 204 : 200)));
    vi.stubGlobal('fetch', fetchMock);
    await expect(launchStudy(inst, 'default', 'live-chat', 'optimizer: {}', [{ id: 'row-1' }], 'probe', 36 ** 3)).rejects.toThrow('bad');
    const calls = fetchMock.mock.calls.map(c => [(c as any)[0], (c as any)[1].method]);
    expect(calls).toEqual([
      [FILES, 'POST'],
      [`${ FILES }/live-chat-optimize-1000/-/optimize.yaml`, 'PUT'],
      [`${ FILES }/live-chat-optimize-1000/-/dataset.json`, 'PUT'],
      [JOBS, 'POST'],
      [`${ FILES }/live-chat-optimize-1000`, 'DELETE'],
    ]);
    expect(JSON.parse(call(fetchMock, 0)[1].body as string).custom_fields).toEqual({ studio_optimize_bundle: 'live-chat' });
    expect(JSON.parse(call(fetchMock, 3)[1].body as string)).toEqual({
      name:          'probe',
      spec:          {
        strategy: 'legacy', optimize_config: 'optimize.yaml', optimize_config_fileset: 'default/live-chat-optimize-1000', agent: 'live-chat',
      },
      custom_fields: { studio_bundle_fileset: 'live-chat-optimize-1000' },
    });
  });

  it('parses the trials CSV with quoted fields', () => {
    expect(parseCsv('number,state,rep_scores\r\n0,COMPLETE,"[[1.0, 0.5]]"\n1,FAIL,""\n')).toEqual([
      { number: '0', state: 'COMPLETE', rep_scores: '[[1.0, 0.5]]' }, { number: '1', state: 'FAIL', rep_scores: '' },
    ]);
  });

  it('reads a study\'s summary and trials, and the first trial error when it failed', async() => {
    const dir = 'results/a1/optimizer_results';
    const files: Record<string, string> = {
      'numeric_phase_failure.json':                         JSON.stringify({ status: 'failed', error: 'no completed trials' }),
      'trials_dataframe_params.csv':                        'number,state\n0,FAIL\n',
      'evidence/trial-000/rep-000/x/000000-q/error.json': JSON.stringify({ error_type: 'FabricRuntimeError', error: 'adapter start failed\nTraceback' }),
    };
    const fetchMock = vi.fn(async(url: string) => {
      if (url.endsWith('/results')) return json({ data: [{ name: 'optimizer_results', artifact_url: `default/job-fileset-s1#${ dir }` }] });
      if (url.includes('/files?')) return json({ data: [{ path: `${ dir }/evidence/trial-000/rep-000/x/000000-q/error.json` }] });
      const file = url.split(`${ dir }/`)[1];

      return files[file] ? new Response(files[file]) : json({ detail: 'not found' }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);
    const r = await fetchStudyResults(inst, 'default', 's1');
    expect(r).toEqual({
      summary: { status: 'failed', error: 'no completed trials' }, trials: [{ number: '0', state: 'FAIL' }], finalConfig: null, trialError: 'FabricRuntimeError: adapter start failed',
    });
  });
});
