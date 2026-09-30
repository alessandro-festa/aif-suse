import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  parseDataset, parseJsonl, datasetColumns, gatewayChatUrl, buildEvaluateRequest, fetchRowScores, rowScoreValues, type EvalForm,
} from '../evaluations';
import { runCheck, configRef, railFlows } from '../guardrails';
import type { HelixInstance } from '../helix-client';

const inst: HelixInstance = {
  workloadName: 'h', workloadNamespace: 'h-system', displayName: 'h', blueprintName: 'b', blueprintVersion: '1',
  phase: 'Running', clusterId: 'local', namespace: 'nemo-helix', releaseName: 'nemo-helix', service: 'nemo-helix-api', port: 8080,
};

const CHAT = 'http://nemo-helix-api.nemo-helix.svc.cluster.local:8080/apis/inference-gateway/v2/workspaces/default/model/qwen/-/v1/chat/completions';

function form(over: Partial<EvalForm> = {}): EvalForm {
  return {
    name: 'e1', model: 'qwen', dataset: [{ input: 'q', reference: 'a' }], inputColumn: 'input', referenceColumn: 'reference',
    metrics: ['exact-match'], judgeModel: 'qwen', judgeScore: { name: 'correctness', description: '', minimum: 1, maximum: 5 },
    parallelism: 2, limitSamples: null, ...over,
  };
}

afterEach(() => vi.unstubAllGlobals());

describe('datasets', () => {
  it('parses a JSON array and JSONL', () => {
    expect(parseDataset('[{"a":1},{"a":2}]')).toEqual([{ a: 1 }, { a: 2 }]);
    expect(parseDataset('{"a":1}\n\n{"b":2}\n')).toEqual([{ a: 1 }, { b: 2 }]);
  });
  it('rejects empty, scalar and nested-array rows', () => {
    expect(() => parseDataset('[]')).toThrow();
    expect(() => parseDataset('[1,2]')).toThrow();
    expect(() => parseDataset('[[1]]')).toThrow();
    expect(() => parseDataset('not json')).toThrow();
  });
  it('collects columns', () => {
    expect(datasetColumns([{ q: 1 }, { q: 2, a: 3 }])).toEqual(['q', 'a']);
  });
  it('parses JSONL lines', () => {
    expect(parseJsonl('{"x":1}\n{"x":2}')).toEqual([{ x: 1 }, { x: 2 }]);
  });
});

