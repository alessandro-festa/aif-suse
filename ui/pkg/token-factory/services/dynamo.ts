// NVIDIA Dynamo models for Token Factory engines (aif-tf PRD-04 TF-EN-010…015, plan 2026-12-17).
//
// A model is a DynamoGraphDeployment (nvidia.com/v1beta1) with a Frontend (OpenAI API, KV-aware router) and an
// aggregated vLLM worker, plus a cache PVC and its Platform Catalog ConfigMap. Needs tf-engine-dynamo (Dynamo
// operator + KAI Scheduler) on the cluster.
//
// Ownership:
//  - Models deployed from the UI are UI-owned (label token-factory.suse.com/managed-by=ui): the UI writes the DGD,
//    PVC and catalog entry through the Rancher proxy and edits them in Engine settings, like Router settings owns
//    tf-router-config. The Dynamo operator reconciles the DGD.
//  - Models from a Blueprint (tf-dynamo-graph, Fleet/Helm labels) are read-only here: Fleet would revert edits.
// The M3 TokenFactory resource takes this over later (spec.engines.dynamo).
import { k8sBase, REQUEST_TIMEOUT, TF_CATALOG_LABEL } from './token-factory';

interface Dispatchable { dispatch(action: string, payload?: any): Promise<any>; }

export const DGD_API = 'apis/nvidia.com/v1beta1';
export const MANAGED_BY_LABEL = 'token-factory.suse.com/managed-by';
export const DEFAULT_RUNTIME_IMAGE = 'nvcr.io/nvidia/ai-dynamo/vllm-runtime:1.7.1';
export const KAI_SCHEDULER = 'kai-scheduler';
export const KAI_QUEUE_LABEL = 'kai.scheduler/queue';
/** KAI priority classes (installed by the KAI chart): below 100 is preemptible. */
export const KAI_PRIORITY_INFERENCE = 'inference';
export const KAI_PRIORITY_PREEMPTIBLE = 'build-preemptible';
export const TENANT_LABEL = 'token-factory.suse.com/tenant';
export const FACTORY_LABEL = 'token-factory.suse.com/factory';
export const TEAM_ANNOTATION = 'token-factory.suse.com/team-id';
export const WEIGHT_ANNOTATION = 'token-factory.suse.com/weight';
const HOSTNAME_LABEL = 'kubernetes.io/hostname';
export const ROUTER_MODES = ['kv', 'round-robin', 'random'] as const;
export type RouterMode = typeof ROUTER_MODES[number];

/** Dynamo-native reasoning / tool-call parsers by model family (Dynamo docs, reasoning-parsing). */
export const PARSER_PRESETS: { match: RegExp; reasoning: string; tools: string }[] = [
  { match: /qwen3/i, reasoning: 'qwen3', tools: 'qwen3_coder' },
  { match: /gpt-oss/i, reasoning: 'gpt_oss', tools: 'harmony' },
  { match: /deepseek-(v4|r1)/i, reasoning: 'deepseek_v4', tools: 'deepseek_v4' },
];

export type GpuRequest = { kind: 'claim'; claimName: string } | { kind: 'device' };

export interface DynamoSpec {
  /** DGD name (DNS label); the Frontend Service is <name>-frontend. */
  name:                 string;
  namespace:            string;
  displayName:          string;
  /** Hugging Face model id, e.g. Qwen/Qwen3.5-2B. */
  model:                string;
  servedModel:          string;
  image:                string;
  routerMode:           RouterMode;
  workerReplicas:       number;
  gpuMemoryUtilization: number;
  maxModelLen:          number;
  maxNumSeqs:           number;
  /** KAI queue ('' = the default scheduler). */
  queue:                string;
  gpu:                  GpuRequest;
  reasoningParser:      string;
  toolCallParser:       string;
  languageModelOnly:    boolean;
  enforceEager:         boolean;
  workerCpu:            string;
  workerMemory:         string;
  cacheSize:            string;
  /** KAI: may be preempted for heavier work (priority class below 100), else non-preemptible `inference`. */
  preemptible:          boolean;
  /** Pin the worker to one node ('' = any node the scheduler picks). */
  node:                 string;
  /** Dedicated capacity: the tenant this instance serves (null = shared). */
  tenant:               TenantRef | null;
}

