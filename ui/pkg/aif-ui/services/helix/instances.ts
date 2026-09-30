// Discovers NeMo Helix installs from AIWorkloads. Any Blueprint whose
// component is the `nemo-helix` chart counts (the bundled nvidia-nemo-helix
// and dev variants such as nemo-helix-dev), so no new CRD is needed. The API
// Service is found by label, so a custom release name still resolves.
import type { AIWorkload } from '../../types/aiworkload-types';
import { TIMEOUT_VALUES } from '../../utils/constants';
import type { HelixInstance } from './helix-client';

interface Dispatchable { dispatch(action: string, payload?: any): Promise<any>; }

export const HELIX_COMPONENT = 'nemo-helix';
const API_COMPONENT_LABEL = 'app.kubernetes.io/component=nhx-api';

interface RawService {
  metadata?: { name?: string; namespace?: string };
  spec?:     { ports?: { name?: string; port?: number }[] };
}

export interface HelixTarget {
  workload:    AIWorkload;
  clusterId:   string;
  releaseName: string;
}

/** One target per (workload, cluster) where the nemo-helix component was installed. */
export function helixTargets(workloads: AIWorkload[]): HelixTarget[] {
  const out: HelixTarget[] = [];
  for (const w of workloads) {
    if (w.spec.source.sourceType !== 'Blueprint') continue;
    for (const cs of w.status?.componentStatuses || []) {
      if (cs.componentName !== HELIX_COMPONENT) continue;
      out.push({ workload: w, clusterId: cs.clusterId || 'local', releaseName: cs.releaseName || HELIX_COMPONENT });
    }
  }
  return out;
}

export function servicePort(svc: RawService): number {
  const ports = svc.spec?.ports || [];
  return (ports.find(p => p.name === 'http') || ports[0])?.port || 8080;
}

export function toInstance(t: HelixTarget, svc: RawService): HelixInstance {
  const w = t.workload;
  return {
    workloadName:      w.metadata.name,
    workloadNamespace: w.metadata.namespace,
    displayName:       w.spec.displayName || w.metadata.name,
    blueprintName:     w.spec.source.blueprint?.name || '',
    blueprintVersion:  w.spec.source.blueprint?.version || '',
    phase:             w.status?.phase || 'Pending',
    clusterId:         t.clusterId,
    namespace:         svc.metadata?.namespace || '',
    releaseName:       t.releaseName,
    service:           svc.metadata?.name || '',
    port:              servicePort(svc),
  };
}

// The raw k8s API honours labelSelector; Steve's /v1 list ignores it.
async function findApiServices(store: Dispatchable, clusterId: string, releaseName: string): Promise<RawService[]> {
  const selector = `${ API_COMPONENT_LABEL },app.kubernetes.io/instance=${ releaseName }`;
  const url = `/k8s/clusters/${ encodeURIComponent(clusterId) }/api/v1/services?labelSelector=${ encodeURIComponent(selector) }`;
  const res = await store.dispatch('rancher/request', { url, timeout: TIMEOUT_VALUES.CLUSTER });
  const items = res?.items ?? res?.data?.items ?? [];
  return Array.isArray(items) ? items : [];
}

/**
 * Returns every Helix install whose API Service exists. A target whose Service
 * is not there yet (still installing, or its cluster unreachable) is returned
 * in `pending` so the page can still show the workload.
 */
export async function discoverHelixInstances(store: Dispatchable, workloads: AIWorkload[]): Promise<{ instances: HelixInstance[]; pending: HelixTarget[] }> {
  const targets = helixTargets(workloads);
  const settled = await Promise.allSettled(targets.map(t => findApiServices(store, t.clusterId, t.releaseName)));
  const instances: HelixInstance[] = [];
  const pending: HelixTarget[] = [];
  settled.forEach((r, i) => {
    const svc = r.status === 'fulfilled' ? r.value[0] : undefined;
    if (svc) instances.push(toInstance(targets[i], svc));
    else pending.push(targets[i]);
  });
  return { instances, pending };
}
