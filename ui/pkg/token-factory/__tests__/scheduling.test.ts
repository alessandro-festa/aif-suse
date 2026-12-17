import { describe, expect, it, vi } from 'vitest';
import {
  weightToQueue, weightOf, clampWeight, tenantQueueName, dedicatedName, parseQueue, renderQueue, applyQueue, deleteQueue,
  preemptibleOf, gpuWorkloadsFromPods, gpuNodesFrom, dedicatedSpec, applyDedicated, removeDedicated,
} from '../services/scheduling';
import { renderDgd, parseDgd, defaultSpec, validateSpec, MANAGED_BY_LABEL } from '../services/dynamo';
import type { Factory } from '../services/token-factory';

const PRIOS = {
  inference: 125, build: 100, 'build-preemptible': 75, train: 50
};

describe('weights', () => {
  it('maps weight to the tier scale: 100 = interactive (300 / 3), 33 = batch (100 / 1)', () => {
    expect(weightToQueue(100)).toEqual({ priority: 300, overQuotaWeight: 3 });
    expect(weightToQueue(67)).toEqual({ priority: 201, overQuotaWeight: 2 });
    expect(weightToQueue(33)).toEqual({ priority: 99, overQuotaWeight: 1 });
    expect(weightOf(300)).toBe(100);
    expect(weightOf(200)).toBe(67);
    expect(weightOf(null)).toBe(0);
    expect(clampWeight(0)).toBe(1);
    expect(clampWeight(400)).toBe(100);
  });

  it('names tenant queues and dedicated instances within Kubernetes limits', () => {
    expect(tenantQueueName('telco-ops', 'customer-care')).toBe('tf-t-telco-ops-customer-care');
    expect(dedicatedName('Qwen/Qwen3.5-2B', 'customer-care')).toBe('qwen3-5-2b-customer-care');
    const long = dedicatedName('org/a-very-long-model-name-that-goes-on-and-on', 'a-tenant-with-a-long-name');

    expect(long.length).toBeLessThanOrEqual(42);
    expect(long).toMatch(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/);
    expect(long.endsWith('-a-tenant-with-a-long')).toBe(true);   // tenant part capped at 20
  });
});

describe('queues', () => {
  it('parses tier queues as read-only and UI queues with tenant labels', () => {
    const tier = parseQueue({
      metadata: { name: 'tf-interactive', labels: { 'token-factory.suse.com/tier-queue': 'true', 'app.kubernetes.io/managed-by': 'Helm' } },
      spec:     { parentQueue: 'token-factory', priority: 300, resources: { gpu: { quota: -1, limit: -1, overQuotaWeight: 3 } } },
    });

    expect(tier).toMatchObject({
      tier: true, uiOwned: false, weight: 100, overQuotaWeight: 3, parent: 'token-factory'
    });
    const ui = parseQueue(renderQueue({ name: 'tf-t-a-b', weight: 50, tenant: { factory: 'a', alias: 'b' } }));

    expect(ui).toMatchObject({
      uiOwned: true, tier: false, weight: 50, priority: 150, tenant: 'b', factory: 'a', gpuQuota: -1
    });
  });

  function queueStore(existing: any) {
    const calls: any[] = [];

    return {
      calls,
      dispatch: vi.fn(async(_a: string, req: any) => {
        calls.push(req);
        if (!req.method || req.method === 'GET') {
          if (existing) return existing;
          throw Object.assign(new Error('nf'), { _status: 404 });
        }

        return {};
      }),
    };
  }

  it('creates a queue under token-factory, refuses Blueprint queues', async() => {
    const s = queueStore(null);

    await applyQueue(s, 'c-1', { name: 'tf-t-a-b', weight: 80 });
    const post = s.calls.find(c => c.method === 'POST');

    expect(post.url).toBe('/k8s/clusters/c-1/apis/scheduling.run.ai/v2/queues');
    expect(post.data.spec).toMatchObject({ parentQueue: 'token-factory', priority: 240 });
    expect(post.data.spec.resources.gpu).toEqual({ quota: -1, limit: -1, overQuotaWeight: 2 });

    const bp = queueStore({ metadata: { name: 'tf-batch', labels: {} } });

    await expect(applyQueue(bp, 'c-1', { name: 'tf-batch', weight: 10 })).rejects.toThrow(/Blueprint/);
    await expect(deleteQueue(bp, 'c-1', 'tf-batch')).rejects.toThrow(/Blueprint/);
  });

  it('refuses to delete a queue in use', async() => {
    const s = queueStore({ metadata: { name: 'q', labels: { [MANAGED_BY_LABEL]: 'ui' } } });

    await expect(deleteQueue(s, 'c-1', 'q', [{ queue: 'q', owner: 'qwen' } as any])).rejects.toThrow(/used by qwen/);
  });
});

