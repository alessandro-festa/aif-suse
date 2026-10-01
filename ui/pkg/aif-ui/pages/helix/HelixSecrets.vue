<script lang="ts" setup>
import { ref, watch, getCurrentInstance } from 'vue';
import { Banner }       from '@components/Banner';
import { LabeledInput } from '@components/Form/LabeledInput';
import HelixContextBar from '../../components/helix/HelixContextBar.vue';
import { helixInstanceKey } from '../../services/helix/helix-client';
import { listAll, toEntityName, createSecret } from '../../services/helix/models';
import { listSecrets, updateSecret, deleteSecret, type HelixSecret } from '../../services/helix/system';
import { useHelixInstance } from '../../composables/useHelixInstance';
import { useHelixWorkspace } from '../../composables/useHelixWorkspace';

const vm = getCurrentInstance()!.proxy as any;

const { selected } = useHelixInstance(vm.$store);
const { workspace } = useHelixWorkspace(selected);

const secrets     = ref<HelixSecret[]>([]);
const loading     = ref(false);
const listError   = ref<string | null>(null);
const actionError = ref<string | null>(null);

function formatDate(iso?: string): string {
  return iso ? new Date(iso).toLocaleString() : '—';
}

async function load() {
  const inst = selected.value;
  secrets.value = [];
  if (!inst) return;
  loading.value = true;
  listError.value = null;
  try {
    secrets.value = await listAll(p => listSecrets(inst, workspace.value, p));
  } catch (e: any) {
    listError.value = e?.message || 'Failed to list secrets';
  } finally {
    loading.value = false;
  }
}

// ── Create / rotate ─────────────────────────────────────────────────────────
// `editing` null = closed; isNew false = replacing an existing secret's value
const editing   = ref<{ isNew: boolean; name: string } | null>(null);
const formName  = ref('');
const formDesc  = ref('');
const formValue = ref('');
const saving    = ref(false);

function openCreate() {
  actionError.value = null;
  editing.value = { isNew: true, name: '' };
  formName.value = '';
  formDesc.value = '';
  formValue.value = '';
}

function openRotate(s: HelixSecret) {
  actionError.value = null;
  editing.value = { isNew: false, name: s.name };
  formName.value = s.name;
  formDesc.value = s.description || '';
  formValue.value = '';
}

async function save() {
  const e = editing.value!;
  saving.value = true;
  actionError.value = null;
  try {
    if (e.isNew) {
      await createSecret(selected.value!, workspace.value, toEntityName(formName.value), formValue.value, formDesc.value);
    } else {
      await updateSecret(selected.value!, workspace.value, e.name, { value: formValue.value, description: formDesc.value });
    }
    editing.value = null;
    formValue.value = '';
    await load();
  } catch (err: any) {
    actionError.value = err?.message || 'Failed to save the secret';
  } finally {
    saving.value = false;
  }
}

async function remove(s: HelixSecret) {
  if (!confirm(`Delete secret ${ s.name }? Providers, filesets and jobs that reference it stop working.`)) return;
  actionError.value = null;
  try {
    await deleteSecret(selected.value!, workspace.value, s.name);
    if (editing.value?.name === s.name) editing.value = null;
    await load();
  } catch (e: any) {
    actionError.value = e?.message || `Failed to delete ${ s.name }`;
  }
}

watch(() => `${ selected.value ? helixInstanceKey(selected.value) : '' }|${ workspace.value }`, () => {
  editing.value = null;
  void load();
}, { immediate: true });
</script>

<template>
  <main class="main-layout">
    <div class="outlet">
      <header class="page-header">
        <h1>Secrets</h1>
      </header>

      <HelixContextBar>
        <Banner
          v-if="actionError"
          color="error"
        >
          {{ actionError }}
        </Banner>

        <div class="toolbar mb-10">
          <p class="text-muted">
            API keys and tokens that providers, filesets and jobs in {{ workspace }} reference by name. Values are write-only.
          </p>
          <div class="toolbar-actions">
            <button
              class="btn role-secondary"
              type="button"
              :disabled="loading"
              @click="load"
            >
              <i :class="['icon', loading ? 'icon-spinner icon-spin' : 'icon-refresh']" /> Refresh
            </button>
            <button
              class="btn role-primary"
              type="button"
              @click="openCreate"
            >
              New secret
            </button>
          </div>
        </div>

        <div
          v-if="editing"
          class="panel mb-20"
        >
          <h3>{{ editing.isNew ? `New secret in ${ workspace }` : `Replace the value of ${ editing.name }` }}</h3>
          <div class="form-grid mb-10">
            <LabeledInput
              v-model:value="formName"
              label="Name"
              :required="true"
              :disabled="!editing.isNew"
            />
            <LabeledInput
              v-model:value="formDesc"
              label="Description"
            />
          </div>
          <LabeledInput
            v-model:value="formValue"
            label="Value"
            type="password"
            :required="true"
            class="mb-10"
          />
          <div class="form-actions">
            <button
              class="btn role-secondary"
              type="button"
              @click="editing = null"
            >
              Cancel
            </button>
            <button
              class="btn role-primary"
              type="button"
              :disabled="saving || !formValue || (editing.isNew && !toEntityName(formName))"
              @click="save"
            >
              {{ saving ? 'Saving…' : (editing.isNew ? 'Create' : 'Replace value') }}
            </button>
          </div>
        </div>

        <Banner
          v-if="listError"
          color="error"
        >
          {{ listError }}
        </Banner>
        <div
          v-else-if="!secrets.length"
          class="panel-empty"
        >
          {{ loading ? 'Loading secrets…' : 'No secrets.' }}
        </div>
        <table
          v-else
          class="table"
          aria-label="Secrets"
        >
          <thead>
            <tr>
              <th>Name</th>
              <th>Description</th>
              <th>Created</th>
              <th>Updated</th>
              <th />
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="s in secrets"
              :key="s.name"
            >
              <td class="col-name mono">
                {{ s.name }}
              </td>
              <td>{{ s.description || '—' }}</td>
              <td>{{ formatDate(s.created_at) }}</td>
              <td>{{ formatDate(s.updated_at) }}</td>
              <td class="col-actions">
                <button
                  class="btn btn-sm role-secondary"
                  type="button"
                  @click="openRotate(s)"
                >
                  Replace value
                </button>
                <button
                  class="btn btn-sm role-secondary ml-5"
                  type="button"
                  @click="remove(s)"
                >
                  Delete
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </HelixContextBar>
    </div>
  </main>
</template>

<style lang="scss" scoped>
.page-header {
  margin-bottom: 24px;

  h1 { margin: 0; }
}

.toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;

  p { margin: 0; }
}

.toolbar-actions {
  display: flex;
  gap: 8px;
}

.panel {
  background: var(--body-bg);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 16px;

  h3 { margin: 0 0 12px; font-size: 15px; font-weight: 600; }
}

.form-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}

.form-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.panel-empty {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--muted);
  font-size: 14px;
  padding: 20px 0;
}

.table {
  width: 100%;

  th { text-align: left; }
  td, th { padding: 8px; vertical-align: top; }
}

.col-name { font-weight: 600; }
.col-actions { text-align: right; white-space: nowrap; }
.mono { font-family: monospace; font-size: 13px; }
</style>
