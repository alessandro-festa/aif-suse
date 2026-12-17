import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  defaultSpec, validateSpec, renderDgd, renderCatalog, renderCachePvc, parseDgd, isUiOwned, statusOf, parseMetrics,
  memoryEstimateGiB, applyDynamoModel, deleteDynamoModel, listDynamoModels, detectPlatform, MANAGED_BY_LABEL,
} from '../services/dynamo';

const LIVE = JSON.parse(readFileSync(new URL('./fixtures/dgd-qwen3-5-2b.json', import.meta.url), 'utf8'));

describe('dynamo spec', () => {
  it('defaults from a Hugging Face id (Qwen3.5 → qwen3 parsers, language-model-only)', () => {
    const s = defaultSpec('Qwen/Qwen3.5-2B');

    expect(s).toMatchObject({
      name: 'qwen3-5-2b', servedModel: 'qwen3.5-2b', reasoningParser: 'qwen3', toolCallParser: 'qwen3_coder', languageModelOnly: true, routerMode: 'kv',
    });
    expect(validateSpec(s)).toEqual([]);
  });

  it('rejects bad input', () => {
    const s = {
      ...defaultSpec('Qwen/Qwen3.5-2B'), name: 'Bad_Name', model: 'nope', gpuMemoryUtilization: 0, workerReplicas: 1.5, maxModelLen: 10,
    };

    expect(validateSpec(s).length).toBe(5);
  });

  it('renders a DGD with KAI scheduler, queue label, shared claim and KV events', () => {
    const d = renderDgd(defaultSpec('Qwen/Qwen3.5-2B'));
    const wk = d.spec.components.find((c: any) => c.type === 'worker');
    const fe = d.spec.components.find((c: any) => c.type === 'frontend');

    expect(d.metadata.labels[MANAGED_BY_LABEL]).toBe('ui');
    expect(wk.podTemplate.spec.schedulerName).toBe('kai-scheduler');
    expect(wk.podTemplate.metadata.labels['kai.scheduler/queue']).toBe('tf-interactive');
    expect(wk.podTemplate.spec.resourceClaims).toEqual([{ name: 'gpu', resourceClaimName: 'gpu-shared' }]);
    expect(wk.podTemplate.spec.containers[0].args).toContain('--kv-events-config');
    expect(fe.podTemplate.spec.containers[0].env).toEqual([{ name: 'DYN_ROUTER_MODE', value: 'kv' }]);
  });

  it('round-robin without queue: no KV events, default scheduler, whole GPU', () => {
    const d = renderDgd({
      ...defaultSpec('Qwen/Qwen3.5-2B'), routerMode: 'round-robin', queue: '', gpu: { kind: 'device' },
    });
    const wk = d.spec.components.find((c: any) => c.type === 'worker');

    expect(wk.podTemplate.spec.schedulerName).toBeUndefined();
    expect(wk.podTemplate.spec.containers[0].args).not.toContain('--kv-events-config');
    expect(wk.podTemplate.spec.containers[0].resources.limits).toEqual({ 'nvidia.com/gpu': '1' });
  });

  it('render → parse round-trips', () => {
    const s = { ...defaultSpec('Qwen/Qwen3.5-2B'), workerReplicas: 2, maxNumSeqs: 4, routerMode: 'random' as const };

    expect(parseDgd(renderDgd(s))).toEqual(s);
  });

  it('parses the live Blueprint DGD as read-only', () => {
    const s = parseDgd(LIVE);

    expect(s).toMatchObject({
      name: 'qwen3-5-2b', model: 'Qwen/Qwen3.5-2B', servedModel: 'qwen3.5-2b', routerMode: 'kv', gpuMemoryUtilization: 0.06,
      maxModelLen: 4096, maxNumSeqs: 8, queue: 'tf-interactive', gpu: { kind: 'claim', claimName: 'gpu-shared' }, reasoningParser: 'qwen3',
    });
    expect(isUiOwned(LIVE)).toBe(false);
  });

  it('status: rolling update not ready, components', () => {
    const st = statusOf(LIVE);

    expect(st.ready).toBe(false);
    expect(st.message).toMatch(/Rolling update/);
    expect(st.components.find(c => c.type === 'worker')).toMatchObject({ replicas: 2, ready: 1 });
  });

  it('catalog entry points at the frontend', () => {
    const c = renderCatalog(defaultSpec('Qwen/Qwen3.5-2B'), 'nvidia-gb10');

    expect(c.data).toMatchObject({ engine: 'dynamo', apiBase: 'http://qwen3-5-2b-frontend.ns-models.svc.cluster.local:8000/v1', accelerator: 'nvidia-gb10' });
    expect(c.metadata.labels['token-factory.suse.com/catalog']).toBe('platform');
    expect(renderCachePvc(defaultSpec('Qwen/Qwen3.5-2B')).metadata.name).toBe('tf-dynamo-qwen3-5-2b-cache');
  });

  it('memory estimate', () => {
    expect(memoryEstimateGiB({ gpuMemoryUtilization: 0.06, workerReplicas: 2 }, 120)).toBe(14.4);
  });
});