describe('workloads and nodes', () => {
  it('KAI preemption: below 100 preemptible, no class = train, default scheduler unknown', () => {
    expect(preemptibleOf('kai-scheduler', 'inference', PRIOS)).toBe(false);
    expect(preemptibleOf('kai-scheduler', 'build-preemptible', PRIOS)).toBe(true);
    expect(preemptibleOf('kai-scheduler', '', PRIOS)).toBe(true);
    expect(preemptibleOf('default-scheduler', 'inference', PRIOS)).toBeNull();
  });

  it('lists GPU and KAI pods with owner, queue and pending reason', () => {
    const pods = [
      {
        metadata: {
          name: 'qwen-worker-x', namespace: 'ns-models', labels: { 'nvidia.com/dynamo-graph-deployment-name': 'qwen3-5-2b', 'kai.scheduler/queue': 'tf-interactive' }, ownerReferences: [{ kind: 'ReplicaSet', name: 'qwen-worker-abc12345' }]
        },
        spec:   { schedulerName: 'kai-scheduler', priorityClassName: 'inference', nodeName: 'spark', resourceClaims: [{ name: 'gpu', resourceClaimName: 'gpu-shared' }] },
        status: { phase: 'Running' },
      },
      {
        metadata: { name: 'nim-0', namespace: 'ns-models', ownerReferences: [{ kind: 'StatefulSet', name: 'nim' }] },
        spec:     { containers: [{ resources: { limits: { 'nvidia.com/gpu': '1' } } }] },
        status:   { phase: 'Pending', conditions: [{ type: 'PodScheduled', status: 'False', message: '0/1 nodes available' }] },
      },
      { metadata: { name: 'web', namespace: 'x' }, spec: { containers: [{}] }, status: { phase: 'Running' } },
    ];
    const w = gpuWorkloadsFromPods(pods, PRIOS);

    expect(w.map(x => x.owner)).toEqual(['nim', 'qwen3-5-2b']);
    expect(w[1]).toMatchObject({
      kind: 'dynamo', queue: 'tf-interactive', preemptible: false, node: 'spark', gpu: 'claim gpu-shared'
    });
    expect(w[0]).toMatchObject({
      kind: 'statefulset', queue: '', preemptible: null, pending: '0/1 nodes available', gpu: '1 GPU'
    });
  });

  it('finds DRA GPUs (GB10, unified memory) and device-plugin GPUs', () => {
    const nodes = [
      { metadata: { name: 'spark', labels: {} }, status: { capacity: { memory: '127535284Ki' }, conditions: [{ type: 'Ready', status: 'True' }] } },
      { metadata: { name: 'h100', labels: { 'nvidia.com/gpu.product': 'NVIDIA-H100', 'nvidia.com/gpu.memory': '81559' } }, status: { allocatable: { 'nvidia.com/gpu': '8' } } },
      { metadata: { name: 'cpu', labels: {} }, status: {} },
    ];
    const slices = [{ spec: { nodeName: 'spark', driver: 'gpu.nvidia.com', devices: [{ name: 'gpu-0', attributes: { type: { string: 'gpu' }, productName: { string: 'NVIDIA GB10' } } }] } },
      { spec: { nodeName: 'spark', driver: 'compute-domain.nvidia.com', devices: [{ name: 'channel-0', attributes: { type: { string: 'channel' } } }] } }];
    const n = gpuNodesFrom(nodes, slices);

    expect(n.find(x => x.name === 'spark')).toMatchObject({
      product: 'NVIDIA GB10', gpus: 1, unified: true, dra: true, memoryGiB: 122, ready: true
    });
    expect(n.find(x => x.name === 'h100')).toMatchObject({
      gpus: 8, memoryGiB: 80, dra: false, unified: false
    });
    expect(n.find(x => x.name === 'cpu')).toMatchObject({ product: '', gpus: 0 });
  });
});

