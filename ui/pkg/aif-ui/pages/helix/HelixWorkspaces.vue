<script lang="ts" setup>
import { ref, watch, getCurrentInstance } from 'vue';
import { Banner }       from '@components/Banner';
import { LabeledInput } from '@components/Form/LabeledInput';
import HelixContextBar from '../../components/helix/HelixContextBar.vue';
import { helixInstanceKey } from '../../services/helix/helix-client';
import { listAll, toEntityName } from '../../services/helix/models';
import {
  listWorkspaces, createWorkspace, listMembers, addMember, updateMember, removeMember, primaryRole,
  WORKSPACE_ROLES, WORKSPACE_ROLE_DESCRIPTIONS,
  type HelixWorkspaceDetail, type WorkspaceMember, type WorkspaceRole,
} from '../../services/helix/system';
import { useHelixInstance } from '../../composables/useHelixInstance';
import { useHelixWorkspace } from '../../composables/useHelixWorkspace';

const vm = getCurrentInstance()!.proxy as any;

const { selected } = useHelixInstance(vm.$store);
// refresh() reloads the shared workspace selector after a create
const { refresh: refreshSelector } = useHelixWorkspace(selected);

const workspaces  = ref<HelixWorkspaceDetail[]>([]);
const loading     = ref(false);
const listError   = ref<string | null>(null);
const actionError = ref<string | null>(null);

function formatDate(iso?: string): string {
  return iso ? new Date(iso).toLocaleString() : '—';
}

async function load() {
  const inst = selected.value;
  workspaces.value = [];
  if (!inst) return;
  loading.value = true;
  listError.value = null;
  try {
    workspaces.value = await listAll(p => listWorkspaces(inst, p));
  } catch (e: any) {
    listError.value = e?.message || 'Failed to list workspaces';
  } finally {
    loading.value = false;
  }
}

// ── Create ──────────────────────────────────────────────────────────────────
const creating = ref(false);
const newName  = ref('');
const newDesc  = ref('');
const saving   = ref(false);

function openCreate() {
  actionError.value = null;
  newName.value = '';
  newDesc.value = '';
  creating.value = true;
}

async function create() {
  saving.value = true;
  actionError.value = null;
  try {
    const w = await createWorkspace(selected.value!, { name: toEntityName(newName.value), description: newDesc.value });
    creating.value = false;
    await Promise.all([load(), refreshSelector()]);
    await openMembers(w);
  } catch (e: any) {
    actionError.value = e?.message || 'Failed to create the workspace';
  } finally {
    saving.value = false;
  }
}

// ── Members ─────────────────────────────────────────────────────────────────
const current      = ref<HelixWorkspaceDetail | null>(null);
const members      = ref<WorkspaceMember[]>([]);
const membersBusy  = ref(false);
const membersError = ref<string | null>(null);
const newPrincipal = ref('');
const newRole      = ref<WorkspaceRole>('Viewer');
const memberBusy   = ref(false);

async function openMembers(w: HelixWorkspaceDetail) {
  current.value = w;
  newPrincipal.value = '';
  newRole.value = 'Viewer';
  await loadMembers();
}

async function loadMembers() {
  membersBusy.value = true;
  membersError.value = null;
  try {
    members.value = await listMembers(selected.value!, current.value!.name);
  } catch (e: any) {
    members.value = [];
    membersError.value = e?.message || 'Failed to list members';
  } finally {
    membersBusy.value = false;
  }
}

async function memberAction(fn: () => Promise<unknown>, failure: string): Promise<boolean> {
  memberBusy.value = true;
  actionError.value = null;
  try {
    await fn();
    await loadMembers();

    return true;
  } catch (e: any) {
    actionError.value = e?.message || failure;

    return false;
  } finally {
    memberBusy.value = false;
  }
}

async function add() {
  const principal = newPrincipal.value.trim();
  if (await memberAction(() => addMember(selected.value!, current.value!.name, principal, newRole.value), `Failed to add ${ principal }`)) {
    newPrincipal.value = '';
  }
}

function changeRole(m: WorkspaceMember, role: WorkspaceRole) {
  void memberAction(() => updateMember(selected.value!, current.value!.name, m.principal, role), `Failed to update ${ m.principal }`);
}

function remove(m: WorkspaceMember) {
  const warn = m.principal === '*' ? ' This is the binding that lets every caller in.' : '';
  if (!confirm(`Remove ${ m.principal } from ${ current.value!.name }?${ warn }`)) return;
  void memberAction(() => removeMember(selected.value!, current.value!.name, m.principal), `Failed to remove ${ m.principal }`);
}

watch(() => (selected.value ? helixInstanceKey(selected.value) : ''), () => {
  current.value = null;
  creating.value = false;
  void load();
}, { immediate: true });
</script>

