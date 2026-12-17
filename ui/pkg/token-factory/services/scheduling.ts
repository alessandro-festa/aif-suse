// In-cluster scheduling for Token Factory engines (aif-tf PRD-02 TF-FL-016…018, design
// docs/plans/2026-12-17-tenant-placement-scheduling.md).
//
// KAI Scheduler does the placement inside a cluster: queues with priority and over-quota weight, preemption of
// pods whose priority class is below 100, GPU sharing. This module
//  - reads KAI queues, GPU workloads and GPU nodes of a cluster (Scheduling page),
//  - owns UI-created queues (label token-factory.suse.com/managed-by=ui) under the parent `token-factory`; the tier
//    queues tf-interactive / tf-standard / tf-batch come from the tf-engine-dynamo Blueprint and stay read-only,
//  - deploys and removes a tenant's **dedicated capacity**: its own KAI queue (the tenant's weight), a Dynamo model
//    instance in that queue (node, preemptible) and an offering only that tenant can call.
// Weight 1–100 maps to queue priority = 3 × weight and over-quota weight = weight / 33 (≥ 1), the same scale as the
// tier queues (interactive 300/3 = weight 100, standard 200/2 ≈ 67, batch 100/1 ≈ 33).
import {
  k8sBase, REQUEST_TIMEOUT, listOfferings, publishOffering, unpublishOffering, litellm,
  type Factory,
} from './token-factory';
import {
  MANAGED_BY_LABEL, KAI_SCHEDULER, KAI_QUEUE_LABEL, TENANT_LABEL, FACTORY_LABEL, applyDynamoModel, deleteDynamoModel, defaultSpec,
  frontendBase, catalogName, listDynamoModels, type DynamoSpec, type DynamoModel,
} from './dynamo';

interface Dispatchable { dispatch(action: string, payload?: any): Promise<any>; }

export const KAI_API = 'apis/scheduling.run.ai/v2';
export const TF_PARENT_QUEUE = 'token-factory';
export const TIER_QUEUE_LABEL = 'token-factory.suse.com/tier-queue';
const JSON_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json' };

const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const is404 = (e: any) => (e?._status || e?.status) === 404;
const num = (v: unknown, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);

// ---------- weights and names ----------

export const clampWeight = (w: number) => Math.min(100, Math.max(1, Math.round(num(w, 50))));
export const weightToQueue = (w: number) => ({ priority: clampWeight(w) * 3, overQuotaWeight: Math.max(1, Math.round(clampWeight(w) / 33)) });
/** Weight shown for a queue (from its priority; 0 when it has none). */
export const weightOf = (priority: number | null) => (priority ? Math.min(100, Math.max(1, Math.round(priority / 3))) : 0);

const dns = (s: string, max: number) => s.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max).replace(/-+$/, '');

/** KAI queue of a tenant's dedicated capacity. */
export function tenantQueueName(factory: string, alias: string): string {
  return dns(`tf-t-${ factory }-${ alias }`, 63);
}

/** DGD name and served model of a tenant's dedicated instance: <model>-<tenant>, at most 42 characters. */
export function dedicatedName(model: string, alias: string): string {
  const base = dns(model.split('/').pop() || 'model', 41);
  const suffix = `-${ dns(alias, 20) }`;

  return dns(`${ base.slice(0, 42 - suffix.length) }${ suffix }`, 42);
}

// ---------- queues ----------

export interface KaiQueue {
  name:            string;
  parent:          string;
  priority:        number | null;
  overQuotaWeight: number;
  /** GPU quota and limit (-1 = unlimited). */
  gpuQuota:        number;
  gpuLimit:        number;
  children:        string[];
  weight:          number;
  /** Created by the UI (editable); otherwise by a Blueprint / Helm (read-only). */
  uiOwned:         boolean;
  tier:            boolean;
  tenant:          string;
  factory:         string;
}