/** A tenant that owns a dedicated model instance (aif-tf PRD-02 TF-FL-017). */
export interface TenantRef {
  factory: string;
  teamId:  string;
  alias:   string;
  /** The tenant's weight (1–100), kept on the instance: on a shared DRA claim KAI uses the claim's queue instead. */
  weight?: number;
}

const DNS_RE = /^[a-z0-9]([-a-z0-9]{0,40}[a-z0-9])?$/;
const dns = (s: string) => s.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 42).replace(/-+$/, '');

/** Defaults for a new model: aggregated worker, KV router, small memory share (the GB10 is shared). */
export function defaultSpec(model = '', namespace = 'ns-models'): DynamoSpec {
  const base = model.split('/').pop() || '';
  const preset = PARSER_PRESETS.find(p => p.match.test(model));

  return {
    name:                 dns(base),
    namespace,
    displayName:          base ? `${ base } (NVIDIA Dynamo)` : '',
    model,
    servedModel:          base.toLowerCase(),
    image:                DEFAULT_RUNTIME_IMAGE,
    routerMode:           'kv',
    workerReplicas:       1,
    gpuMemoryUtilization: 0.06,
    maxModelLen:          4096,
    maxNumSeqs:           8,
    queue:                'tf-interactive',
    gpu:                  { kind: 'claim', claimName: 'gpu-shared' },
    reasoningParser:      preset?.reasoning || '',
    toolCallParser:       preset?.tools || '',
    languageModelOnly:    /qwen3\.5/i.test(model),
    enforceEager:         true,
    workerCpu:            '1',
    workerMemory:         '6Gi',
    cacheSize:            '20Gi',
    preemptible:          false,
    node:                 '',
    tenant:               null,
  };
}

/** Problems that block Apply; empty when valid. */
export function validateSpec(s: DynamoSpec): string[] {
  const e: string[] = [];

  if (!DNS_RE.test(s.name)) e.push('Name: lowercase letters, digits and "-", at most 42 characters.');
  if (!/^[\w.-]+\/[\w.-]+$/.test(s.model)) e.push('Model: a Hugging Face id like Qwen/Qwen3.5-2B.');
  if (!s.servedModel.trim()) e.push('Served model name is empty.');
  if (!s.image.trim()) e.push('Runtime image is empty.');
  if (!(s.workerReplicas >= 0 && s.workerReplicas <= 16 && Number.isInteger(s.workerReplicas))) e.push('Workers: 0 to 16.');
  if (!(s.gpuMemoryUtilization > 0 && s.gpuMemoryUtilization <= 0.95)) e.push('GPU memory share: above 0 and at most 0.95.');
  if (!(s.maxModelLen >= 256 && Number.isInteger(s.maxModelLen))) e.push('Context length: at least 256 tokens.');
  if (!(s.maxNumSeqs >= 1 && Number.isInteger(s.maxNumSeqs))) e.push('Concurrent sequences: at least 1.');
  if (!(ROUTER_MODES as readonly string[]).includes(s.routerMode)) e.push('Router mode: kv, round-robin or random.');
  if (s.gpu.kind === 'claim' && !DNS_RE.test(s.gpu.claimName)) e.push('GPU claim: the name of a ResourceClaim in the namespace.');
  if (s.node && !/^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/.test(s.node)) e.push('Node: the name of a node of the cluster.');
  if (s.preemptible && !s.queue) e.push('Preemptible needs a KAI queue (the default scheduler does not preempt by priority).');

  return e;
}

/** Approximate GPU memory the worker takes (vLLM reserves utilization × device memory). */
export function memoryEstimateGiB(s: Pick<DynamoSpec, 'gpuMemoryUtilization' | 'workerReplicas'>, deviceGiB: number): number {
  return Math.round(s.gpuMemoryUtilization * deviceGiB * Math.max(1, s.workerReplicas) * 10) / 10;
}