describe('placement on Dynamo models', () => {
  it('renders priority class, node pin and tenant labels, and parses them back', () => {
    const s = {
      ...defaultSpec('Qwen/Qwen3.5-2B'), preemptible: true, node: 'spark-8528', tenant: { factory: 'telco-ops', alias: 'customer-care', teamId: 't1', weight: 60 }
    };
    const d = renderDgd(s);
    const wk = d.spec.components.find((c: any) => c.type === 'worker');

    expect(wk.podTemplate.spec.priorityClassName).toBe('build-preemptible');
    expect(wk.podTemplate.spec.nodeSelector).toEqual({ 'kubernetes.io/hostname': 'spark-8528' });
    expect(wk.podTemplate.metadata.labels['token-factory.suse.com/tenant']).toBe('customer-care');
    expect(d.metadata.annotations['token-factory.suse.com/team-id']).toBe('t1');
    expect(parseDgd(d)).toEqual(s);
    const shared = renderDgd(defaultSpec('Qwen/Qwen3.5-2B')).spec.components.find((c: any) => c.type === 'worker');

    expect(shared.podTemplate.spec.priorityClassName).toBe('inference');
    expect(shared.podTemplate.spec.nodeSelector).toBeUndefined();
  });

  it('preemptible needs a KAI queue', () => {
    expect(validateSpec({ ...defaultSpec('Qwen/Qwen3.5-2B'), queue: '', preemptible: true })).toEqual([expect.stringMatching(/KAI queue/)]);
  });
});

