// Agentic runtimes: clusters with an OpenShell gateway that the central NeMo
// Helix can place agents on. A runtime is any Blueprint workload component that
// installs the OpenShell gateway chart; central Helix reaches a remote one
// through an `openshell` executor whose `service_domain` matches the runtime's
// wildcard SAN (Helix patch 0004). Design:
// docs/superpowers/specs/2026-10-05-nemo-helix-multicluster-design.md.
import yaml from 'js-yaml';
import type { AIWorkload } from '../../types/aiworkload-types';
import type { ClusterInfo } from '../../types/rancher-types';
import { TIMEOUT_VALUES } from '../../utils/constants';
import type { HelixInstance } from './helix-client';

interface Dispatchable { dispatch(action: string, payload?: any): Promise<any>; }

/** Chart name of the OpenShell gateway (its Chart.yaml is literally `helm-chart`). */
export const GATEWAY_COMPONENT = 'helm-chart';
export const RUNTIME_BLUEPRINT = 'agentic-runtime';
export const ENGINE_COMPONENTS = ['ollama', 'vllm'];

export interface OpenShellExecutor {
  name:             string;
  gatewayEndpoint:  string;
  serviceEndpoint?: string;
  serviceDomain?:   string;
}

export interface HelixAgentDefaults {
  dockerExecutor?:     string;
  gatewayUrlOverride?: string;
}

export interface HelixDeploymentRef {
  name:       string;
  executor?:  string | null;
  endpoints?: { url: string }[];
}

export interface Runtime {
  clusterId:          string;
  clusterName:        string;
  central:            boolean;
  workloadName?:      string;
  workloadNamespace?: string;
  blueprintName?:     string;
  gatewayPhase?:      string;
  gatewayMessage?:    string;
  engines:            string[];
  serviceDomain?:     string;
  addresses:          string[];
  executor?:          string;
  gatewayEndpoint?:   string;
  agents:             number;
  /** The gateway accepts unauthenticated users (the recorded lab exception). */
  labAuthException:   boolean;
}

const gatewayValues = (w: AIWorkload): Record<string, any> => (w.spec.componentValues || []).find(c => c.componentName === GATEWAY_COMPONENT)?.values as any || {};

/** The runtime's service routing domain: its first wildcard server SAN without `*.`. */
export function runtimeDomain(w: AIWorkload): string | undefined {
  const names: unknown = gatewayValues(w).pkiInitJob?.serverDnsNames;
  const wildcard = Array.isArray(names) ? names.find(n => typeof n === 'string' && n.startsWith('*.')) : undefined;
  return wildcard ? wildcard.slice(2) : undefined;
}

export function runtimeAddresses(w: AIWorkload): string[] {
  const ips: unknown = gatewayValues(w).pkiInitJob?.serverIpAddresses;
  return Array.isArray(ips) ? ips.filter((x): x is string => typeof x === 'string') : [];
}

export function labAuthException(w: AIWorkload): boolean {
  return gatewayValues(w).server?.auth?.allowUnauthenticatedUsers === true;
}

/** OpenShell executors and agent defaults from Helix's rendered platform config. */
export function parseHelixConfig(configYaml: string): { executors: OpenShellExecutor[]; agents: HelixAgentDefaults } {
  const cfg: any = yaml.load(configYaml) || {};
  const executors: OpenShellExecutor[] = (cfg.deployments?.executors || [])
    .filter((e: any) => e?.backend === 'openshell')
    .map((e: any) => ({
      name:            e.name,
      gatewayEndpoint: e.config?.gateway_endpoint || '',
      serviceEndpoint: e.config?.service_endpoint || undefined,
      serviceDomain:   e.config?.service_domain || undefined,
    }));
  const d = cfg.agents?.deployments || {};

  return { executors, agents: { dockerExecutor: d.docker_executor || undefined, gatewayUrlOverride: d.gateway_url_override || undefined } };
}

export async function fetchHelixConfig(store: Dispatchable, inst: HelixInstance): Promise<string> {
  const url = `/k8s/clusters/${ encodeURIComponent(inst.clusterId) }/api/v1/namespaces/${ encodeURIComponent(inst.namespace) }/configmaps/${ encodeURIComponent(`${ inst.releaseName }-config`) }`;
  const cm = await store.dispatch('rancher/request', { url, timeout: TIMEOUT_VALUES.CLUSTER });

  return cm?.data?.['config.yaml'] ?? cm?.data?.data?.['config.yaml'] ?? '';
}

const isInCluster = (endpoint: string) => {
  try {
    return new URL(endpoint).hostname.endsWith('.svc.cluster.local') || new URL(endpoint).hostname.endsWith('.svc');
  } catch {
    return false;
  }
};

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
};

/**
 * One row per cluster: the runtime installed there (if any), how central Helix
 * reaches it, and how many agent deployments run on it. Clusters without a
 * runtime are included so the page can offer to add one.
 */
