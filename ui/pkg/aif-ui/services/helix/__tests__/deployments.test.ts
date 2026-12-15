import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  buildDeploymentConfig, deploymentErrors, createModelDeployment, previewDeploymentConfig, isSettledDeployment, ggufQuant, ensureOllamaProvider, deleteDeployment,
  OLLAMA_IMAGE, servedEngine, servedName, type DeploymentForm,
} from '../deployments';
import type { HelixInstance } from '../helix-client';

const inst: HelixInstance = {
  workloadName: 'h', workloadNamespace: 'h-system', displayName: 'h', blueprintName: 'b', blueprintVersion: '1',
  phase: 'Running', clusterId: 'local', namespace: 'nemo-helix', releaseName: 'nemo-helix', service: 'nemo-helix-api', port: 8080,
};

afterEach(() => vi.unstubAllGlobals());

const form = (over: Partial<DeploymentForm> = {}): DeploymentForm => ({
  name: 'qwen', source: 'huggingface', repoId: 'Qwen/Qwen2.5-0.5B-Instruct', tokenSecret: '', reference: '',
  githubRepo: '', githubRevision: '', githubPath: '', model: '', ggufFile: '', engine: 'vllm',
  imageName: '', imageTag: '', gpu: 1, diskSize: '', loraEnabled: false, ...over,
});

describe('buildDeploymentConfig', () => {
  it('omits blank image and disk so Helix applies the engine defaults', () => {
    expect(buildDeploymentConfig(form(), 'qwen-config', 'default/qwen')).toEqual({
      name:            'qwen-config',
      engine:          'vllm',
      model_spec:      { model_namespace: 'default', model_name: 'qwen', lora_enabled: false },
      executor_config: { gpu: 1 },
      model_entity_id: 'default/qwen',
    });
  });

  it('passes a NIM image, disk size and LoRA through', () => {
    const body = buildDeploymentConfig(form({
      engine: 'nim', imageName: ' nvcr.io/nim/meta/llama ', imageTag: '1.8', diskSize: '100Gi', gpu: 2, loraEnabled: true
    }), 'c', 'system/llama') as any;
    expect(body.executor_config).toEqual({ gpu: 2, disk_size: '100Gi', image_name: 'nvcr.io/nim/meta/llama', image_tag: '1.8' });
    expect(body.model_spec.lora_enabled).toBe(true);
  });
});

describe('Ollama configs', () => {
  it('runs the Ollama image on the generic engine with what to load', () => {
    expect(buildDeploymentConfig(form({ engine: 'ollama', gpu: 0 }), 'qwen-config', undefined, { pull: 'hf.co/Qwen/X-GGUF:Q4_K_M' })).toEqual({
      name:            'qwen-config',
      engine:          'generic',
      model_spec:      {},
      executor_config: {
        gpu:               0,
        image_name:        OLLAMA_IMAGE.name,
        image_tag:         OLLAMA_IMAGE.tag,
        health_check_path: '/',
        additional_envs:   { AIF_OLLAMA_MODEL: 'hf.co/Qwen/X-GGUF:Q4_K_M', AIF_OLLAMA_NAME: 'qwen' },
      },
    });
  });

  it('mounts a workspace model for a GGUF that is not on Hugging Face', () => {
    const body = buildDeploymentConfig(form({ engine: 'ollama', loraEnabled: true }), 'c', 'default/mine', { gguf: 'm.gguf' }) as any;
    expect(body.model_entity_id).toBe('default/mine');
    expect(body.model_spec.lora_enabled).toBe(false);
    expect(body.executor_config.additional_envs).toEqual({ AIF_OLLAMA_GGUF: 'm.gguf', AIF_OLLAMA_NAME: 'qwen' });
  });

  it('reads the quantization from GGUF file names', () => {
    expect(['qwen2.5-0.5b-instruct-q4_k_m.gguf', 'dir/Llama-3.2-1B-IQ3_XS.gguf', 'model-f16.gguf', 'model.gguf'].map(ggufQuant))
      .toEqual(['Q4_K_M', 'IQ3_XS', 'F16', null]);
  });

  it('pulls just one quantization of a Hugging Face-backed workspace model', async() => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ fileset: 'default/qg' }), { status: 200 })) // model entity
      .mockResolvedValueOnce(new Response(JSON.stringify({ storage: { type: 'huggingface', repo_id: 'Qwen/Q-GGUF' } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 201 })) // config
      .mockResolvedValueOnce(new Response(JSON.stringify({ name: 'qwen-deployment' }), { status: 201 }));
    vi.stubGlobal('fetch', fetchMock);
    await createModelDeployment(inst, 'default', form({
      engine: 'ollama', source: 'workspace', model: 'default/qg', ggufFile: 'q-q2_k.gguf', gpu: 0
    }));
    const body = JSON.parse((fetchMock.mock.calls[2] as any)[1].body);
    expect(body.executor_config.additional_envs.AIF_OLLAMA_MODEL).toBe('hf.co/Qwen/Q-GGUF:Q2_K');
    expect(body.model_entity_id).toBeUndefined();
  });

  it('adds an external provider on the deployment Service, tolerating one that exists', async() => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ host_url: 'http://dep-x.ns.svc:8000' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'exists' }), { status: 409 }));
    vi.stubGlobal('fetch', fetchMock);
    const entity = await ensureOllamaProvider(inst, 'default', { name: 'qwen-deployment', workspace: 'default', config: 'qwen-config', model_provider_id: 'default/qwen-deployment' },
      { name: 'qwen-config', workspace: 'default', engine: 'generic', model_spec: {}, executor_config: { additional_envs: { AIF_OLLAMA_NAME: 'qwen' } } });
    expect(entity).toBe('qwen-latest');
    expect((fetchMock.mock.calls[0] as any)[0]).toMatch(/providers\/qwen-deployment$/);
    expect(JSON.parse((fetchMock.mock.calls[1] as any)[1].body)).toEqual({ name: 'qwen-ollama', host_url: 'http://dep-x.ns.svc:8000', description: 'Ollama deployment qwen-deployment' });
  });

  it('removes that provider with the deployment', async() => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ executor_config: { additional_envs: { AIF_OLLAMA_NAME: 'qwen' } } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'gone' }), { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);
    await deleteDeployment(inst, 'default', { name: 'qwen-deployment', workspace: 'default', config: 'qwen-config' });
    expect((fetchMock.mock.calls[2] as any)[0]).toMatch(/providers\/qwen-ollama$/);
    expect((fetchMock.mock.calls[2] as any)[1].method).toBe('DELETE');
  });
});

