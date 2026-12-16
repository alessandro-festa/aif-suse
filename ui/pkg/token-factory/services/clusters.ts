// Cluster display names (management.cattle.io.cluster spec.displayName), cached per page load.
// The UI always shows the display name; the id (c-xxxxx) is only used in API paths.
import { reactive } from 'vue';

type Dispatchable = { dispatch: (action: string, payload?: any) => Promise<any> };

const names = reactive<Record<string, string>>({});
let loading: Promise<void> | null = null;

/** The display name of a cluster id, or the id until the names are loaded (or when it has none). */
export function clusterName(id: string | undefined | null): string {
  if (!id) return '-';
  if (id === 'local') return names.local || 'local';

  return names[id] || id;
}

/** Loads all cluster display names once; later calls reuse the same request. */
export function loadClusterNames(store: Dispatchable): Promise<void> {
  if (!loading) {
    loading = store.dispatch('rancher/request', { url: '/v1/management.cattle.io.clusters', timeout: 15000 })
      .then((res: any) => {
        for (const c of res?.data || []) {
          names[c.id] = c.spec?.displayName || c.id;
        }
      })
      .catch(() => {
        loading = null; // retry on the next call
      });
  }

  return loading;
}