function workerArgs(s: DynamoSpec): string[] {
  const a = [
    '--model', s.model, '--served-model-name', s.servedModel,
    '--gpu-memory-utilization', String(s.gpuMemoryUtilization),
    '--max-model-len', String(s.maxModelLen), '--max-num-seqs', String(s.maxNumSeqs),
  ];

  if (s.languageModelOnly) a.push('--language-model-only');
  if (s.enforceEager) a.push('--enforce-eager');
  if (s.reasoningParser) a.push('--dyn-reasoning-parser', s.reasoningParser);
  if (s.toolCallParser) a.push('--dyn-tool-call-parser', s.toolCallParser);
  if (s.routerMode === 'kv') a.push('--kv-events-config', '{"publisher":"zmq","topic":"kv-events","endpoint":"tcp://*:20080","enable_kv_cache_events":true}');

  return a;
}

export const cacheClaimName = (s: Pick<DynamoSpec, 'name'>) => `tf-dynamo-${ s.name }-cache`;
export const catalogName = (s: Pick<DynamoSpec, 'name'>) => `tf-catalog-${ s.name }-dynamo`;
export const frontendBase = (s: Pick<DynamoSpec, 'name' | 'namespace'>) => `http://${ s.name }-frontend.${ s.namespace }.svc.cluster.local:8000/v1`;

const uiLabels = { [MANAGED_BY_LABEL]: 'ui', 'token-factory.suse.com/engine': 'dynamo' };
const tenantLabels = (s: Pick<DynamoSpec, 'tenant'>) => (s.tenant ? { [TENANT_LABEL]: s.tenant.alias, [FACTORY_LABEL]: s.tenant.factory } : {});

/** The DynamoGraphDeployment for a spec (pure). KAI: schedulerName and queue set in the pod template (Dynamo injects them only on its Grove path). */
export function renderDgd(s: DynamoSpec): Record<string, any> {
  const podMeta = { labels: { 'token-factory.suse.com/role': 'engine', ...tenantLabels(s), ...(s.queue ? { [KAI_QUEUE_LABEL]: s.queue } : {}) } };

  return {
    apiVersion: 'nvidia.com/v1beta1',
    kind:       'DynamoGraphDeployment',
    metadata:   {
      name:        s.name,
      namespace:   s.namespace,
      labels:      { ...uiLabels, ...tenantLabels(s) },
      annotations: {
        'token-factory.suse.com/display-name': s.displayName,
        ...(s.queue ? { 'nvidia.com/kai-scheduler-queue': s.queue } : {}),
        ...(s.tenant ? { [TEAM_ANNOTATION]: s.tenant.teamId } : {}),
        ...(s.tenant?.weight ? { [WEIGHT_ANNOTATION]: String(s.tenant.weight) } : {}),
      },
    },
    spec: {
      components: [
        {
          name:        'Frontend',
          type:        'frontend',
          replicas:    1,
          podTemplate: {
            metadata: { labels: { 'token-factory.suse.com/role': 'engine' } },
            spec:     {
              containers: [{
                name: 'main', image: s.image, env: [{ name: 'DYN_ROUTER_MODE', value: s.routerMode }], resources: { requests: { cpu: '250m', memory: '1Gi' } },
              }],
            },
          },
        },
        {
          name:        'worker',
          type:        'worker',
          replicas:    s.workerReplicas,
          podTemplate: {
            metadata: podMeta,
            spec:     {
              ...(s.queue ? { schedulerName: KAI_SCHEDULER, priorityClassName: s.preemptible ? KAI_PRIORITY_PREEMPTIBLE : KAI_PRIORITY_INFERENCE } : {}),
              ...(s.node ? { nodeSelector: { [HOSTNAME_LABEL]: s.node } } : {}),
              ...(s.gpu.kind === 'claim' ? { resourceClaims: [{ name: 'gpu', resourceClaimName: s.gpu.claimName }] } : {}),
              containers: [{
                name:       'main',
                image:      s.image,
                workingDir: '/workspace/examples/backends/vllm',
                command:    ['python3', '-m', 'dynamo.vllm'],
                args:       workerArgs(s),
                env:        [{ name: 'HF_HOME', value: '/cache/hf' }],
                resources:  {
                  ...(s.gpu.kind === 'claim' ? { claims: [{ name: 'gpu' }] } : { limits: { 'nvidia.com/gpu': '1' } }),
                  requests: { cpu: s.workerCpu, memory: s.workerMemory, 'ephemeral-storage': '2Gi' },
                },
                volumeMounts: [{ name: 'cache', mountPath: '/cache' }, { name: 'dshm', mountPath: '/dev/shm' }],
              }],
              volumes: [
                { name: 'cache', persistentVolumeClaim: { claimName: cacheClaimName(s) } },
                { name: 'dshm', emptyDir: { medium: 'Memory', sizeLimit: '2Gi' } },
              ],
            },
          },
        },
      ],
    },
  };
}

