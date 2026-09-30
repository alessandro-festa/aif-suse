import { ref, watch, type Ref } from 'vue';
import { helixInstanceKey, helixList, type HelixInstance } from '../services/helix/helix-client';
import { persistLoad, persistSave } from '../services/ui-persist';

export interface HelixWorkspace {
  name:         string;
  description?: string;
}

const DEFAULT_WORKSPACE = 'default';

// Module scope, shared by every NeMo Helix page like the instance selection.
const workspaces = ref<HelixWorkspace[]>([]);
const workspace  = ref<string>(DEFAULT_WORKSPACE);
const error      = ref<string | null>(null);
let loadedFor = '';

/** The Helix workspace selector, remembered per instance. */
export function useHelixWorkspace(instance: Ref<HelixInstance | null>) {

  const storageKey = (inst: HelixInstance) => `helix.workspace.${ helixInstanceKey(inst) }`;

  function select(name: string) {
    workspace.value = name;
    if (instance.value) persistSave(storageKey(instance.value), name);
  }

  async function refresh() {
    const inst = instance.value;
    loadedFor = inst ? helixInstanceKey(inst) : '';
    if (!inst) {
      workspaces.value = [];
      return;
    }
    error.value = null;
    try {
      const page = await helixList<HelixWorkspace>(inst, '/apis/entities/v2/workspaces', { pageSize: 100 });
      workspaces.value = page.data || [];
    } catch (e: any) {
      error.value = e?.message || 'Failed to list workspaces';
      workspaces.value = [];
    }
    const saved = persistLoad<string>(storageKey(inst), DEFAULT_WORKSPACE, 0);
    workspace.value = workspaces.value.some(w => w.name === saved) ? saved : DEFAULT_WORKSPACE;
  }

  // Pages mount after the instance is known; reload only when it changes
  watch(() => (instance.value ? helixInstanceKey(instance.value) : ''), (key) => {
    if (key !== loadedFor) void refresh();
  }, { immediate: true });

  return { workspaces, workspace, error, select, refresh };
}