export function parseQueue(q: any): KaiQueue {
  const s = q?.spec || {}, l = q?.metadata?.labels || {};
  const gpu = s.resources?.gpu || {};
  const priority = s.priority === undefined || s.priority === null ? null : num(s.priority);

  return {
    name:            String(q?.metadata?.name || ''),
    parent:          String(s.parentQueue || ''),
    priority,
    overQuotaWeight: num(gpu.overQuotaWeight, 1),
    gpuQuota:        num(gpu.quota, -1),
    gpuLimit:        num(gpu.limit, -1),
    children:        arr(q?.status?.childQueues).map(String),
    weight:          weightOf(priority),
    uiOwned:         l[MANAGED_BY_LABEL] === 'ui',
    tier:            l[TIER_QUEUE_LABEL] === 'true',
    tenant:          String(l[TENANT_LABEL] || ''),
    factory:         String(l[FACTORY_LABEL] || ''),
  };
}

export interface QueueRequest {
  name:      string;
  weight:    number;
  /** GPU quota in GPUs (-1 = no guaranteed quota, uses over-quota share). Inference pods need -1 on a shared claim. */
  gpuQuota?: number;
  parent?:   string;
  tenant?:   { factory: string; alias: string };
}

const QUEUE_NAME_RE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

export function renderQueue(r: QueueRequest): Record<string, any> {
  const { priority, overQuotaWeight } = weightToQueue(r.weight);
  const res = (quota: number) => ({ quota, limit: -1, overQuotaWeight });

  return {
    apiVersion: 'scheduling.run.ai/v2',
    kind:       'Queue',
    metadata:   {
      name:   r.name,
      labels: { [MANAGED_BY_LABEL]: 'ui', ...(r.tenant ? { [TENANT_LABEL]: r.tenant.alias, [FACTORY_LABEL]: r.tenant.factory } : {}) },
    },
    spec: {
      parentQueue: r.parent || TF_PARENT_QUEUE,
      priority,
      resources:   { gpu: res(r.gpuQuota ?? -1), cpu: res(-1), memory: res(-1) },
    },
  };
}

const queuesUrl = (cluster: string) => `${ k8sBase(cluster) }/${ KAI_API }/queues`;

/** KAI queues of a cluster; null when KAI is not installed there. */
export async function listQueues(store: Dispatchable, cluster: string): Promise<KaiQueue[] | null> {
  try {
    const res = await store.dispatch('rancher/request', { url: queuesUrl(cluster), timeout: REQUEST_TIMEOUT });

    return arr(res?.items).map(parseQueue).sort((a, b) => (b.priority ?? -1) - (a.priority ?? -1) || a.name.localeCompare(b.name));
  } catch (e: any) {
    if (is404(e)) return null;
    throw e;
  }
}

/** Creates or updates a UI-owned queue. Refuses queues from a Blueprint (Fleet would revert the edit). */
export async function applyQueue(store: Dispatchable, cluster: string, r: QueueRequest): Promise<void> {
  if (!QUEUE_NAME_RE.test(r.name)) throw new Error('Queue name: lowercase letters, digits and "-", at most 63 characters.');
  const body = renderQueue(r);
  let cur: any = null;

  try {
    cur = await store.dispatch('rancher/request', { url: `${ queuesUrl(cluster) }/${ r.name }`, timeout: REQUEST_TIMEOUT });
  } catch (e: any) {
    if (!is404(e)) throw e;
  }
  if (cur) {
    if (cur.metadata?.labels?.[MANAGED_BY_LABEL] !== 'ui') throw new Error(`Queue ${ r.name } comes from a Blueprint; change it there`);
    await store.dispatch('rancher/request', {
      url:     `${ queuesUrl(cluster) }/${ r.name }`,
      method:  'PUT',
      headers: JSON_HEADERS,
      data:    { ...body, metadata: { ...cur.metadata, labels: { ...(cur.metadata?.labels || {}), ...body.metadata.labels } } },
      timeout: REQUEST_TIMEOUT,
    });
  } else {
    await store.dispatch('rancher/request', {
      url: queuesUrl(cluster), method: 'POST', headers: JSON_HEADERS, data: body, timeout: REQUEST_TIMEOUT,
    });
  }
}

