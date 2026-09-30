import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  anonymizerErrors, buildAnonymizerSpec, isDetectorModel, outputText, previewAnonymizer, spanSegments,
  type AnonForm,
} from '../anonymizer';
import { csvHeader, ensureFileset, uploadFilesetFile } from '../files';
import type { HelixInstance } from '../helix-client';

const inst: HelixInstance = {
  workloadName: 'h', workloadNamespace: 'h-system', displayName: 'h', blueprintName: 'b', blueprintVersion: '1',
  phase: 'Running', clusterId: 'local', namespace: 'nemo-helix', releaseName: 'nemo-helix', service: 'nemo-helix-api', port: 8080,
};

afterEach(() => vi.unstubAllGlobals());

const llm = { provider: 'default/aif-ollama', model: 'qwen2.5:1.5b', label: 'q' };
const gliner = { provider: 'default/ner', model: 'nvidia/gliner-pii', label: 'g' };
const form = (over: Partial<AnonForm> = {}): AnonForm => ({
  source: ' default/fs#in.csv ', textColumn: 'text', strategy: 'redact', riskTolerance: 'low', entityLabels: [],
  detector: gliner, llm, temperature: 0.3, maxTokens: 2048, ...over,
});

describe('buildAnonymizerSpec', () => {
  it('maps the detector and one LLM onto the detection roles, with a kind-tagged strategy', () => {
    const spec = buildAnonymizerSpec(form({ template: '[X_{label}]' }));
    expect(spec.config).toEqual({ replace: { kind: 'redact', format_template: '[X_{label}]' } });
    expect(spec.data).toEqual({ source: 'default/fs#in.csv', text_column: 'text' });
    expect(spec.selected_models).toEqual({
      detection: {
        entity_detector: 'detector', entity_validator: 'llm', entity_augmenter: 'llm', latent_detector: 'llm'
      },
    });
    expect(spec.model_configs[0]).toEqual({
      alias: 'detector', provider: 'default/ner', model: 'nvidia/gliner-pii', inference_parameters: { timeout: 500 }
    });
    expect((spec.model_configs[1] as any).inference_parameters).toMatchObject({ temperature: 0.3, max_tokens: 2048 });
  });

  it('adds the replacement generator for substitute, and every rewrite role for rewrite', () => {
    expect(buildAnonymizerSpec(form({ strategy: 'substitute' })).selected_models.replace).toEqual({ replacement_generator: 'llm' });
    const rw = buildAnonymizerSpec(form({ strategy: 'rewrite', riskTolerance: 'moderate', instructions: ' keep dates ' }));
    expect(rw.config).toEqual({ rewrite: { risk_tolerance: 'moderate', instructions: 'keep dates' } });
    expect(rw.selected_models.replace).toEqual({ replacement_generator: 'llm' });
    expect(Object.keys(rw.selected_models.rewrite)).toHaveLength(7);
  });

  it('sends custom labels and a threshold only when set', () => {
    expect(buildAnonymizerSpec(form({ entityLabels: ['email'], threshold: 0.5 })).config.detect).toEqual({ entity_labels: ['email'], gliner_threshold: 0.5 });
    expect(buildAnonymizerSpec(form()).config.detect).toBeUndefined();
  });

  it('reports what is missing', () => {
    expect(anonymizerErrors(form({
      source: '', detector: null, strategy: 'hash', template: '<{label}>'
    }))).toEqual(['Choose an input file', 'Choose an entity detector model', 'The hash template needs {digest}']);
  });
});

describe('records', () => {
  it('splits tagged text into labelled runs', () => {
    expect(spanSegments('Hi <first_name>John</first_name>, <email>j@x.io</email>.')).toEqual([
      { text: 'Hi ' }, { text: 'John', label: 'first_name' }, { text: ', ' }, { text: 'j@x.io', label: 'email' }, { text: '.' },
    ]);
  });

  it('reads the replaced or rewritten column', () => {
    expect(outputText({ text_replaced: 'a' }, 'text')).toBe('a');
    expect(outputText({ body_rewritten: 'b' }, 'body')).toBe('b');
  });

  it('recognises NER detector models', () => {
    expect(isDetectorModel(gliner)).toBe(true);
    expect(isDetectorModel(llm)).toBe(false);
  });
});

describe('previewAnonymizer', () => {
  it('collects rows and failed records, and throws on an error frame', async() => {
    const nd = (lines: unknown[]) => new Response(lines.map(l => JSON.stringify(l)).join('\n') + '\n');
    const fetchMock = vi.fn(async() => nd([{ kind: 'log', level: 'info', message: 'go' }, { kind: 'preview_dataset', records: [{ text: 'x' }] }, { kind: 'failed_records', records: [] }, { kind: 'done' }]));
    vi.stubGlobal('fetch', fetchMock);
    const out = await previewAnonymizer(inst, 'default', buildAnonymizerSpec(form()), 50, () => {});
    expect(out.records).toEqual([{ text: 'x' }]);
    expect(JSON.parse((fetchMock.mock.calls[0] as any)[1].body).num_records).toBe(10);

    vi.stubGlobal('fetch', vi.fn(async() => nd([{ kind: 'error', message: 'boom' }])));
    await expect(previewAnonymizer(inst, 'default', buildAnonymizerSpec(form()), 1, () => {})).rejects.toThrow('boom');
  });
});

describe('files', () => {
  it('tolerates an existing fileset and returns the uploaded file ref', async() => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'exists' }), { status: 409 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ file_ref: 'default/fs#a b.csv' })));
    vi.stubGlobal('fetch', fetchMock);
    await ensureFileset(inst, 'default', 'fs');
    expect(await uploadFilesetFile(inst, { workspace: 'default', fileset: 'fs' }, 'a b.csv', new Blob(['x']))).toBe('default/fs#a b.csv');
    expect(fetchMock.mock.calls[1][0]).toMatch(/filesets\/fs\/-\/a%20b\.csv$/);
    expect(fetchMock.mock.calls[1][1].headers['Content-Type']).toBe('application/octet-stream');
  });
});

describe('csvHeader', () => {
  it('reads quoted and plain column names from the first line', () => {
    expect(csvHeader('\uFEFFid,"note, free text",body\r\n1,a,b')).toEqual(['id', 'note, free text', 'body']);
  });
});