describe('dedicated capacity', () => {
  const factory = { name: 'telco-ops', namespace: 'tf-telco-ops', cluster: 'c-1' } as Factory;
  const req = {
    factory, tenant: { id: 't1', alias: 'customer-care', displayName: 'Customer Care' }, model: 'Qwen/Qwen3.5-2B', weight: 80, preemptible: false, node: '', gpuMemoryUtilization: 0.08, gpuClaim: 'gpu-shared', inputPerM: 0.1, outputPerM: 0.3,
  };

  it('spec: tenant queue, instance name, tenant ref', () => {
    expect(dedicatedSpec(req)).toMatchObject({
      name: 'qwen3-5-2b-customer-care', servedModel: 'qwen3-5-2b-customer-care', queue: 'tf-t-telco-ops-customer-care', gpuMemoryUtilization: 0.08, tenant: { teamId: 't1' }
    });
  });

  function store(teamModels: string[], offerings: any[] = []) {
    const writes: any[] = [];
    const s = {
      writes,
      dispatch: vi.fn(async(_a: string, r: any) => {
        const url: string = r.url;

        if (url.endsWith('/secrets/tf-credentials')) return { data: { PROXY_MASTER_KEY: btoa('k') } };
        if (url.includes('/proxy/')) {
          const path = url.split('/proxy')[1].split('?')[0];

          if (path === '/model/info') return { data: offerings };
          if (path === '/team/info') return { team_info: { team_id: 't1', models: teamModels } };
          writes.push({ path, body: r.data });

          return {};
        }
        if (!r.method || r.method === 'GET') {
          if (url.endsWith('/dynamographdeployments')) return { items: [] };
          throw Object.assign(new Error('nf'), { _status: 404 });
        }
        writes.push({ method: r.method, url, body: r.data });

        return {};
      }),
    };

    return s;
  }

  it('creates queue → DGD → offering for the tenant → allowlist', async() => {
    const s = store(['auto']);
    const steps: any[] = [];

    await applyDedicated(s, req, x => steps.push(x));
    const kinds = s.writes.map(w => w.body?.kind || w.path);

    expect(kinds).toEqual(['Queue', 'PersistentVolumeClaim', 'DynamoGraphDeployment', 'ConfigMap', '/model/new', '/team/update']);
    const model = s.writes.find(w => w.path === '/model/new').body;

    expect(model.model_name).toBe('qwen3-5-2b-customer-care');
    expect(model.model_info).toMatchObject({ tf_tenant: 't1', tf_tenant_alias: 'customer-care', engine: 'dynamo' });
    expect(s.writes.find(w => w.path === '/team/update').body.models).toEqual(['auto', 'qwen3-5-2b-customer-care']);
    expect(steps.at(-1).every((x: any) => x.state === 'done')).toBe(true);
  });

  it('shared claim with a queue label: instance joins that queue, no tenant queue, weight kept on the instance', async() => {
    const s = store(['auto']);

    const spec = await applyDedicated(s, { ...req, claimQueue: 'tf-interactive' });

    expect(spec.queue).toBe('tf-interactive');
    expect(spec.tenant?.weight).toBe(80);
    expect(s.writes.some(w => w.body?.kind === 'Queue')).toBe(false);
    const dgd = s.writes.find(w => w.body?.kind === 'DynamoGraphDeployment').body;

    expect(dgd.metadata.annotations['token-factory.suse.com/weight']).toBe('80');
    expect(parseDgd(dgd).tenant).toEqual({
      factory: 'telco-ops', alias: 'customer-care', teamId: 't1', weight: 80
    });
    // a whole GPU (no claim) gets the tenant's own queue even when claims have labels
    expect(dedicatedSpec({ ...req, gpuClaim: '', claimQueue: 'tf-interactive' }).queue).toBe('tf-t-telco-ops-customer-care');
  });

  it('leaves an all-offerings tenant alone', async() => {
    const s = store([]);

    await applyDedicated(s, req);
    expect(s.writes.some(w => w.path === '/team/update')).toBe(false);
  });

  it('remove: never turns an allowlist into "all offerings"', async() => {
    const dgd = renderDgd(dedicatedSpec(req));
    const writes: any[] = [];
    const s = {
      dispatch: vi.fn(async(_a: string, r: any) => {
        const url: string = r.url;

        if (url.endsWith('/secrets/tf-credentials')) return { data: { PROXY_MASTER_KEY: btoa('k') } };
        if (url.includes('/proxy/')) {
          const path = url.split('/proxy')[1].split('?')[0];

          if (path === '/model/info') return { data: [{ model_name: 'qwen3-5-2b-customer-care', model_info: { id: 'm9', db_model: true } }] };
          if (path === '/team/info') return { team_info: { team_id: 't1', models: ['qwen3-5-2b-customer-care'] } };
          writes.push({ path, body: r.data });

          return {};
        }
        if (r.method === 'DELETE') {
          writes.push({ method: 'DELETE', url });

          return {};
        }
        if (url.endsWith('/dynamographdeployments')) return { items: [dgd] };
        if (url.endsWith('/dynamographdeployments/qwen3-5-2b-customer-care')) return dgd;
        if (url.endsWith('/queues')) return { items: [renderQueue({ name: 'tf-t-telco-ops-customer-care', weight: 80 })] };
        if (url.endsWith('/queues/tf-t-telco-ops-customer-care')) return renderQueue({ name: 'tf-t-telco-ops-customer-care', weight: 80 });
        throw Object.assign(new Error('nf'), { _status: 404 });
      }),
    };

    await removeDedicated(s, factory, { id: 't1', alias: 'customer-care' });
    expect(writes.find(w => w.path === '/model/delete').body).toEqual({ id: 'm9' });
    expect(writes.find(w => w.path === '/team/update').body.models).toEqual(['no-default-models']);
    expect(writes.filter(w => w.method === 'DELETE').map(w => w.url.split('/').pop())).toEqual(['qwen3-5-2b-customer-care', 'tf-catalog-qwen3-5-2b-customer-care-dynamo', 'tf-t-telco-ops-customer-care']);
  });
});
