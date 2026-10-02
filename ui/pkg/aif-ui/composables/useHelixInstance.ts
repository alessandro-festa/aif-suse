import { ref, computed } from 'vue';
import { listAIWorkloads } from '../utils/operator-api';
import { discoverHelixInstances, type HelixTarget } from '../services/helix/instances';
import { helixInstanceKey, type HelixInstance } from '../services/helix/helix-client';
import { persistLoad, persistSave } from '../services/ui-persist';

interface Dispatchable { dispatch(action: string, payload?: any): Promise<any>; }

const SELECTED_KEY = 'helix.instance';

// Module scope, so every NeMo Helix page shares one discovery and selection.
const instances   = ref<HelixInstance[]>([]);
const pending     = ref<HelixTarget[]>([]);
const selectedKey = ref<string>(persistLoad<string>(SELECTED_KEY, '', 0));
const loading     = ref(false);
const loaded      = ref(false);
const error       = ref<string | null>(null);

const selected = computed<HelixInstance | null>(() =>
  instances.value.find(i => helixInstanceKey(i) === selectedKey.value) || instances.value[0] || null,
);

/** Discovered Helix installs and the one the user is working with. */
export function useHelixInstance(store: Dispatchable) {

  function select(key: string) {
    selectedKey.value = key;
    persistSave(SELECTED_KEY, key);
  }

  async function refresh() {
    loading.value = true;
    error.value = null;
    try {
      const { items } = await listAIWorkloads();
      const found = await discoverHelixInstances(store, items || []);
      instances.value = found.instances;
      pending.value = found.pending;
    } catch (e: any) {
      error.value = e?.message || 'Failed to discover Agentic Platform installs';
    } finally {
      loading.value = false;
      loaded.value = true;
    }
  }

  return { instances, pending, selected, selectedKey, loading, loaded, error, select, refresh };
}