/** Deletes a UI-owned queue that no workload uses. */
export async function deleteQueue(store: Dispatchable, cluster: string, name: string, workloads: GpuWorkload[] = []): Promise<void> {
  let cur: any = null;

  try {
    cur = await store.dispatch('rancher/request', { url: `${ queuesUrl(cluster) }/${ name }`, timeout: REQUEST_TIMEOUT });
  } catch (e: any) {
    if (is404(e)) return;
    throw e;
  }
  if (cur?.metadata?.labels?.[MANAGED_BY_LABEL] !== 'ui') throw new Error(`Queue ${ name } comes from a Blueprint`);
  const users = workloads.filter(w => w.queue === name);

  if (users.length) throw new Error(`Queue ${ name } is used by ${ users.map(w => w.owner).join(', ') }`);
  await store.dispatch('rancher/request', { url: `${ queuesUrl(cluster) }/${ name }`, method: 'DELETE', timeout: REQUEST_TIMEOUT });
}

// ---------- workloads and nodes ----------

export interface GpuWorkload {
  namespace:     string;
  pod:           string;
  /** Owning model: DGD name, Deployment / StatefulSet name, or the pod. */
  owner:         string;
  kind:          'dynamo' | 'deployment' | 'statefulset' | 'pod';
  scheduler:     string;
  /** KAI queue ('' = not scheduled by KAI). */
  queue:         string;
  priorityClass: string;
  /** null = unknown (default scheduler, no priority-based preemption by KAI). */
  preemptible:   boolean | null;
  node:          string;
  phase:         string;
  /** Why the pod waits (PodScheduled condition), '' when scheduled. */
  pending:       string;
  gpu:           string;
  tenant:        string;
  factory:       string;
}

/** KAI semantics: priority below 100 is preemptible; a KAI pod without a priority class gets `train` (50). */
export function preemptibleOf(scheduler: string, priorityClass: string, values: Record<string, number>): boolean | null {
  if (scheduler !== KAI_SCHEDULER) return null;
  if (!priorityClass) return true;
  const v = values[priorityClass];

  return v === undefined ? null : v < 100;
}

function gpuOf(spec: any): string {
  const claims = arr(spec?.resourceClaims).map((c: any) => c?.resourceClaimName || c?.resourceClaimTemplateName).filter(Boolean);

  if (claims.length) return `claim ${ claims.join(', ') }`;
  const n = arr(spec?.containers).reduce((s: number, c: any) => s + num(c?.resources?.limits?.['nvidia.com/gpu'] ?? c?.resources?.limits?.['amd.com/gpu']), 0);

  return n ? `${ n } GPU` : '';
}

const ownerOf = (p: any): { owner: string; kind: GpuWorkload['kind'] } => {
  const l = p?.metadata?.labels || {};
  const dgd = l['nvidia.com/dynamo-graph-deployment-name'];

  if (dgd) return { owner: dgd, kind: 'dynamo' };
  const ref = arr(p?.metadata?.ownerReferences)[0];

  if (ref?.kind === 'StatefulSet') return { owner: ref.name, kind: 'statefulset' };
  if (ref?.kind === 'ReplicaSet') return { owner: String(ref.name).replace(/-[a-z0-9]{8,10}$/, ''), kind: 'deployment' };

  return { owner: p?.metadata?.name, kind: 'pod' };
};