export function renderCachePvc(s: DynamoSpec): Record<string, any> {
  return {
    apiVersion: 'v1',
    kind:       'PersistentVolumeClaim',
    metadata:   { name: cacheClaimName(s), namespace: s.namespace, labels: { ...uiLabels } },
    spec:       { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: s.cacheSize } } },
  };
}

export function renderCatalog(s: DynamoSpec, accelerator = 'nvidia-gpu'): Record<string, any> {
  return {
    apiVersion: 'v1',
    kind:       'ConfigMap',
    metadata:   {
      name: catalogName(s), namespace: s.namespace, labels: {
        ...uiLabels, ...tenantLabels(s), [TF_CATALOG_LABEL]: 'platform', 'token-factory.suse.com/vendor': 'nvidia', 'token-factory.suse.com/registered-by': 'ui',
      },
    },
    data: {
      name: s.servedModel, displayName: s.displayName || s.servedModel, engine: 'dynamo', vendor: 'nvidia', accelerator, modality: 'chat',
      servedModel: s.servedModel, apiBase: frontendBase(s), maxModelLen: String(s.maxModelLen), model: s.model,
      ...(s.tenant ? { dedicatedTo: `${ s.tenant.factory }/${ s.tenant.alias }` } : {}),
    },
  };
}

// ---------- reading ----------

const flag = (args: string[], name: string): string | undefined => {
  const i = args.indexOf(name);

  return i >= 0 ? args[i + 1] : undefined;
};

/** Spec from an existing DGD (UI- or Blueprint-owned). Unknown shapes give the defaults for what is missing. */
export function parseDgd(dgd: any): DynamoSpec {
  const comps: any[] = dgd?.spec?.components || [];
  const fe = comps.find(c => c?.type === 'frontend') || {};
  const wk = comps.find(c => c?.type === 'worker') || {};
  const ps = wk.podTemplate?.spec || {};
  const c = ps.containers?.[0] || {};
  const args: string[] = (c.args || []).map(String);
  const model = flag(args, '--model') || '';
  const d = defaultSpec(model, dgd?.metadata?.namespace || 'ns-models');
  const claim = (ps.resourceClaims || [])[0];
  const feEnv = fe.podTemplate?.spec?.containers?.[0]?.env || [];
  const mode = feEnv.find((e: any) => e?.name === 'DYN_ROUTER_MODE')?.value;

  return {
    ...d,
    name:                 dgd?.metadata?.name || d.name,
    displayName:          dgd?.metadata?.annotations?.['token-factory.suse.com/display-name'] || d.displayName,
    servedModel:          flag(args, '--served-model-name') || d.servedModel,
    image:                c.image || d.image,
    routerMode:           (ROUTER_MODES as readonly string[]).includes(mode) ? mode : 'round-robin',
    workerReplicas:       Number.isFinite(Number(wk.replicas)) ? Number(wk.replicas) : 1,
    gpuMemoryUtilization: Number(flag(args, '--gpu-memory-utilization')) || 0.9,
    maxModelLen:          Number(flag(args, '--max-model-len')) || d.maxModelLen,
    maxNumSeqs:           Number(flag(args, '--max-num-seqs')) || d.maxNumSeqs,
    queue:                wk.podTemplate?.metadata?.labels?.[KAI_QUEUE_LABEL] || dgd?.metadata?.annotations?.['nvidia.com/kai-scheduler-queue'] || '',
    gpu:                  claim?.resourceClaimName ? { kind: 'claim', claimName: claim.resourceClaimName } : { kind: 'device' },
    reasoningParser:      flag(args, '--dyn-reasoning-parser') || '',
    toolCallParser:       flag(args, '--dyn-tool-call-parser') || '',
    languageModelOnly:    args.includes('--language-model-only'),
    enforceEager:         args.includes('--enforce-eager'),
    workerCpu:            String(c.resources?.requests?.cpu || d.workerCpu),
    workerMemory:         String(c.resources?.requests?.memory || d.workerMemory),
    cacheSize:            d.cacheSize,
    preemptible:          ps.priorityClassName === KAI_PRIORITY_PREEMPTIBLE || ps.priorityClassName === 'train',
    node:                 String(ps.nodeSelector?.[HOSTNAME_LABEL] || ''),
    tenant:               tenantOf(dgd),
  };
}