describe('buildEvaluateRequest', () => {
  it('targets the in-cluster gateway with online params and a chat template', () => {
    expect(gatewayChatUrl(inst, 'default', 'qwen')).toBe(CHAT);
    const req = buildEvaluateRequest(form(), inst, 'default');
    expect(req.name).toBe('e1');
    expect(req.spec.target).toEqual({ url: CHAT, name: 'qwen' });
    expect(req.spec.params).toEqual({ ignore_request_failure: false, parallelism: 2 });
    expect(req.spec.prompt_template).toEqual({ messages: [{ role: 'user', content: '{{input}}' }] });
    expect(req.spec).not.toHaveProperty('field_mapping');
    expect(req.spec.metrics[0]).toMatchObject({
      bundle_kind: 'metric-bundle', metric_type: 'exact-match',
      outputs:     [{ name: 'exact-match' }],
      payload:     { kind: 'inline', metric: { type: 'exact-match', reference: '{{reference}}' } },
    });
  });

  it('maps custom columns and limits samples', () => {
    const req = buildEvaluateRequest(form({ inputColumn: 'question', referenceColumn: 'answer', limitSamples: 5, name: '' }), inst, 'default');
    expect(req.spec.field_mapping).toEqual({ input: 'question', reference: 'answer' });
    expect(req.spec.params).toMatchObject({ limit_samples: 5 });
    expect(req).not.toHaveProperty('name');
  });

  it('shapes every reference metric', () => {
    const req = buildEvaluateRequest(form({ metrics: ['f1', 'bleu', 'rouge', 'string-check'] }), inst, 'default');
    const [f1, bleu, rouge, sc] = req.spec.metrics as any[];
    expect(f1.outputs.map((o: any) => o.name)).toEqual(['f1']);
    expect(bleu.payload.metric).toEqual({ type: 'bleu', references: ['{{reference}}'] });
    expect(bleu.outputs[0].name).toBe('sentence');
    expect(rouge.outputs).toHaveLength(4);
    expect(sc.payload.metric).toEqual({ type: 'string-check', operation: 'contains', left_template: '{{sample.output_text}}', right_template: '{{reference}}' });
  });

  it('drops reference metrics when there is no reference column', () => {
    const req = buildEvaluateRequest(form({ referenceColumn: '', metrics: ['exact-match', 'llm-judge'] }), inst, 'default');
    expect(req.spec.metrics).toHaveLength(1);
    const judge = (req.spec.metrics[0] as any).payload.metric;
    expect(judge.prompt_template.messages[0].content).not.toContain('Ground Truth');
  });

  it('builds an LLM judge with a concrete model and a range score', () => {
    const req = buildEvaluateRequest(form({ metrics: ['llm-judge'] }), inst, 'default');
    const b = req.spec.metrics[0] as any;
    expect(b.outputs[0].name).toBe('correctness');
    expect(b.payload.metric.model).toEqual({ url: CHAT, name: 'qwen' });
    expect(b.payload.metric.scores).toEqual([{ name: 'correctness', minimum: 1, maximum: 5 }]);
    expect(b.payload.metric.prompt_template.messages[0].content).toContain('Ground Truth: {{reference}}');
  });
});

describe('fetchRowScores', () => {
  it('downloads row-scores through the job path and parses JSONL', async() => {
    const fetchMock = vi.fn(async() => new Response('{"row_index":0,"item":{},"metrics":{}}\n{"row_index":1,"item":{},"metrics":{}}\n'));
    vi.stubGlobal('fetch', fetchMock);
    const rows = await fetchRowScores(inst, 'default', 'e1');
    expect(rows.map(r => r.row_index)).toEqual([0, 1]);
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toMatch(/\/apis\/evaluator\/v2\/workspaces\/default\/evaluate\/jobs\/e1\/results\/row-scores\/download$/);
  });
});

describe('rowScoreValues', () => {
  it('flattens metric outputs to metric.output keys', () => {
    expect(rowScoreValues({
      row_index: 0, item: {}, metrics: { 'rouge': [{ name: 'rouge_1_score', value: 0.5 }], 'llm-judge': [{ name: 'correctness', value: 4 }] },
    })).toEqual({ 'rouge.rouge_1_score': 0.5, 'llm-judge.correctness': 4 });
  });
});

describe('guardrails', () => {
  it('posts a check with the config reference', async() => {
    const fetchMock = vi.fn(async() => new Response(JSON.stringify({ status: 'blocked' })));
    vi.stubGlobal('fetch', fetchMock);
    const ref = configRef({ workspace: 'system', name: 'self-check' });
    const res = await runCheck(inst, 'default', 'default/qwen', [{ role: 'user', content: 'hi' }], ref);
    expect(res.status).toBe('blocked');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/\/apis\/guardrails\/v2\/workspaces\/default\/checks$/);
    expect(JSON.parse(init.body as string)).toEqual({ model: 'default/qwen', messages: [{ role: 'user', content: 'hi' }], guardrails: { config_id: 'system/self-check' } });
  });

  it('summarises rail flows', () => {
    expect(railFlows({ rails: { input: { flows: ['self check input'] } } })).toEqual({ input: ['self check input'], output: [] });
    expect(railFlows({})).toEqual({ input: [], output: [] });
    expect(railFlows(undefined)).toEqual({ input: [], output: [] });
  });
});