describe('dynamo metrics', () => {
  const TEXT = `# HELP x
dynamo_frontend_requests_total{model="qwen3.5-2b",status="success"} 10
dynamo_frontend_requests_total{model="qwen3.5-2b",status="error"} 2
dynamo_frontend_requests_total{model="other",status="success"} 99
dynamo_frontend_inflight_requests{model="qwen3.5-2b"} 1
dynamo_frontend_time_to_first_token_seconds_sum{model="qwen3.5-2b"} 3
dynamo_frontend_time_to_first_token_seconds_count{model="qwen3.5-2b"} 12
dynamo_component_router_kv_hit_rate_sum 4.5
dynamo_component_router_kv_hit_rate_count 9
dynamo_frontend_model_ready{model="qwen3.5-2b"} 1
`;

  it('parses KPIs for one model', () => {
    const m = parseMetrics(TEXT, 'qwen3.5-2b');

    expect(m).toMatchObject({
      requests: 12, errors: 2, inflight: 1, ttftAvg: 0.25, kvHitRate: 0.5, modelReady: true, itlAvg: null,
    });
  });

  it('empty text → zeros and nulls', () => {
    expect(parseMetrics('')).toMatchObject({ requests: 0, ttftAvg: null, kvHitRate: null, modelReady: null });
  });
});

describe('dynamo k8s calls', () => {
  const s = defaultSpec('Qwen/Qwen3.5-2B');
  const notFound = Object.assign(new Error('nf'), { _status: 404 });

  it('creates PVC, DGD and catalog when absent', async() => {
    const calls: any[] = [];
    const store = {
      dispatch: vi.fn(async(_a: string, p: any) => {
        calls.push(p);
        if (!p.method) throw notFound;

        return {};
      })
    };

    await applyDynamoModel(store, 'c-1', s);
    const posts = calls.filter(c => c.method === 'POST');

    expect(posts.map(c => c.data.kind)).toEqual(['PersistentVolumeClaim', 'DynamoGraphDeployment', 'ConfigMap']);
    expect(posts[1].url).toContain('/apis/nvidia.com/v1beta1/namespaces/ns-models/dynamographdeployments');
  });

  it('refuses to overwrite a Blueprint DGD', async() => {
    const store = {
      dispatch: vi.fn(async(_a: string, p: any) => {
        if (p.url.includes('persistentvolumeclaims')) return { metadata: {} };
        if (p.url.includes('dynamographdeployments/')) return LIVE;

        throw notFound;
      })
    };

    await expect(applyDynamoModel(store, 'c-1', s)).rejects.toThrow(/Blueprint/);
    await expect(deleteDynamoModel(store, 'c-1', s)).rejects.toThrow(/Blueprint/);
  });

  it('list: 404 (no Dynamo) → []', async() => {
    const store = { dispatch: vi.fn(async() => { throw notFound }) };

    expect(await listDynamoModels(store, 'c-1')).toEqual([]);
  });

  it('detectPlatform: leaf queues and claims', async() => {
    const store = {
      dispatch: vi.fn(async(_a: string, p: any) => {
        if (p.url.includes('queues')) {
          return {
            items: [
              { metadata: { name: 'token-factory' }, status: { childQueues: ['tf-interactive'] } },
              { metadata: { name: 'tf-interactive' } }, { metadata: { name: 'default-parent-queue' } },
            ]
          };
        }
        if (p.url.includes('resourceclaims')) return { items: [{ metadata: { name: 'gpu-shared', labels: { 'kai.scheduler/queue': 'tf-interactive' } } }, { metadata: { name: 'solo' } }] };

        return { items: [] };
      })
    };

    expect(await detectPlatform(store, 'c-1')).toEqual({
      installed: true, queues: ['tf-interactive'], claims: ['gpu-shared', 'solo'], claimQueues: { 'gpu-shared': 'tf-interactive' },
    });
  });
});

describe('device memory', () => {
  it('GPU label wins, else node memory as unified', async() => {
    const { deviceMemoryFromNodes } = await import('../services/dynamo');

    expect(deviceMemoryFromNodes([{ metadata: { labels: { 'nvidia.com/gpu.memory': '81920' } }, status: { capacity: { memory: '512Gi' } } }])).toEqual({ gib: 80, unified: false });
    expect(deviceMemoryFromNodes([{ metadata: { labels: {} }, status: { capacity: { memory: '129808640Ki' } } }])).toEqual({ gib: 124, unified: true });
    expect(deviceMemoryFromNodes([])).toEqual({ gib: 0, unified: false });
  });
});

describe('dgdRefFromEntry', () => {
  it('finds the DGD from the frontend URL', async() => {
    const { dgdRefFromEntry } = await import('../services/dynamo');
    const e = { cluster: 'c-1', namespace: 'ns-models', data: { engine: 'dynamo', apiBase: 'http://qwen3-5-2b-frontend.ns-models.svc.cluster.local:8000/v1' } };

    expect(dgdRefFromEntry(e)).toEqual({ cluster: 'c-1', namespace: 'ns-models', name: 'qwen3-5-2b' });
    expect(dgdRefFromEntry({ ...e, data: { ...e.data, engine: 'vllm' } })).toBeNull();
  });
});