function tenantOf(dgd: any): TenantRef | null {
  const l = dgd?.metadata?.labels || {};

  const a = dgd?.metadata?.annotations || {};
  const weight = Number(a[WEIGHT_ANNOTATION]);

  return l[TENANT_LABEL] && l[FACTORY_LABEL] ? {
    factory: l[FACTORY_LABEL], alias: l[TENANT_LABEL], teamId: String(a[TEAM_ANNOTATION] || ''), ...(weight > 0 ? { weight } : {}),
  } : null;
}

/** UI-owned (editable) or created by a Blueprint through Fleet/Helm (read-only here). */
export function isUiOwned(obj: any): boolean {
  return obj?.metadata?.labels?.[MANAGED_BY_LABEL] === 'ui';
}

export interface ComponentStatus { name: string; type: string; replicas: number; ready: number }

export interface DynamoModel {
  cluster:    string;
  spec:       DynamoSpec;
  uiOwned:    boolean;
  ready:      boolean;
  /** Ready condition message when not ready. */
  message:    string;
  components: ComponentStatus[];
  dgd:        any;
}

export function statusOf(dgd: any): Pick<DynamoModel, 'ready' | 'message' | 'components'> {
  const conds: any[] = dgd?.status?.conditions || [];
  const r = conds.find(c => c?.type === 'Ready');
  const comps = Object.entries<any>(dgd?.status?.components || {}).map(([name, c]) => ({
    name, type: name.toLowerCase().includes('frontend') ? 'frontend' : 'worker', replicas: Number(c?.replicas) || 0, ready: Number(c?.readyReplicas) || 0,
  }));

  return { ready: r?.status === 'True', message: r?.status === 'True' ? '' : String(r?.message || r?.reason || 'Not ready'), components: comps };
}

const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const is404 = (e: any) => (e?._status || e?.status) === 404;

/** DGDs of a cluster (all namespaces); [] when Dynamo is not installed there. */
export async function listDynamoModels(store: Dispatchable, cluster: string): Promise<DynamoModel[]> {
  let res: any;

  try {
    res = await store.dispatch('rancher/request', { url: `${ k8sBase(cluster) }/${ DGD_API }/dynamographdeployments`, timeout: REQUEST_TIMEOUT });
  } catch (e: any) {
    if (is404(e)) return [];
    throw e;
  }

  return arr(res?.items).map(d => ({
    cluster, spec: parseDgd(d), uiOwned: isUiOwned(d), dgd: d, ...statusOf(d),
  }));
}

export interface DynamoPlatform {
  installed:   boolean;
  queues:      string[];
  claims:      string[];
  /** Shared DRA claims and their KAI queue label: KAI places every pod of a shared claim in that queue. */
  claimQueues: Record<string, string>;
}

