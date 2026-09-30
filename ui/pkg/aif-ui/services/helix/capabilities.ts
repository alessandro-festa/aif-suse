// What a cluster and a Helix install can do. Helix reports its services but
// not GPU capacity, so GPUs and node architecture come from the cluster's
// nodes. The same facts drive the enable preflight.
import { TIMEOUT_VALUES } from '../../utils/constants';
import { helixFetch, type HelixInstance } from './helix-client';

interface Dispatchable { dispatch(action: string, payload?: any): Promise<any>; }

// Helix minor version the UI pages are written against (the pinned OpenAPI).
export const SUPPORTED_HELIX_MINOR = '0.7';

export const GPU_RESOURCE = 'nvidia.com/gpu';

export interface HelixStatus {
  status:      string;
  services:    { ready: string[]; not_ready: string[] };
  controllers: { healthy: boolean };
}

export interface HelixClusterInfo {
  platform_version: string;
  revision:         string;
}

export interface ClusterFacts {
  nodeCount:      number;
  archs:          string[];
  gpuAllocatable: number;
  // nvidia.com/gpu.product labels (GPU feature discovery), e.g. H100
  gpuProducts:    string[];
  storageClasses: { name: string; provisioner: string; isDefault: boolean; rwx: boolean }[];
}

interface RawNode {
  metadata?: { labels?: Record<string, string> };
  status?:   { allocatable?: Record<string, string> };
}

interface RawStorageClass {
  metadata?:    { name?: string; annotations?: Record<string, string> };
  provisioner?: string;
}

// Provisioners known to serve ReadWriteMany volumes. A StorageClass does not
// declare its access modes, so this is a best-effort match; the user can
// always pick a class and access mode explicitly.
const RWX_PROVISIONER = /longhorn|nfs|cephfs|efs\.csi|file\.csi\.azure|filestore|azurefile|glusterfs/i;

export function isRwxProvisioner(provisioner: string | undefined): boolean {
  return !!provisioner && RWX_PROVISIONER.test(provisioner);
}

// Allocatable is what the scheduler sees, so it is what gates GPU pages. It
// cannot tell a real GPU from a simulated one: simulators advertise the
// resource and the feature-discovery labels too.
export function summarizeNodes(nodes: RawNode[]): Pick<ClusterFacts, 'nodeCount' | 'archs' | 'gpuAllocatable' | 'gpuProducts'> {
  const archs = new Set<string>();
  const products = new Set<string>();
  let gpu = 0;
  for (const n of nodes) {
    const arch = n.metadata?.labels?.['kubernetes.io/arch'];
    if (arch) archs.add(arch);
    const product = n.metadata?.labels?.['nvidia.com/gpu.product'];
    if (product) products.add(product);
    gpu += parseInt(n.status?.allocatable?.[GPU_RESOURCE] || '0', 10) || 0;
  }
  return { nodeCount: nodes.length, archs: [...archs].sort(), gpuAllocatable: gpu, gpuProducts: [...products].sort() };
}

export function summarizeStorageClasses(items: RawStorageClass[]): ClusterFacts['storageClasses'] {
  return items.map((sc) => {
    const ann = sc.metadata?.annotations || {};
    return {
      name:        sc.metadata?.name || '',
      provisioner: sc.provisioner || '',
      isDefault:   ann['storageclass.kubernetes.io/is-default-class'] === 'true',
      rwx:         isRwxProvisioner(sc.provisioner),
    };
  });
}

async function listRaw<T>(store: Dispatchable, clusterId: string, path: string): Promise<T[]> {
  const url = `/k8s/clusters/${ encodeURIComponent(clusterId || 'local') }${ path }`;
  const res = await store.dispatch('rancher/request', { url, timeout: TIMEOUT_VALUES.CLUSTER });
  const items = res?.items ?? res?.data?.items ?? [];
  return Array.isArray(items) ? items : [];
}

export async function fetchClusterFacts(store: Dispatchable, clusterId: string): Promise<ClusterFacts> {
  const [nodes, scs] = await Promise.all([
    listRaw<RawNode>(store, clusterId, '/api/v1/nodes'),
    listRaw<RawStorageClass>(store, clusterId, '/apis/storage.k8s.io/v1/storageclasses'),
  ]);
  return { ...summarizeNodes(nodes), storageClasses: summarizeStorageClasses(scs) };
}

export function fetchHelixStatus(inst: HelixInstance): Promise<HelixStatus> {
  return helixFetch<HelixStatus>(inst, '/status');
}

export function fetchHelixClusterInfo(inst: HelixInstance): Promise<HelixClusterInfo> {
  return helixFetch<HelixClusterInfo>(inst, '/cluster-info');
}

export type VersionCheck = 'supported' | 'dev' | 'unsupported';

// Builds from source report 0.0.0 (the chart and package are unversioned).
export function checkHelixVersion(platformVersion: string | undefined): VersionCheck {
  if (!platformVersion || platformVersion === '0.0.0') return 'dev';
  return platformVersion === SUPPORTED_HELIX_MINOR || platformVersion.startsWith(`${ SUPPORTED_HELIX_MINOR }.`) ? 'supported' : 'unsupported';
}

// ── Preflight ───────────────────────────────────────────────────────────────

export interface PreflightCheck {
  id:      'arch' | 'storage' | 'gpu';
  label:   string;
  status:  'ok' | 'warning';
  message: string;
}

export function helixPreflight(facts: ClusterFacts): PreflightCheck[] {
  const checks: PreflightCheck[] = [];

  checks.push(facts.archs.includes('amd64')
    ? { id: 'arch', label: 'amd64 node', status: 'ok', message: `Node architectures: ${ facts.archs.join(', ') }` }
    : {
      id: 'arch', label: 'amd64 node', status: 'warning',
      message: `No amd64 node (found: ${ facts.archs.join(', ') || 'none' }). NVIDIA publishes the Helix images for amd64 only; use an arm64 build of Helix on this cluster.`,
    });

  const rwx = facts.storageClasses.filter(sc => sc.rwx);
  if (rwx.length) {
    checks.push({ id: 'storage', label: 'Shared storage', status: 'ok', message: `ReadWriteMany-capable StorageClass: ${ rwx.map(sc => sc.name).join(', ') }` });
  } else if (facts.nodeCount === 1) {
    checks.push({
      id: 'storage', label: 'Shared storage', status: 'warning',
      message: 'No ReadWriteMany StorageClass. On this single-node cluster, set core.storage.accessModes to [ReadWriteOnce] when you install.',
    });
  } else {
    checks.push({
      id: 'storage', label: 'Shared storage', status: 'warning',
      message: 'No ReadWriteMany StorageClass found. Helix needs a shared jobs volume across nodes: install Longhorn (RWX) or an NFS provisioner, or pin Helix to one node with ReadWriteOnce.',
    });
  }

  checks.push(facts.gpuAllocatable > 0
    ? { id: 'gpu', label: 'GPUs', status: 'ok', message: `${ facts.gpuAllocatable } ${ GPU_RESOURCE } allocatable${ facts.gpuProducts.length ? ` (${ facts.gpuProducts.join(', ') })` : '' }` }
    : {
      id: 'gpu', label: 'GPUs', status: 'warning',
      message: `No ${ GPU_RESOURCE } allocatable. CPU capabilities work; fine-tuning, model deployments and Safe Synthesizer stay disabled.`,
    });

  return checks;
}