/** Pods that use a GPU (DRA claim or device limit) or are scheduled by KAI (pure). */
export function gpuWorkloadsFromPods(pods: any[], priorities: Record<string, number>): GpuWorkload[] {
  return pods.filter((p) => {
    const s = p?.spec || {};

    return s.schedulerName === KAI_SCHEDULER || !!gpuOf(s);
  }).filter(p => !['Succeeded', 'Failed'].includes(p?.status?.phase)).map((p) => {
    const s = p.spec || {}, l = p.metadata?.labels || {};
    const scheduled = arr(p.status?.conditions).find((c: any) => c?.type === 'PodScheduled');
    const scheduler = String(s.schedulerName || 'default-scheduler');

    return {
      namespace:     p.metadata?.namespace,
      pod:           p.metadata?.name,
      ...ownerOf(p),
      scheduler,
      queue:         String(l[KAI_QUEUE_LABEL] || ''),
      priorityClass: String(s.priorityClassName || ''),
      preemptible:   preemptibleOf(scheduler, String(s.priorityClassName || ''), priorities),
      node:          String(s.nodeName || ''),
      phase:         String(p.status?.phase || ''),
      pending:       scheduled?.status === 'False' ? String(scheduled.message || scheduled.reason || 'Unschedulable') : '',
      gpu:           gpuOf(s),
      tenant:        String(l[TENANT_LABEL] || ''),
      factory:       String(l[FACTORY_LABEL] || ''),
    };
  }).sort((a, b) => a.owner.localeCompare(b.owner));
}

export interface GpuNode {
  name:          string;
  product:       string;
  gpus:          number;
  /** GPU memory per GPU, GiB (0 = unknown); unified = the node memory (GB10). */
  memoryGiB:     number;
  unified:       boolean;
  /** GPUs come from DRA ResourceSlices (claims) rather than a device plugin. */
  dra:           boolean;
  ready:         boolean;
  unschedulable: boolean;
}

const qtyGiB = (q: unknown): number => {
  const m = String(q || '').match(/^(\d+(?:\.\d+)?)(Ki|Mi|Gi|Ti)?$/);

  if (!m) return 0;
  const f: Record<string, number> = {
    Ki: 1 / 1048576, Mi: 1 / 1024, Gi: 1, Ti: 1024
  };

  return Number(m[1]) * (m[2] ? f[m[2]] : 1 / 1073741824);
};

const attr = (d: any, k: string) => {
  const v = d?.attributes?.[k];

  return v ? String(v.string ?? v.version ?? v.int ?? v.bool ?? '') : '';
};

/** GPU nodes from the device plugin (labels, allocatable) and DRA ResourceSlices (gpu.nvidia.com / gpu.amd.com) (pure). */
export function gpuNodesFrom(nodes: any[], slices: any[] = []): GpuNode[] {
  const dra: Record<string, { product: string; gpus: number }> = {};

  for (const sl of slices) {
    const node = sl?.spec?.nodeName;

    if (!node || !/^gpu\./.test(String(sl?.spec?.driver || ''))) continue;
    for (const d of arr(sl?.spec?.devices)) {
      if (attr(d, 'type') && attr(d, 'type') !== 'gpu') continue;
      const cur = dra[node] || (dra[node] = { product: '', gpus: 0 });

      cur.gpus += 1;
      cur.product = cur.product || attr(d, 'productName');
    }
  }

  return nodes.map((n) => {
    const name = String(n?.metadata?.name || '');
    const l = n?.metadata?.labels || {};
    const plugin = num(n?.status?.allocatable?.['nvidia.com/gpu'] ?? n?.status?.allocatable?.['amd.com/gpu']);
    const mem = num(l['nvidia.com/gpu.memory']);
    const d = dra[name];
    const product = String(l['nvidia.com/gpu.product'] || l['amd.com/gpu.product-name'] || d?.product || '');
    const unified = !mem && /GB10|GH200|GB200/i.test(product);

    return {
      name,
      product,
      gpus:          plugin || num(l['nvidia.com/gpu.count']) || d?.gpus || 0,
      memoryGiB:     mem ? Math.round(mem / 1024) : unified ? Math.round(qtyGiB(n?.status?.capacity?.memory)) : 0,
      unified,
      dra:           !plugin && !!d,
      ready:         arr(n?.status?.conditions).some((c: any) => c?.type === 'Ready' && c?.status === 'True'),
      unschedulable: !!n?.spec?.unschedulable,
    };
  }).sort((a, b) => Number(!!b.product) - Number(!!a.product) || a.name.localeCompare(b.name));
}