/** Is the Dynamo operator there (DGD API served), which KAI queues exist, which ResourceClaims the namespace has. */
export async function detectPlatform(store: Dispatchable, cluster: string, namespace = 'ns-models'): Promise<DynamoPlatform> {
  const base = k8sBase(cluster);
  const get = (url: string) => store.dispatch('rancher/request', { url, timeout: REQUEST_TIMEOUT }).catch(() => null);
  const [dgd, queues, claims] = await Promise.all([
    get(`${ base }/${ DGD_API }/dynamographdeployments?limit=1`),
    get(`${ base }/apis/scheduling.run.ai/v2/queues`),
    get(`${ base }/apis/resource.k8s.io/v1/namespaces/${ encodeURIComponent(namespace) }/resourceclaims`),
  ]);

  return {
    installed: !!dgd,
    // leaf queues only: KAI places pods in leaf queues
    queues:    arr(queues?.items).filter((q: any) => !arr(q?.status?.childQueues).length && !arr(q?.spec?.children).length)
      .map((q: any) => String(q?.metadata?.name)).filter(n => n && !n.endsWith('-parent-queue')).sort(),
    claims:      arr(claims?.items).map((c: any) => String(c?.metadata?.name)).sort(),
    claimQueues: Object.fromEntries(arr(claims?.items).filter((c: any) => c?.metadata?.labels?.[KAI_QUEUE_LABEL])
      .map((c: any) => [String(c.metadata.name), String(c.metadata.labels[KAI_QUEUE_LABEL])])),
  };
}

// ---------- writing ----------

const JSON_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json' };

async function upsert(store: Dispatchable, collectionUrl: string, name: string, body: Record<string, any>, createOnly = false): Promise<void> {
  let cur: any = null;

  try {
    cur = await store.dispatch('rancher/request', { url: `${ collectionUrl }/${ name }`, timeout: REQUEST_TIMEOUT });
  } catch (e: any) {
    if (!is404(e)) throw e;
  }
  if (cur && createOnly) return;
  if (cur) {
    if (cur.metadata?.labels?.[MANAGED_BY_LABEL] !== 'ui') throw new Error(`${ name } is not managed by the Token Factory UI (created by a Blueprint); change it there`);
    const merged = { ...body, metadata: { ...cur.metadata, labels: { ...(cur.metadata?.labels || {}), ...body.metadata.labels }, annotations: { ...(cur.metadata?.annotations || {}), ...(body.metadata.annotations || {}) } } };

    await store.dispatch('rancher/request', {
      url: `${ collectionUrl }/${ name }`, method: 'PUT', headers: JSON_HEADERS, data: merged, timeout: REQUEST_TIMEOUT,
    });
  } else {
    await store.dispatch('rancher/request', {
      url: collectionUrl, method: 'POST', headers: JSON_HEADERS, data: body, timeout: REQUEST_TIMEOUT,
    });
  }
}

const nsBase = (cluster: string, ns: string) => `${ k8sBase(cluster) }/api/v1/namespaces/${ encodeURIComponent(ns) }`;
const dgdBase = (cluster: string, ns: string) => `${ k8sBase(cluster) }/${ DGD_API }/namespaces/${ encodeURIComponent(ns) }/dynamographdeployments`;

/** Creates or updates a UI-owned model: cache PVC (create only), DGD, catalog entry. Refuses Blueprint-owned ones. */
export async function applyDynamoModel(store: Dispatchable, cluster: string, s: DynamoSpec, accelerator?: string): Promise<void> {
  const errs = validateSpec(s);

  if (errs.length) throw new Error(errs.join(' '));
  const cur = await store.dispatch('rancher/request', { url: `${ dgdBase(cluster, s.namespace) }/${ s.name }`, timeout: REQUEST_TIMEOUT }).catch((e: any) => {
    if (is404(e)) return null;
    throw e;
  });

  if (cur && !isUiOwned(cur)) throw new Error(`${ s.name } was created by a Blueprint; change it in the Blueprint values`);
  await upsert(store, `${ nsBase(cluster, s.namespace) }/persistentvolumeclaims`, cacheClaimName(s), renderCachePvc(s), true);
  await upsert(store, dgdBase(cluster, s.namespace), s.name, renderDgd(s));
  await upsert(store, `${ nsBase(cluster, s.namespace) }/configmaps`, catalogName(s), renderCatalog(s, accelerator));
}