export function buildRuntimes(input: {
  workloads:     AIWorkload[];
  clusters:      ClusterInfo[];
  executors:     OpenShellExecutor[];
  deployments:   HelixDeploymentRef[];
  helixClusterId: string;
}): Runtime[] {
  const { workloads, clusters, executors, deployments, helixClusterId } = input;
  const name = (id: string) => clusters.find(c => c.id === id)?.name || id;
  const enginesOn = (clusterId: string) => {
    const out = new Set<string>();
    for (const w of workloads) {
      for (const cs of w.status?.componentStatuses || []) {
        if ((cs.clusterId || 'local') === clusterId && ENGINE_COMPONENTS.includes(cs.componentName)) out.add(cs.componentName);
      }
    }
    return [...out].sort();
  };

  const rows: Runtime[] = [];
  for (const w of workloads) {
    if (w.spec.source.sourceType !== 'Blueprint') continue;
    for (const cs of w.status?.componentStatuses || []) {
      if (cs.componentName !== GATEWAY_COMPONENT) continue;
      const clusterId = cs.clusterId || 'local';
      const domain = runtimeDomain(w);
      const central = clusterId === helixClusterId && !domain;
      const executor = central
        ? executors.find(e => isInCluster(e.gatewayEndpoint))
        : executors.find(e => !!domain && e.serviceDomain === domain);
      rows.push({
        clusterId,
        clusterName:       name(clusterId),
        central,
        workloadName:      w.metadata.name,
        workloadNamespace: w.metadata.namespace,
        blueprintName:     w.spec.source.blueprint?.name,
        gatewayPhase:      cs.phase,
        gatewayMessage:    cs.message,
        engines:           enginesOn(clusterId),
        serviceDomain:     domain,
        addresses:         runtimeAddresses(w),
        executor:          executor?.name,
        gatewayEndpoint:   executor?.gatewayEndpoint,
        agents:            0,
        labAuthException:  labAuthException(w),
      });
    }
  }

  // An agent belongs to the runtime whose domain its endpoint is under; one with
  // no remote domain (the central gateway's plain openshell.localhost) is central.
  const remoteDomains = rows.filter(r => r.serviceDomain).map(r => r.serviceDomain as string);
  for (const d of deployments) {
    const host = hostOf(d.endpoints?.[0]?.url || '');
    const row = rows.find(r => (d.executor && r.executor === d.executor) ||
      (r.serviceDomain ? host.endsWith(`.${ r.serviceDomain }`) : r.central && host.endsWith('.openshell.localhost') && !remoteDomains.some(x => host.endsWith(`.${ x }`))));
    if (row) row.agents++;
  }

  for (const c of clusters) {
    if (!rows.some(r => r.clusterId === c.id)) {
      rows.push({ clusterId: c.id, clusterName: c.name, central: false, engines: enginesOn(c.id), addresses: [], agents: 0, labAuthException: false });
    }
  }

  return rows.sort((a, b) => Number(b.central) - Number(a.central) ||
    Number(!!b.workloadName) - Number(!!a.workloadName) || a.clusterName.localeCompare(b.clusterName));
}

export type RuntimeState = 'Ready' | 'Not connected' | 'Installing' | 'Failed' | 'No runtime';

export function runtimeState(r: Runtime): RuntimeState {
  if (!r.workloadName) return 'No runtime';
  if (r.gatewayPhase === 'Failed') return 'Failed';
  if (r.gatewayPhase !== 'Running') return 'Installing';

  return r.executor ? 'Ready' : 'Not connected';
}

export function runtimeStateColor(s: RuntimeState): string {
  switch (s) {
  case 'Ready':         return 'bg-success';
  case 'Failed':        return 'bg-error';
  case 'Not connected': return 'bg-warning';
  case 'No runtime':    return 'bg-darker';
  default:              return 'bg-info';
  }
}

/** InternalIP addresses of a cluster's nodes, the default runtime addresses on the lab. */
export async function fetchNodeAddresses(store: Dispatchable, clusterId: string): Promise<string[]> {
  const res = await store.dispatch('rancher/request', { url: `/k8s/clusters/${ encodeURIComponent(clusterId) }/api/v1/nodes`, timeout: TIMEOUT_VALUES.CLUSTER });
  const items: any[] = res?.items ?? res?.data?.items ?? [];

  return items.flatMap(n => (n?.status?.addresses || []).filter((a: any) => a.type === 'InternalIP').map((a: any) => a.address as string));
}

/** Whether a Kubernetes object exists, through the Rancher proxy (any error counts as absent). */
export async function k8sObjectExists(store: Dispatchable, clusterId: string, path: string): Promise<boolean> {
  try {
    await store.dispatch('rancher/request', { url: `/k8s/clusters/${ encodeURIComponent(clusterId) }${ path }`, timeout: TIMEOUT_VALUES.CLUSTER });

    return true;
  } catch {
    return false;
  }
}

export const SANDBOX_CRD_PATH = '/apis/apiextensions.k8s.io/v1/customresourcedefinitions/sandboxes.agents.x-k8s.io';
export const RUNTIME_CONFIG_REPO_PATH = '/apis/catalog.cattle.io/v1/clusterrepos/openshell-runtime-config';