export interface ClusterScheduling {
  kai:        boolean;
  queues:     KaiQueue[];
  workloads:  GpuWorkload[];
  nodes:      GpuNode[];
  priorities: Record<string, number>;
  models:     DynamoModel[];
}

export async function loadScheduling(store: Dispatchable, cluster: string): Promise<ClusterScheduling> {
  const base = k8sBase(cluster);
  const get = (url: string) => store.dispatch('rancher/request', { url, timeout: REQUEST_TIMEOUT });
  const [queues, pods, nodes, pcs, models, slices] = await Promise.all([
    listQueues(store, cluster),
    get(`${ base }/api/v1/pods`),
    get(`${ base }/api/v1/nodes`),
    get(`${ base }/apis/scheduling.k8s.io/v1/priorityclasses`).catch(() => null),
    listDynamoModels(store, cluster).catch(() => []),
    get(`${ base }/apis/resource.k8s.io/v1/resourceslices`).catch(() => null),
  ]);
  const priorities: Record<string, number> = {};

  for (const pc of arr(pcs?.items)) priorities[pc?.metadata?.name] = num(pc?.value);

  return {
    kai:       queues !== null,
    queues:    queues || [],
    workloads: gpuWorkloadsFromPods(arr(pods?.items), priorities),
    nodes:     gpuNodesFrom(arr(nodes?.items), arr(slices?.items)),
    priorities,
    models,
  };
}

// ---------- dedicated capacity (per tenant) ----------

export interface DedicatedRequest {
  factory:     Factory;
  tenant:      { id: string; alias: string; displayName: string };
  /** Hugging Face id of the model to run, e.g. Qwen/Qwen3.5-2B. */
  model:       string;
  weight:      number;
  preemptible: boolean;
  node:        string;
  gpuMemoryUtilization: number;
  /** ResourceClaim for the GPU ('' = a whole device). */
  gpuClaim:    string;
  inputPerM:   number;
  outputPerM:  number;
  accelerator?: string;
  /** The tenant's current instance: keep its name and tuning, change only the placement. */
  base?:       DynamoSpec;
  /** KAI queue label of the shared claim (DynamoPlatform.claimQueues): KAI requires every pod of the claim in it. */
  claimQueue?: string;
}

export interface DedicatedCapacity {
  queue:    KaiQueue | null;
  model:    DynamoModel | null;
  offering: string;
  /** The tenant's weight: its queue's, else the one kept on the instance (shared claim). */
  weight:   number;
}

/** The spec of a tenant's dedicated instance (pure). */
export function dedicatedSpec(r: DedicatedRequest): DynamoSpec {
  const d = r.base || defaultSpec(r.model);
  const name = r.base?.name || dedicatedName(r.model, r.tenant.alias);

  return {
    ...d,
    name,
    servedModel:          r.base?.servedModel || name,
    displayName:          r.base?.displayName || `${ r.model.split('/').pop() } for ${ r.tenant.displayName || r.tenant.alias } (dedicated)`,
    // a shared DRA claim pins its pods to the claim's queue (KAI); else the tenant's own queue
    queue:                r.gpuClaim && r.claimQueue ? r.claimQueue : tenantQueueName(r.factory.name, r.tenant.alias),
    preemptible:          r.preemptible,
    node:                 r.node,
    gpuMemoryUtilization: r.gpuMemoryUtilization,
    gpu:                  r.gpuClaim ? { kind: 'claim', claimName: r.gpuClaim } : { kind: 'device' },
    tenant:               {
      factory: r.factory.name, teamId: r.tenant.id, alias: r.tenant.alias, weight: clampWeight(r.weight),
    },
  };
}

