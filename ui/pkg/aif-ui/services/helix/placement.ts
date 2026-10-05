// Where things really run, across the central cluster and the runtime clusters:
// - a model runs where its provider's endpoint is (an in-cluster Service is the
//   Helix cluster; an IP belongs to the cluster whose node has it);
// - an agent deployment runs on the runtime its executor (or endpoint domain)
//   points at;
// - the model an agent really uses is the one its LLM spans report: a sandboxed
//   agent uses its gateway's inference.local route, whatever its config says.
import type { AIWorkload } from '../../types/aiworkload-types';
import { listAll, listModels, listProviders, listVirtualModels, type HelixModel, type HelixProvider, type HelixVirtualModel } from './models';
import { listSpans, type Span } from './intake';
import { routerSummary } from './routing';
import { GATEWAY_COMPONENT, type Runtime } from './runtimes';
import type { HelixInstance } from './helix-client';

export interface ClusterRef { id: string; name: string }

export interface ModelLocation {
  provider:  string;     // workspace/name
  hostUrl:   string;
  clusterId: string;     // '' when unknown (external endpoint)
  cluster:   string;     // display name, or the host when external
}

export interface ObservedModel {
  model:    string;
  lastSeen: string;
  calls:    number;
}

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
};

/** The cluster a provider endpoint lives on. */
export function providerCluster(hostUrl: string, helixClusterId: string, nodeAddresses: Record<string, string[]>): string {
  const host = hostOf(hostUrl);
  if (!host) return '';
  if (host.endsWith('.svc') || host.endsWith('.svc.cluster.local') || !host.includes('.')) return helixClusterId;

  return Object.keys(nodeAddresses).find(c => nodeAddresses[c].includes(host)) || '';
}

/** Model id (workspace/name) → where it is served. A router spans its models' locations. */
export function modelLocations(input: {
  models: HelixModel[]; providers: HelixProvider[]; virtuals: HelixVirtualModel[];
  helixClusterId: string; nodeAddresses: Record<string, string[]>; clusters: ClusterRef[];
}): Record<string, ModelLocation[]> {
  const name = (id: string) => input.clusters.find(c => c.id === id)?.name || id;
  const byProvider: Record<string, ModelLocation> = {};
  for (const p of input.providers as any[]) {
    const id = `${ p.workspace }/${ p.name }`;
    const clusterId = providerCluster(p.host_url || '', input.helixClusterId, input.nodeAddresses);
    byProvider[id] = { provider: id, hostUrl: p.host_url || '', clusterId, cluster: clusterId ? name(clusterId) : hostOf(p.host_url || '') || 'external' };
  }
  const out: Record<string, ModelLocation[]> = {};
  for (const m of input.models) {
    out[`${ m.workspace }/${ m.name }`] = (m.model_providers || []).map(p => byProvider[p]).filter(Boolean);
  }
  for (const v of input.virtuals) {
    const r = routerSummary(v);
    if (!r) continue;
    const seen = new Set<string>();
    out[`${ v.workspace }/${ v.name }`] = [...(out[r.strong] || []), ...(out[r.weak] || [])].filter(l => !seen.has(l.provider) && !!seen.add(l.provider));
  }

  return out;
}

/** Agent name → models its LLM spans report, most recent first. */
export function observedModels(spans: Pick<Span, 'model' | 'started_at'> & { agent_name?: string }[]): Record<string, ObservedModel[]> {
  const out: Record<string, Record<string, ObservedModel>> = {};
  for (const s of spans as any[]) {
    if (!s.agent_name || !s.model) continue;
    const a = (out[s.agent_name] = out[s.agent_name] || {});
    const o = (a[s.model] = a[s.model] || { model: s.model, lastSeen: '', calls: 0 });
    o.calls++;
    if ((s.started_at || '') > o.lastSeen) o.lastSeen = s.started_at || '';
  }

  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, Object.values(v).sort((a, b) => b.lastSeen.localeCompare(a.lastSeen))]));
}

export async function fetchObservedModels(inst: HelixInstance, ws: string): Promise<Record<string, ObservedModel[]>> {
  const spans = await listSpans(inst, ws, { pageSize: 500, sort: '-started_at', filter: { kind: 'LLM' } }).then(p => p.data || []).catch(() => []);

  return observedModels(spans as any);
}

export async function fetchModelLocations(inst: HelixInstance, ws: string, helixClusterId: string, clusters: ClusterRef[], nodeAddresses: Record<string, string[]>): Promise<Record<string, ModelLocation[]>> {
  const [models, providers, virtuals] = await Promise.all([
    listAll(p => listModels(inst, ws, p)).catch(() => []),
    listAll(p => listProviders(inst, ws, p)).catch(() => []),
    listAll(p => listVirtualModels(inst, ws, p)).catch(() => []),
  ]);

  return modelLocations({ models, providers, virtuals, helixClusterId, nodeAddresses, clusters });
}