<template>
  <main class="main-layout">
    <div class="outlet">
      <header class="page-header">
        <h1>Workspaces</h1>
      </header>

      <HelixContextBar>
        <Banner
          v-if="actionError"
          color="error"
        >
          {{ actionError }}
        </Banner>

        <!-- ── Members ──────────────────────────────────────────────────── -->
        <template v-if="current">
          <div class="toolbar mb-10">
            <button
              class="btn role-link"
              type="button"
              @click="current = null"
            >
              <i class="icon icon-chevron-left" /> All workspaces
            </button>
            <button
              class="btn role-secondary"
              type="button"
              :disabled="membersBusy"
              @click="loadMembers"
            >
              <i :class="['icon', membersBusy ? 'icon-spinner icon-spin' : 'icon-refresh']" /> Refresh
            </button>
          </div>

          <Banner color="info">
            Helix authentication is off in this install, so these bindings don't restrict access yet: anyone who can reach the Helix service through Rancher can use every workspace.
            They take effect once Helix auth is enabled.
          </Banner>

          <div class="panel mb-20">
            <h3>Members of {{ current.name }}</h3>
            <Banner
              v-if="membersError"
              color="error"
            >
              {{ membersError }}
            </Banner>
            <div
              v-else-if="!members.length"
              class="panel-empty"
            >
              {{ membersBusy ? 'Loading members…' : 'No members.' }}
            </div>
            <table
              v-else
              class="table"
              aria-label="Members"
            >
              <thead>
                <tr>
                  <th>Principal</th>
                  <th>Role</th>
                  <th>Granted</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="m in members"
                  :key="m.principal"
                >
                  <td class="col-name mono">
                    {{ m.principal }}<span
                      v-if="m.principal === '*'"
                      class="text-muted"
                    > (everyone)</span>
                  </td>
                  <td>
                    <select
                      :value="primaryRole(m.roles)"
                      :disabled="memberBusy"
                      :aria-label="`Role of ${ m.principal }`"
                      @change="changeRole(m, ($event.target as HTMLSelectElement).value as WorkspaceRole)"
                    >
                      <option
                        v-for="r in WORKSPACE_ROLES"
                        :key="r"
                        :value="r"
                      >
                        {{ r }}
                      </option>
                    </select>
                  </td>
                  <td>
                    {{ formatDate(m.granted_at) }}<span
                      v-if="m.granted_by"
                      class="text-muted"
                    > by {{ m.granted_by }}</span>
                  </td>
                  <td class="col-actions">
                    <button
                      class="btn btn-sm role-secondary"
                      type="button"
                      :disabled="memberBusy"
                      @click="remove(m)"
                    >
                      Remove
                    </button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <div class="panel">
            <h3>Add a member</h3>
            <div class="form-grid mb-10">
              <LabeledInput
                v-model:value="newPrincipal"
                label="Principal"
                placeholder="user@example.com"
                :required="true"
              />
              <div>
                <label class="text-muted">Role</label>
                <select v-model="newRole">
                  <option
                    v-for="r in WORKSPACE_ROLES"
                    :key="r"
                    :value="r"
                  >
                    {{ r }}
                  </option>
                </select>
                <div class="text-muted small mt-5">
                  {{ WORKSPACE_ROLE_DESCRIPTIONS[newRole] }}
                </div>
              </div>
            </div>
            <div class="form-actions">
              <button
                class="btn role-primary"
                type="button"
                :disabled="memberBusy || !newPrincipal.trim()"
                @click="add"
              >
                Add
              </button>
            </div>
          </div>
        </template>

        <!-- ── List ─────────────────────────────────────────────────────── -->
        <template v-else>
          <div class="toolbar mb-10">
            <p class="text-muted">
              Workspaces separate models, data, jobs and secrets. <span class="mono">system</span> holds what Helix ships with.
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
                New workspace
              </button>
            </div>
          </div>

          <div
            v-if="creating"
            class="panel mb-20"
          >
            <h3>New workspace</h3>
            <p class="text-muted small">
              Helix can't delete workspaces, so choose the name with care.
            </p>
            <div class="form-grid mb-10">
              <LabeledInput
                v-model:value="newName"
                label="Name"
                :required="true"
              />
              <LabeledInput
                v-model:value="newDesc"
                label="Description"
              />
            </div>
            <div class="form-actions">
              <button
                class="btn role-secondary"
                type="button"
                @click="creating = false"
              >
                Cancel
              </button>
              <button
                class="btn role-primary"
                type="button"
                :disabled="saving || !toEntityName(newName)"
                @click="create"
              >
                {{ saving ? 'Creating…' : 'Create' }}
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
            v-else-if="!workspaces.length"
            class="panel-empty"
          >
            {{ loading ? 'Loading workspaces…' : 'No workspaces.' }}
          </div>
          <table
            v-else
            class="table"
            aria-label="Workspaces"
          >
            <thead>
              <tr>
                <th>Name</th>
                <th>Description</th>
                <th>Created</th>
                <th />
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="w in workspaces"
                :key="w.id || w.name"
              >
                <td class="col-name mono">
                  {{ w.name }}
                </td>
                <td>{{ w.description || '—' }}</td>
                <td>
                  {{ formatDate(w.created_at) }}<span
                    v-if="w.created_by"
                    class="text-muted"
                  > by {{ w.created_by }}</span>
                </td>
                <td class="col-actions">
                  <button
                    class="btn btn-sm role-secondary"
                    type="button"
                    @click="openMembers(w)"
                  >
                    Members
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </template>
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

  label { margin: 0; }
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
.small { font-size: 13px; }
</style>