/** The tenant cannot have its own queue: its instance shares a DRA claim that KAI ties to another queue. */
export const sharesClaimQueue = (r: Pick<DedicatedRequest, 'gpuClaim' | 'claimQueue'>) => !!(r.gpuClaim && r.claimQueue);

export type CapacityStep = { id: 'queue' | 'model' | 'offering' | 'access'; label: string; state: 'pending' | 'running' | 'done' | 'error'; detail?: string };

export function capacitySteps(remove = false): CapacityStep[] {
  return remove ? [
    { id: 'offering', label: 'Remove the dedicated offering', state: 'pending' },
    { id: 'model', label: 'Delete the model instance', state: 'pending' },
    { id: 'queue', label: 'Delete the KAI queue', state: 'pending' },
  ] : [
    { id: 'queue', label: 'KAI queue with the tenant weight', state: 'pending' },
    { id: 'model', label: 'Model instance (NVIDIA Dynamo) in that queue', state: 'pending' },
    { id: 'offering', label: 'Offering only this tenant can call', state: 'pending' },
    { id: 'access', label: 'Tenant allowlist', state: 'pending' },
  ];
}

/** What a tenant has today: its queue, its instance and its offering (any may be missing). */
export async function loadDedicated(store: Dispatchable, f: Factory, alias: string, cluster = f.cluster): Promise<DedicatedCapacity> {
  const [queues, models, offerings] = await Promise.all([
    listQueues(store, cluster).catch(() => null),
    listDynamoModels(store, cluster).catch(() => []),
    listOfferings(store, f).catch(() => []),
  ]);
  const model = models.find(m => m.spec.tenant?.factory === f.name && m.spec.tenant?.alias === alias) || null;
  const qName = tenantQueueName(f.name, alias);
  const queue = (queues || []).find(q => q.name === qName) || null;

  return {
    queue,
    model,
    offering: model ? (offerings.find(o => o.id === model.spec.servedModel)?.id || '') : '',
    weight:   queue?.weight || model?.spec.tenant?.weight || 0,
  };
}

/**
 * Creates or updates a tenant's dedicated capacity on the factory's cluster: queue (weight) → Dynamo instance
 * (node, preemptible, GPU share) → offering with model_info.tf_tenant → added to the tenant's allowlist when it has
 * one (an empty allowlist means all offerings already).
 */