/** The runtime an agent deployment runs on: by its executor, else its endpoint's domain. */
export function deploymentRuntime(d: { executor?: string | null; endpoints?: { url: string }[]; deployment_mode?: string }, runtimes: Runtime[], defaultExecutor?: string): Runtime | undefined {
  if (d.executor) return runtimes.find(r => r.executor === d.executor);
  const host = hostOf(d.endpoints?.[0]?.url || '');
  if (host) {
    const remote = runtimes.find(r => r.serviceDomain && host.endsWith(`.${ r.serviceDomain }`));
    if (remote) return remote;
    if (host.endsWith('.openshell.localhost')) return runtimes.find(r => r.central);
  }
  // A pending docker deployment without an endpoint yet runs on the default executor.
  if (d.deployment_mode === 'docker' && defaultExecutor) return runtimes.find(r => r.executor === defaultExecutor);

  return undefined;
}

export interface RuntimeRoute {
  provider: string;
  model:    string;
  baseUrl:  string;
  applied:  boolean; // true when the runtime-config component sets it; false = recorded, applied by hand
}

/** The inference route recorded on a runtime workload (openshell-runtime-config values). */
export function runtimeRoute(w: AIWorkload | undefined): RuntimeRoute | null {
  const c = (w?.spec.componentValues || []).find(x => x.componentName === 'openshell-runtime-config');
  const v = c?.values as any;
  if (!v?.provider?.name || !v?.inference?.model) return null;

  return { provider: v.provider.name, model: v.inference.model, baseUrl: v.provider.config?.OPENAI_BASE_URL || '', applied: c?.enabled !== false };
}

export function runtimeWorkload(r: Runtime, workloads: AIWorkload[]): AIWorkload | undefined {
  return workloads.find(w => w.metadata.name === r.workloadName && w.metadata.namespace === r.workloadNamespace &&
    (w.status?.componentStatuses || []).some(cs => cs.componentName === GATEWAY_COMPONENT));
}

/** Label for a list of locations: "local", "downstream-1, local", or "external". */
export function locationsLabel(locs: ModelLocation[] | undefined): string {
  if (!locs?.length) return '—';

  return [...new Set(locs.map(l => l.cluster))].join(', ');
}

export interface Placement {
  runtimes:        Runtime[];
  defaultExecutor: string;
  helixClusterId:  string;
  clusters:        ClusterRef[];
  nodeAddresses:   Record<string, string[]>;
  locations:       Record<string, ModelLocation[]>;
  observed:        Record<string, ObservedModel[]>;
}

/** Everything the pages need to say where agents and models run. Best effort: parts that fail come back empty. */
export async function loadPlacement(store: any, inst: HelixInstance, ws: string): Promise<Placement> {
  const [{ listAIWorkloads }, { getAllClusters }, rt] = await Promise.all([
    import('../../utils/operator-api'), import('../rancher-apps'), import('./runtimes'),
  ]);
  const [wl, clusters, cfg] = await Promise.all([
    listAIWorkloads().catch(() => ({ items: [] as AIWorkload[] })),
    getAllClusters(store).catch(() => []),
    rt.fetchHelixConfig(store, inst).catch(() => ''),
  ]);
  const parsed = rt.parseHelixConfig(cfg);
  const runtimes = rt.buildRuntimes({ workloads: wl.items || [], clusters, executors: parsed.executors, deployments: [], helixClusterId: inst.clusterId });
  const nodeAddresses = Object.fromEntries(await Promise.all(clusters.map(async c => [c.id, await rt.fetchNodeAddresses(store, c.id).catch(() => [])] as const)));
  const [locations, observed] = await Promise.all([
    fetchModelLocations(inst, ws, inst.clusterId, clusters, nodeAddresses).catch(() => ({})),
    fetchObservedModels(inst, ws).catch(() => ({})),
  ]);

  return { runtimes, defaultExecutor: parsed.agents.dockerExecutor || '', helixClusterId: inst.clusterId, clusters, nodeAddresses, locations, observed };
}

/** Where a provider's endpoint runs: a cluster name, or the external host. */
export function providerWhere(hostUrl: string, p: Pick<Placement, 'helixClusterId' | 'clusters' | 'nodeAddresses'>): string {
  const id = providerCluster(hostUrl, p.helixClusterId, p.nodeAddresses);
  if (id) return `${ p.clusters.find(c => c.id === id)?.name || id }${ id === p.helixClusterId ? ' (central)' : '' }`;

  return hostOf(hostUrl) || '—';
}