describe('deploymentErrors', () => {
  it('requires an image for NIM and bounds GPUs by what the cluster has', () => {
    expect(deploymentErrors(form({ name: ' ', repoId: '', engine: 'nim', gpu: 5 }), 4)).toEqual([
      'Name the deployment', 'Enter a Hugging Face repo', 'This engine needs an image name and tag', 'GPUs must be between 1 and 4',
    ]);
    expect(deploymentErrors(form({ source: 'workspace' }), 4)).toEqual(['Choose a model']);
    expect(deploymentErrors(form(), 1)).toEqual([]);
  });

  it('lets Ollama run on CPU and checks its sources', () => {
    expect(deploymentErrors(form({ engine: 'ollama', source: 'reference', gpu: 0 }), 0)).toEqual(['Enter a model reference']);
    expect(deploymentErrors(form({ engine: 'ollama', source: 'workspace', model: 'default/q', gpu: 0 }), 0)).toEqual(['Choose a GGUF file']);
    expect(deploymentErrors(form({ source: 'github', githubRepo: 'nvidia' }), 1)).toEqual(['Enter a GitHub repo as owner/repo']);
    expect(deploymentErrors(form({ gpu: 0 }), 1)).toEqual(['GPUs must be between 1 and 1']);
  });
});

describe('createModelDeployment', () => {
  it('registers the HF model, reuses an existing config, then creates the deployment', async() => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ name: 'qwen' }), { status: 201 })) // fileset
      .mockResolvedValueOnce(new Response(JSON.stringify({ name: 'qwen' }), { status: 201 })) // model entity
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'exists' }), { status: 409 })) // config
      .mockResolvedValueOnce(new Response(JSON.stringify({ name: 'qwen-deployment', status: 'CREATED' }), { status: 201 }));
    vi.stubGlobal('fetch', fetchMock);

    const d = await createModelDeployment(inst, 'default', form());
    expect(d.name).toBe('qwen-deployment');
    expect((fetchMock.mock.calls[2] as any)[0]).toMatch(/models\/v2\/workspaces\/default\/deployment-configs$/);
    expect((fetchMock.mock.calls[3] as any)[0]).toMatch(/models\/v2\/workspaces\/default\/deployments$/);
    expect(JSON.parse((fetchMock.mock.calls[3] as any)[1].body)).toEqual({ name: 'qwen-deployment', config: 'qwen-config' });
  });

  it('skips registration for a workspace model', async() => {
    const fetchMock = vi.fn(async() => new Response(JSON.stringify({ name: 'x' }), { status: 201 }));
    vi.stubGlobal('fetch', fetchMock);
    await createModelDeployment(inst, 'default', form({ source: 'workspace', model: 'system/llama' }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse((fetchMock.mock.calls[0] as any)[1].body).model_entity_id).toBe('system/llama');
  });

  it('posts an edited config, keeping the form name', async() => {
    const fetchMock = vi.fn(async() => new Response(JSON.stringify({ name: 'x' }), { status: 201 }));
    vi.stubGlobal('fetch', fetchMock);
    const edited = { name: 'renamed', engine: 'vllm', executor_config: { gpu: 1, additional_envs: { VLLM_LOGGING_LEVEL: 'DEBUG' } } };
    await createModelDeployment(inst, 'default', form({ source: 'workspace', model: 'system/llama' }), () => {}, edited);
    expect(JSON.parse((fetchMock.mock.calls[0] as any)[1].body)).toEqual({ ...edited, name: 'qwen-config' });
  });
});