export async function applyDedicated(store: Dispatchable, r: DedicatedRequest, onStep: (s: CapacityStep[]) => void = () => {}): Promise<DynamoSpec> {
  const steps = capacitySteps();
  const run = async(id: CapacityStep['id'], fn: () => Promise<string | void>) => {
    const s = steps.find(x => x.id === id)!;

    s.state = 'running';
    onStep([...steps]);
    try {
      const detail = await fn();

      s.state = 'done';
      if (detail) s.detail = detail;
    } catch (e: any) {
      s.state = 'error';
      s.detail = e?.message || String(e);
      onStep([...steps]);
      throw e;
    }
    onStep([...steps]);
  };
  const cluster = r.factory.cluster;
  const spec = dedicatedSpec(r);

  await run('queue', async() => {
    if (sharesClaimQueue(r)) {
      // an earlier tenant queue would sit unused: drop it
      await deleteQueue(store, cluster, tenantQueueName(r.factory.name, r.tenant.alias)).catch(() => null);

      return `shared claim ${ r.gpuClaim }: KAI keeps its pods in ${ r.claimQueue }; weight ${ clampWeight(r.weight) } kept for a dedicated GPU`;
    }
    await applyQueue(store, cluster, { name: spec.queue, weight: r.weight, tenant: { factory: r.factory.name, alias: r.tenant.alias } });

    return `${ spec.queue }, weight ${ clampWeight(r.weight) }`;
  });
  await run('model', () => applyDynamoModel(store, cluster, spec, r.accelerator).then(() => spec.servedModel));
  await run('offering', async() => {
    const existing = await listOfferings(store, r.factory);

    if (existing.some(o => o.id === spec.servedModel)) return 'exists';
    await publishOffering(store, r.factory, {
      id:          spec.servedModel,
      displayName: spec.displayName,
      engine:      'dynamo',
      apiBase:     frontendBase(spec),
      servedModel: spec.servedModel,
      inputPerM:   r.inputPerM,
      outputPerM:  r.outputPerM,
      catalogRef:  catalogName(spec),
      tenant:      { id: r.tenant.id, alias: r.tenant.alias },
    });
  });
  await run('access', async() => {
    const info = await litellm(store, r.factory, '/team/info', { query: { team_id: r.tenant.id } });
    const models: string[] = arr(info?.team_info?.models).map(String);

    if (!models.length) return 'all offerings';
    if (models.includes(spec.servedModel)) return 'already allowed';
    await litellm(store, r.factory, '/team/update', { method: 'POST', body: { team_id: r.tenant.id, models: [...models, spec.servedModel] } });
  });

  return spec;
}

/** Removes a tenant's dedicated capacity: offering (and allowlist entry), instance (weight cache kept), queue. */
export async function removeDedicated(store: Dispatchable, f: Factory, tenant: { id: string; alias: string }, onStep: (s: CapacityStep[]) => void = () => {}): Promise<void> {
  const steps = capacitySteps(true);
  const mark = (id: CapacityStep['id'], state: CapacityStep['state'], detail?: string) => {
    const s = steps.find(x => x.id === id)!;

    s.state = state;
    if (detail) s.detail = detail;
    onStep([...steps]);
  };
  const cur = await loadDedicated(store, f, tenant.alias);
  const step = async(id: CapacityStep['id'], fn: () => Promise<unknown>) => {
    mark(id, 'running');
    try {
      await fn();
      mark(id, 'done');
    } catch (e: any) {
      mark(id, 'error', e?.message || String(e));
      throw e;
    }
  };

  await step('offering', async() => {
    if (!cur.model) return;
    const served = cur.model.spec.servedModel;
    const o = (await listOfferings(store, f)).find(x => x.id === served);

    if (o) await unpublishOffering(store, f, o);
    const info = await litellm(store, f, '/team/info', { query: { team_id: tenant.id } }).catch(() => null);
    const models: string[] = arr(info?.team_info?.models).map(String);

    if (models.includes(served)) {
      const rest = models.filter(m => m !== served);

      // an emptied allowlist would mean "all offerings": keep the tenant on nothing rather than everything
      await litellm(store, f, '/team/update', { method: 'POST', body: { team_id: tenant.id, models: rest.length ? rest : ['no-default-models'] } });
    }
  });
  await step('model', async() => {
    if (cur.model) await deleteDynamoModel(store, f.cluster, cur.model.spec);
  });
  await step('queue', async() => {
    if (cur.queue) await deleteQueue(store, f.cluster, cur.queue.name);
  });
}

/** GPU nodes of a cluster (for node pinning). [] when unreadable. */
export async function listGpuNodes(store: Dispatchable, cluster: string): Promise<GpuNode[]> {
  const base = k8sBase(cluster);
  const get = (url: string) => store.dispatch('rancher/request', { url, timeout: REQUEST_TIMEOUT }).catch(() => null);
  const [nodes, slices] = await Promise.all([get(`${ base }/api/v1/nodes`), get(`${ base }/apis/resource.k8s.io/v1/resourceslices`)]);

  return gpuNodesFrom(arr(nodes?.items), arr(slices?.items));
}