/** Deletes a UI-owned model: DGD and catalog entry; keeps the cache PVC unless asked (weights download again otherwise). */
export async function deleteDynamoModel(store: Dispatchable, cluster: string, s: Pick<DynamoSpec, 'name' | 'namespace'>, deleteCache = false): Promise<void> {
  const del = (url: string) => store.dispatch('rancher/request', { url, method: 'DELETE', timeout: REQUEST_TIMEOUT }).catch((e: any) => {
    if (!is404(e)) throw e;
  });
  const cur = await store.dispatch('rancher/request', { url: `${ dgdBase(cluster, s.namespace) }/${ s.name }`, timeout: REQUEST_TIMEOUT }).catch(() => null);

  if (cur && !isUiOwned(cur)) throw new Error(`${ s.name } was created by a Blueprint; remove its AIWorkload instead`);
  await del(`${ dgdBase(cluster, s.namespace) }/${ s.name }`);
  await del(`${ nsBase(cluster, s.namespace) }/configmaps/${ catalogName(s) }`);
  if (deleteCache) await del(`${ nsBase(cluster, s.namespace) }/persistentvolumeclaims/${ cacheClaimName(s) }`);
}

// ---------- metrics ----------

export interface DynamoMetrics {
  requests:   number;
  errors:     number;
  inflight:   number;
  queued:     number;
  /** Average time to first token, seconds (since the frontend started). */
  ttftAvg:    number | null;
  /** Average inter-token latency, seconds. */
  itlAvg:     number | null;
  /** Average KV cache hit rate of the KV router, 0–1 (null without kv routing or traffic). */
  kvHitRate:  number | null;
  workers:    number | null;
  modelReady: boolean | null;
}

/** Parses the Prometheus text of a Dynamo frontend (/metrics) into the panel's KPIs (pure). */
export function parseMetrics(text: string, servedModel?: string): DynamoMetrics {
  const sums: Record<string, number> = {};
  const seen = new Set<string>();

  for (const line of (text || '').split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([a-zA-Z_:][\w:]*)(\{[^}]*\})?\s+([-+eE\d.]+|NaN|\+Inf)/);

    if (!m) continue;
    const [, name, labels = '', raw] = m;
    const v = Number(raw);

    if (!Number.isFinite(v)) continue;
    const model = labels.match(/model="([^"]*)"/)?.[1];

    if (servedModel && model && model !== servedModel) continue;
    let key = name;

    if (name === 'dynamo_frontend_requests_total') key = /status="success"/.test(labels) ? 'req_ok' : 'req_err';
    sums[key] = (sums[key] || 0) + v;
    seen.add(key);
  }
  const avg = (s: string, c: string) => (seen.has(s) && sums[c] > 0 ? sums[s] / sums[c] : null);

  return {
    requests:   (sums.req_ok || 0) + (sums.req_err || 0),
    errors:     sums.req_err || 0,
    inflight:   sums.dynamo_frontend_inflight_requests || 0,
    queued:     sums.dynamo_frontend_queued_requests || 0,
    ttftAvg:    avg('dynamo_frontend_time_to_first_token_seconds_sum', 'dynamo_frontend_time_to_first_token_seconds_count'),
    itlAvg:     avg('dynamo_frontend_inter_token_latency_seconds_sum', 'dynamo_frontend_inter_token_latency_seconds_count'),
    kvHitRate:  avg('dynamo_component_router_kv_hit_rate_sum', 'dynamo_component_router_kv_hit_rate_count'),
    workers:    seen.has('dynamo_component_router_worker_registered') ? sums.dynamo_component_router_worker_registered : null,
    modelReady: seen.has('dynamo_frontend_model_ready') ? sums.dynamo_frontend_model_ready > 0 : null,
  };
}

