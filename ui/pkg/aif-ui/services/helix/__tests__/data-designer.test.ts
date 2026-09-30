import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  buildConfig, builderErrors, columnSummary, modelChoices, previewDataset, DD_TEMPLATES,
  type BuilderForm,
} from '../data-designer';
import { parseFilesetRef } from '../files';
import { helixFetch, type HelixInstance } from '../helix-client';
import type { HelixProvider } from '../models';

const inst: HelixInstance = {
  workloadName: 'h', workloadNamespace: 'h-system', displayName: 'h', blueprintName: 'b', blueprintVersion: '1',
  phase: 'Running', clusterId: 'local', namespace: 'nemo-helix', releaseName: 'nemo-helix', service: 'nemo-helix-api', port: 8080,
};

afterEach(() => vi.unstubAllGlobals());

const model = { provider: 'default/aif-ollama', model: 'qwen2.5:1.5b', label: 'x' };

describe('modelChoices', () => {
  it('lists served models as provider + served name, from objects or strings', () => {
    const providers = [
      { name: 'aif-ollama', workspace: 'default', host_url: 'h', served_models: [{ model_entity_id: 'default/qwen2-5-1-5b', served_model_name: 'qwen2.5:1.5b' }] },
      { name: 'nb', workspace: 'system', host_url: 'h', served_models: ['meta/llama'] },
    ] as unknown as HelixProvider[];
    expect(modelChoices(providers)).toEqual([
      { provider: 'default/aif-ollama', model: 'qwen2.5:1.5b', label: 'default/qwen2-5-1-5b (aif-ollama)' },
      { provider: 'system/nb', model: 'meta/llama', label: 'meta/llama (nb)' },
    ]);
  });
});

describe('buildConfig', () => {
  it('builds samplers with the sampler type repeated in params, and one model config for LLM columns', () => {
    const form: BuilderForm = {
      model, temperature: 0.7, maxTokens: 256, columns: [
        { name: 'topic', kind: 'category', values: ' a, b ,,c' },
        { name: 'score', kind: 'uniform', low: 1, high: 5, decimals: 0 },
        { name: 'q', kind: 'llm-text', prompt: 'About {{ topic }}' },
      ],
    };
    expect(buildConfig(form)).toEqual({
      columns: [
        { name: 'topic', column_type: 'sampler', sampler_type: 'category', params: { sampler_type: 'category', values: ['a', 'b', 'c'] } },
        { name: 'score', column_type: 'sampler', sampler_type: 'uniform', params: { sampler_type: 'uniform', low: 1, high: 5, decimal_places: 0 } },
        { name: 'q', column_type: 'llm-text', model_alias: 'default', prompt: 'About {{ topic }}' },
      ],
      model_configs: [{
        alias: 'default', provider: 'default/aif-ollama', model: 'qwen2.5:1.5b',
        inference_parameters: { generation_type: 'chat-completion', temperature: 0.7, max_tokens: 256 },
      }],
    });
  });

  it('omits model configs when no column calls a model', () => {
    const form: BuilderForm = { model, temperature: 0.7, maxTokens: 256, columns: DD_TEMPLATES.find(t => t.id === 'samplers')!.columns };
    expect(buildConfig(form).model_configs).toBeUndefined();
    expect(builderErrors({ ...form, model: null })).toEqual([]);
  });

  it('reports missing prompts, duplicate names and a missing model', () => {
    const errs = builderErrors({
      model: null, temperature: 0.7, maxTokens: 256, columns: [
        { name: 'a', kind: 'category', values: '' },
        { name: 'a', kind: 'llm-text', prompt: '' },
      ],
    });
    expect(errs).toEqual(['a: add at least one value', 'a: duplicate name', 'a: a prompt is required', 'LLM columns need a model']);
  });

  it('gives every template a valid config, except the blank one, which asks for a column', () => {
    for (const t of DD_TEMPLATES.filter(x => x.id !== 'blank')) expect(builderErrors({ model, temperature: 0.7, maxTokens: 256, columns: t.columns })).toEqual([]);
    expect(builderErrors({ model, temperature: 0.7, maxTokens: 256, columns: DD_TEMPLATES.find(x => x.id === 'blank')!.columns })).toEqual(['Add at least one column']);
  });
});

describe('previewDataset', () => {
  const ndjson = (lines: unknown[]) => new Response(lines.map(l => JSON.stringify(l)).join('\n') + '\n', { headers: { 'Content-Type': 'application/x-ndjson' } });

  it('collects logs, rows and the analysis, capping the row count', async() => {
    const fetchMock = vi.fn(async() => ndjson([
      { kind: 'log', level: 'info', message: 'go' }, { kind: 'heartbeat' },
      { kind: 'dataset', records: [{ a: 1 }] }, { kind: 'analysis', analysis: { num_records: 1, target_num_records: 1, column_statistics: [] } }, { kind: 'done' },
    ]));
    vi.stubGlobal('fetch', fetchMock);
    const logs: string[] = [];
    const out = await previewDataset(inst, 'default', { columns: [] }, 50, (_l, m) => logs.push(m));
    expect(logs).toEqual(['go']);
    expect(out.records).toEqual([{ a: 1 }]);
    expect(out.analysis?.num_records).toBe(1);
    expect(JSON.parse((fetchMock.mock.calls[0] as any)[1].body).num_records).toBe(10);
  });

  it('throws on an error frame', async() => {
    vi.stubGlobal('fetch', vi.fn(async() => ndjson([{ kind: 'error', message: 'model down' }])));
    await expect(previewDataset(inst, 'default', { columns: [] }, 3, () => {})).rejects.toThrow('model down');
  });
});

describe('helpers', () => {
  it('parses fileset refs', () => {
    expect(parseFilesetRef('default/job-fileset-x#results/a/artifacts/')).toEqual({ workspace: 'default', fileset: 'job-fileset-x', path: 'results/a/artifacts' });
    expect(parseFilesetRef('no-hash')).toBeNull();
  });

  it('summarises categorical and LLM columns', () => {
    expect(columnSummary({ column_name: 't', distribution: { histogram: { categories: ['a', 'b'], counts: [2, 1] } } })).toBe('a (2), b (1)');
    expect(columnSummary({ column_name: 'q', output_tokens_mean: 12.6 })).toBe('~13 output tokens per row');
  });

  it('turns FastAPI validation lists into a readable message', async() => {
    vi.stubGlobal('fetch', vi.fn(async() => new Response(JSON.stringify({ detail: [{ loc: ['body', 'spec', 'num_records'], msg: 'Field required' }] }), { status: 422 })));
    await expect(helixFetch(inst, '/x')).rejects.toThrow('spec.num_records: Field required');
  });
});