describe('previewDeploymentConfig', () => {
  it('shows the HF config without registering anything', async() => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const c = await previewDeploymentConfig(inst, 'default', form());
    expect(fetchMock).not.toHaveBeenCalled();
    expect(c).toMatchObject({ name: 'qwen-config', model_entity_id: 'default/qwen', model_spec: { model_namespace: 'default', model_name: 'qwen' } });
  });
});

it('treats READY, ERROR, DELETED and LOST as settled', () => {
  expect(['READY', 'ERROR', 'PENDING', 'CREATED'].map(isSettledDeployment)).toEqual([true, true, false, false]);
});

describe('lab CPU engines', () => {
  const base = {
    name: 'ace', source: 'huggingface', repoId: 'bartowski/nvidia_AceInstruct-1.5B-GGUF', tokenSecret: '', reference: '', githubRepo: '', githubRevision: '', githubPath: '',
    model: '', ggufFile: '', engine: 'llamacpp', imageName: '', imageTag: '', gpu: 0, diskSize: '', loraEnabled: false, quant: 'Q4_K_M',
  } as any;

  it('runs llama.cpp through the generic engine, pulling the GGUF from Hugging Face', () => {
    expect(buildDeploymentConfig(base, 'ace-config', undefined)).toEqual({
      name:            'ace-config',
      engine:          'generic',
      model_spec:      {},
      executor_config: {
        gpu:               0,
        image_name:        'ghcr.io/ggml-org/llama.cpp',
        image_tag:         'server',
        health_check_path: '/health',
        additional_args:   ['-hf', 'bartowski/nvidia_AceInstruct-1.5B-GGUF:Q4_K_M', '--alias', 'ace', '--host', '0.0.0.0', '--port', '8000', '-c', '4096'],
        additional_envs:   { LLAMA_CACHE: '/tmp/llama.cpp', AIF_ENGINE: 'llamacpp', AIF_SERVED_NAME: 'ace', AIF_SERVED_MODEL: 'bartowski/nvidia_AceInstruct-1.5B-GGUF' },
      },
    });
  });

  it('marks the config so the READY step can register its provider', () => {
    const c: any = buildDeploymentConfig(base, 'ace-config', undefined);
    expect(servedEngine(c)).toBe('llamacpp');
    expect(servedName(c)).toBe('ace');
  });

  it('needs no GPU, and a quantization for llama.cpp', () => {
    expect(deploymentErrors(base, 0)).toEqual([]);
    expect(deploymentErrors({ ...base, quant: '' }, 0)).toContain('Choose the GGUF quantization to pull');
  });
});

describe('llama.cpp from a Helix fileset', () => {
  const f = {
    name: 'qwen05-geeko', source: 'fileset', repoId: '', tokenSecret: '', reference: '', githubRepo: '', githubRevision: '', githubPath: '',
    model: '', ggufFile: '', engine: 'llamacpp', imageName: '', imageTag: '', gpu: 0, diskSize: '', loraEnabled: false, quant: '',
    modelUrl: 'http://nemo-helix-api.nemo-helix.svc.cluster.local:8080/apis/files/v2/workspaces/default/filesets/qwen05-geeko/-/model.gguf',
  } as any;

  it('downloads the GGUF by URL and keeps it under a local path (no router mode)', () => {
    const c: any = buildDeploymentConfig(f, 'qwen05-geeko-config', undefined);
    expect(c.executor_config.additional_args.slice(0, 4)).toEqual(['-mu', f.modelUrl, '-m', '/tmp/llama.cpp/qwen05-geeko.gguf']);
    expect(c.executor_config.additional_envs.AIF_SERVED_MODEL).toBe('fileset qwen05-geeko/-/model.gguf');
    expect(deploymentErrors(f, 0)).toEqual([]);
    expect(deploymentErrors({ ...f, modelUrl: '' }, 0)).toContain('Choose the fileset and GGUF file');
  });
});
