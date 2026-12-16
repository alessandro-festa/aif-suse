/**
 * Kubernetes calls behind the Vendor packs settings section. Everything goes
 * through the shell's `management/request` action and Rancher's k8s proxy
 * (`/k8s/clusters/<id>/...`), like operator-config.ts reads aif-ui-config.
 */
import type { Dispatchable } from '../types/rancher-types';
import { MANAGEMENT_CLUSTER } from '../utils/constants';
import { listAIWorkloads } from '../utils/operator-api';
import { rancherHttpStatus } from '../utils/rancher-request';
import {
  FIELD_MANAGER, PACK_MANAGED_LABEL, PACK_NAMESPACE, SETTINGS_CONFIGMAP_NAME, SETTINGS_KEY,
  type K8sObject,
} from '../utils/vendor-packs';

const AIF_GROUP = '/apis/ai-factory.suse.com/v1alpha1';
const DRA_VERSIONS = ['v1', 'v1beta2', 'v1beta1'];
const READ_TIMEOUT_MS = 15000;

function k8s(cluster: string, path: string): string {
  return `/k8s/clusters/${ encodeURIComponent(cluster) }${ path }`;
}

const local = (path: string) => k8s(MANAGEMENT_CLUSTER, path);

function req(store: Dispatchable, url: string, opt: Record<string, any> = {}): Promise<any> {
  return store.dispatch('management/request', {
    url,
    method:  'GET',
    timeout: READ_TIMEOUT_MS,
    ...opt,
    headers: { Accept: 'application/json', ...(opt.headers || {}) },
  });
}

function items(res: any): K8sObject[] {
  return Array.isArray(res?.items) ? res.items : [];
}

const PLURAL: Record<string, string> = { Blueprint: 'blueprints', BlueprintCatalog: 'blueprintcatalogs' };

export async function listPackConfigMaps(store: Dispatchable): Promise<K8sObject[]> {
  return items(await req(store, local(`/api/v1/namespaces/${ PACK_NAMESPACE }/configmaps`)));
}

export async function getSettingsConfigMap(store: Dispatchable): Promise<K8sObject | null> {
  try {
    return await req(store, local(`/api/v1/namespaces/${ PACK_NAMESPACE }/configmaps/${ SETTINGS_CONFIGMAP_NAME }`));
  } catch (e) {
    if (rancherHttpStatus(e) === 404) return null;
    throw e;
  }
}

/** Create or update `token-factory-settings`. */
export async function writeSettingsConfigMap(store: Dispatchable, settingsJson: string): Promise<void> {
  const existing = await getSettingsConfigMap(store);
  const base = local(`/api/v1/namespaces/${ PACK_NAMESPACE }/configmaps`);

  if (!existing) {
    await req(store, base, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      data:    {
        apiVersion: 'v1',
        kind:       'ConfigMap',
        metadata:   { name: SETTINGS_CONFIGMAP_NAME, namespace: PACK_NAMESPACE },
        data:       { [SETTINGS_KEY]: settingsJson },
      },
    });

    return;
  }

  await req(store, `${ base }/${ SETTINGS_CONFIGMAP_NAME }`, {
    method:  'PUT',
    headers: { 'Content-Type': 'application/json' },
    data:    { ...existing, data: { ...(existing.data || {}), [SETTINGS_KEY]: settingsJson } },
  });
}

/** Blueprints and BlueprintCatalogs labelled pack-managed, with `kind` set. */
export async function listPackManaged(store: Dispatchable): Promise<K8sObject[]> {
  const selector = encodeURIComponent(`${ PACK_MANAGED_LABEL }=true`);
  const out: K8sObject[] = [];

  for (const [kind, plural] of Object.entries(PLURAL)) {
    const res = await req(store, local(`${ AIF_GROUP }/${ plural }?labelSelector=${ selector }`));

    out.push(...items(res).map((o) => ({ ...o, kind })));
  }

  return out;
}

/** Server-side apply of a cluster-scoped Blueprint or BlueprintCatalog on the local cluster. */
export async function serverSideApply(store: Dispatchable, obj: K8sObject): Promise<void> {
  const plural = PLURAL[obj.kind || ''];

  if (!plural) throw new Error(`Unsupported kind ${ obj.kind }`);
  const name = encodeURIComponent(String(obj.metadata?.name));

  await req(store, local(`${ AIF_GROUP }/${ plural }/${ name }?fieldManager=${ FIELD_MANAGER }&force=true`), {
    method:  'PATCH',
    headers: { 'Content-Type': 'application/apply-patch+yaml' },
    data:    { ...obj, apiVersion: obj.apiVersion || 'ai-factory.suse.com/v1alpha1' },
  });
}

export async function deleteObject(store: Dispatchable, obj: K8sObject): Promise<void> {
  const plural = PLURAL[obj.kind || ''];

  if (!plural) return;
  try {
    await req(store, local(`${ AIF_GROUP }/${ plural }/${ encodeURIComponent(String(obj.metadata?.name)) }`), { method: 'DELETE' });
  } catch (e) {
    if (rancherHttpStatus(e) !== 404) throw e;
  }
}

/** AIWorkloads via the operator API (as the rest of aif-ui), falling back to the k8s proxy. */
export async function listWorkloads(store: Dispatchable): Promise<K8sObject[]> {
  try {
    const res = await listAIWorkloads();

    return (res?.items || []) as unknown as K8sObject[];
  } catch {
    return items(await req(store, local(`${ AIF_GROUP }/aiworkloads`)));
  }
}

export interface ClusterOption {
  label: string;
  value: string;
}

/** Downstream clusters from the management store (falls back to steve). */
export async function listClusters(store: Dispatchable): Promise<ClusterOption[]> {
  let list: any[] = [];

  try {
    list = await store.dispatch('management/findAll', { type: 'management.cattle.io.cluster' });
  } catch {
    const res = await req(store, '/v1/management.cattle.io.clusters?exclude=metadata.managedFields');

    list = res?.data || [];
  }

  return (list || [])
    .map((c: any) => ({ value: c.id || c.metadata?.name, label: c.nameDisplay || c.spec?.displayName || c.metadata?.name || c.id }))
    .filter((c: ClusterOption) => !!c.value)
    .sort((a: ClusterOption, b: ClusterOption) => a.label.localeCompare(b.label));
}

/** Nodes of a cluster, null when they cannot be read. */
export async function listNodes(store: Dispatchable, cluster: string): Promise<K8sObject[] | null> {
  try {
    return items(await req(store, k8s(cluster, '/api/v1/nodes')));
  } catch {
    return null;
  }
}

/** ResourceSlices (resource.k8s.io v1, then v1beta2, v1beta1). [] when DRA is not served (404), null on other errors. */
export async function listResourceSlices(store: Dispatchable, cluster: string): Promise<K8sObject[] | null> {
  let all404 = true;

  for (const v of DRA_VERSIONS) {
    try {
      return items(await req(store, k8s(cluster, `/apis/resource.k8s.io/${ v }/resourceslices`)));
    } catch (e) {
      if (rancherHttpStatus(e) !== 404) all404 = false;
    }
  }

  return all404 ? [] : null;
}