/** Reads the frontend's /metrics through the Rancher service proxy. */
export async function loadMetrics(store: Dispatchable, cluster: string, s: Pick<DynamoSpec, 'name' | 'namespace' | 'servedModel'>): Promise<DynamoMetrics> {
  const res = await store.dispatch('rancher/request', {
    url:          `${ nsBase(cluster, s.namespace) }/services/http:${ s.name }-frontend:8000/proxy/metrics`,
    timeout:      REQUEST_TIMEOUT,
    headers:      { Accept: 'text/plain' },
    responseType: 'text',
  });

  return parseMetrics(typeof res === 'string' ? res : String(res?.data ?? ''), s.servedModel);
}

/** Worker pods of a model: restarts and which scheduler placed them. */
export async function loadWorkerPods(store: Dispatchable, cluster: string, s: Pick<DynamoSpec, 'name' | 'namespace'>): Promise<{ name: string; phase: string; ready: boolean; restarts: number; scheduler: string; reason: string }[]> {
  const sel = encodeURIComponent(`nvidia.com/dynamo-graph-deployment-name=${ s.name }`);
  const res = await store.dispatch('rancher/request', { url: `${ nsBase(cluster, s.namespace) }/pods?labelSelector=${ sel }`, timeout: REQUEST_TIMEOUT }).catch(() => null);

  return arr(res?.items).map((p: any) => {
    const cs = arr(p?.status?.containerStatuses)[0] || {};
    const sched = arr(p?.status?.conditions).find((c: any) => c?.type === 'PodScheduled');

    return {
      name:      String(p?.metadata?.name),
      phase:     String(p?.status?.phase || ''),
      ready:     !!cs.ready,
      restarts:  Number(cs.restartCount) || 0,
      scheduler: String(p?.spec?.schedulerName || 'default-scheduler'),
      reason:    sched?.status === 'False' ? String(sched?.message || sched?.reason || '') : String(cs.state?.waiting?.reason || cs.lastState?.terminated?.reason || ''),
    };
  });
}

const qtyGiB = (q: string): number => {
  const m = String(q || '').match(/^(\d+(?:\.\d+)?)(Ki|Mi|Gi|Ti)?$/);

  if (!m) return 0;
  const f: Record<string, number> = {
    Ki: 1 / (1024 * 1024), Mi: 1 / 1024, Gi: 1, Ti: 1024
  };

  return Number(m[1]) * (m[2] ? f[m[2]] : 1 / (1024 ** 3));
};

/** GPU memory the share applies to: GPU feature discovery's nvidia.com/gpu.memory (MiB), else the node memory
 *  (unified memory on GB10 / DGX Spark, where DRA nodes carry no GPU labels). 0 when unknown. */
export function deviceMemoryFromNodes(nodes: any[]): { gib: number; unified: boolean } {
  let gpu = 0; let node = 0;

  for (const n of nodes) {
    const l = n?.metadata?.labels || {};

    gpu = Math.max(gpu, (Number(l['nvidia.com/gpu.memory']) || 0) / 1024);
    node = Math.max(node, qtyGiB(n?.status?.capacity?.memory));
  }

  return gpu ? { gib: Math.round(gpu), unified: false } : { gib: Math.round(node), unified: node > 0 };
}

export async function loadDeviceMemory(store: Dispatchable, cluster: string): Promise<{ gib: number; unified: boolean }> {
  const res = await store.dispatch('rancher/request', { url: `${ k8sBase(cluster) }/api/v1/nodes`, timeout: REQUEST_TIMEOUT }).catch(() => null);

  return deviceMemoryFromNodes(arr(res?.items));
}

/** The DGD behind a Dynamo catalog entry: engine dynamo, apiBase http://<name>-frontend.<namespace>.svc… (or apiBaseInCluster). */
export function dgdRefFromEntry(e: { cluster: string; namespace: string; data: Record<string, string> } | null | undefined): { cluster: string; namespace: string; name: string } | null {
  if (!e || e.data?.engine !== 'dynamo') return null;
  for (const u of [e.data.apiBaseInCluster, e.data.apiBase]) {
    const m = String(u || '').match(/^https?:\/\/([a-z0-9-]+)-frontend\.([a-z0-9-]+)\.svc/);

    if (m) return { cluster: e.cluster, namespace: m[2], name: m[1] };
  }

  return null;
}
