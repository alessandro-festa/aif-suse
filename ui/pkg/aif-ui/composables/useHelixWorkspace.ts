import { ref, watch, type Ref } from 'vue';
import { helixInstanceKey, helixList, type HelixInstance } from '../services/helix/helix-client';
import { persistLoad, persistSave } from '../services/ui-persist';

export interface HelixWorkspace {
  name:         string;
  description?: string;
}

const DEFAULT_WORKSPACE = 'default';

/** The Helix workspace selector, remembered per instance. */
export function useHelixWorkspace(instance: Ref<HelixInstance | null>) {
  const workspaces = ref<HelixWorkspace[]>([]);
  const workspace  = ref<string>(DEFAULT_WORKSPACE);
  const error      = ref<string | null>(null);

  const storageKey = (inst: HelixInstance) => `helix.workspace.${ helixInstanceKey(inst) }`;

  function select(name: string) {
    workspace.value = name;
    if (instance.value) persistSave(storageKey(instance.value), name);
  }

  async function refresh() {
    const inst = instance.value;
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

  watch(instance, refresh);

  return { workspaces, workspace, error, select, refresh };
}
