import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  buildCustomizationBody, customizationErrors, addHuggingFaceModel, listTrainableModels, progressText, formatMetric,
  type CustomizationForm,
} from '../customization';
import type { HelixInstance } from '../helix-client';

const inst: HelixInstance = {
  workloadName: 'h', workloadNamespace: 'h-system', displayName: 'h', blueprintName: 'b', blueprintVersion: '1',
  phase: 'Running', clusterId: 'local', namespace: 'nemo-helix', releaseName: 'nemo-helix', service: 'nemo-helix-api', port: 8080,
};

afterEach(() => vi.unstubAllGlobals());

const form = (over: Partial<CustomizationForm> = {}): CustomizationForm => ({
  backend: 'unsloth', model: 'default/qwen', dataset: 'default/sft-data', validation: false, method: 'lora', epochs: 2,
  learningRate: 2e-4, loraRank: 16, loraAlpha: 16, maxSeqLength: 2048, gpus: 1, outputName: ' my-model ', ...over,
});

describe('buildCustomizationBody', () => {
  it('builds an Unsloth 4-bit LoRA job that saves an adapter', () => {
    expect(buildCustomizationBody(form({ validation: true }))).toEqual({
      name: 'my-model',
      spec: {
        model:     { name: 'default/qwen', max_seq_length: 2048, load_in_4bit: true },
        dataset:   { path: 'default/sft-data', validation_path: 'default/sft-data' },
        training:  { finetuning_type: 'lora', lora: { rank: 16, alpha: 16 } },
        schedule:  { epochs: 2 },
        optimizer: { learning_rate: 2e-4 },
        output:    { name: 'my-model', save_method: 'lora' },
      },
    });
  });

  it('saves merged weights without 4-bit loading for a full-weight Unsloth run', () => {
    const { spec } = buildCustomizationBody(form({ method: 'all_weights' })) as any;
    expect(spec.model.load_in_4bit).toBe(false);
    expect(spec.training).toEqual({ finetuning_type: 'all_weights' });
    expect(spec.output.save_method).toBe('merged_16bit');
  });

  it('builds an Automodel SFT job with a model ref string and GPU parallelism', () => {
    const { spec } = buildCustomizationBody(form({ backend: 'automodel', gpus: 4, loraAlpha: 32 })) as any;
    expect(spec.model).toBe('default/qwen');
    expect(spec.dataset).toEqual({ training: 'default/sft-data' });
    expect(spec.training).toEqual({
      training_type: 'sft', finetuning_type: 'lora', max_seq_length: 2048, lora: { rank: 16, alpha: 32 }
    });
    expect(spec.parallelism).toEqual({ num_gpus_per_node: 4, num_nodes: 1 });
    expect(spec.output).toEqual({ name: 'my-model' });
  });

  it('reports what is missing, bounding GPUs by what the cluster has', () => {
    expect(customizationErrors(form({
      model: '', dataset: '', outputName: ' ', backend: 'automodel', gpus: 8
    }), 4)).toEqual(['Choose a base model', 'Choose a dataset', 'Name the output model', 'GPUs must be between 1 and 4']);
    expect(customizationErrors(form(), 0)).toEqual([]);
  });
});

describe('models', () => {
  it('registers a Hugging Face repo as a fileset plus a model entity, tolerating ones that exist', async() => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'exists' }), { status: 409 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ name: 'qwen' })));
    vi.stubGlobal('fetch', fetchMock);
    expect(await addHuggingFaceModel(inst, 'default', 'qwen', ' Qwen/Qwen2.5-0.5B ', 'hf-token')).toBe('default/qwen');
    expect(JSON.parse((fetchMock.mock.calls[0] as any)[1].body)).toEqual({
      name: 'qwen', purpose: 'model', storage: {
        type: 'huggingface', repo_id: 'Qwen/Qwen2.5-0.5B', repo_type: 'model', token_secret: 'hf-token'
      },
    });
    expect((fetchMock.mock.calls[1] as any)[0]).toMatch(/models\/v2\/workspaces\/default\/models$/);
    expect(JSON.parse((fetchMock.mock.calls[1] as any)[1].body)).toEqual({ name: 'qwen', fileset: 'default/qwen' });
  });

  it('lists only models with weights behind them', async() => {
    vi.stubGlobal('fetch', vi.fn(async() => new Response(JSON.stringify({
      data: [{ name: 'served', workspace: 'default' }, { name: 'qwen', workspace: 'default', fileset: 'default/qwen' }],
      pagination: { page: 1, page_size: 100, total_pages: 1 },
    }))));
    expect((await listTrainableModels(inst, 'default')).map(m => m.name)).toEqual(['qwen']);
  });
});

describe('progress', () => {
  it('formats step progress and metrics', () => {
    expect(progressText({ step: 40, max_steps: 100 })).toBe('step 40/100 (40%)');
    expect(progressText({ percentage_done: 12.6 })).toBe('13%');
    expect(formatMetric(0.123456, 4)).toBe('0.1235');
    expect(formatMetric(undefined)).toBe('—');
  });
});
