<script lang="ts" setup>
// Agent environments: what a deployment runs with. An environment binds an
// environment spec (env vars, secrets, MCP server endpoints) and a compute
// spec (CPU, memory). Helix can't edit them; delete and create instead.
import { ref, computed, watch, getCurrentInstance } from 'vue';
import { Banner }       from '@components/Banner';
import { LabeledInput } from '@components/Form/LabeledInput';
import HelixContextBar from '../../components/helix/HelixContextBar.vue';
import { helixInstanceKey } from '../../services/helix/helix-client';
import { listAll, toEntityName } from '../../services/helix/models';
import { listSecrets, type HelixSecret } from '../../services/helix/system';
import {
  listEnvironmentEntities, createEnvironmentEntity, deleteEnvironmentEntity, entityRef, specPartLabel, resourcesLabel,
  buildEnvironmentSpec, buildComputeSpec, buildEnvironment, environmentSpecProblem, computeSpecProblem,
  type AgentEnvironment, type AgentEnvironmentSpec, type AgentComputeSpec, type EnvironmentKind,
  type EnvironmentSpecForm, type ComputeSpecForm, type EnvironmentForm,
} from '../../services/helix/agent-environments';
import { useHelixInstance } from '../../composables/useHelixInstance';
import { useHelixWorkspace } from '../../composables/useHelixWorkspace';

const vm = getCurrentInstance()!.proxy as any;

const { selected } = useHelixInstance(vm.$store);
const { workspace } = useHelixWorkspace(selected);

const TABS: [EnvironmentKind, string][] = [['environments', 'Environments'], ['environment-specs', 'Environment specs'], ['compute-specs', 'Compute specs']];

const tab         = ref<EnvironmentKind>('environments');
const loading     = ref(false);
const listError   = ref<string | null>(null);
const actionError = ref<string | null>(null);

const environments = ref<AgentEnvironment[]>([]);
const specs        = ref<AgentEnvironmentSpec[]>([]);
const computes     = ref<AgentComputeSpec[]>([]);
const secrets      = ref<HelixSecret[]>([]);

function formatDate(iso?: string): string {
  return iso ? new Date(iso).toLocaleString() : '—';
}

async function load() {
  const inst = selected.value;

  environments.value = [];
  specs.value = [];
  computes.value = [];
  if (!inst) return;
  loading.value = true;
  listError.value = null;
  try {
    const ws = workspace.value;

    [environments.value, specs.value, computes.value, secrets.value] = await Promise.all([
      listAll(p => listEnvironmentEntities<AgentEnvironment>(inst, ws, 'environments', p)),
      listAll(p => listEnvironmentEntities<AgentEnvironmentSpec>(inst, ws, 'environment-specs', p)),
      listAll(p => listEnvironmentEntities<AgentComputeSpec>(inst, ws, 'compute-specs', p)),
      listAll(p => listSecrets(inst, ws, p)).catch(() => []),
    ]);
  } catch (e: any) {
    listError.value = e?.message || 'Failed to list environments';
  } finally {
    loading.value = false;
  }
}

/** Environments that reference a spec, which a delete would break. */
function usersOf(kind: EnvironmentKind, ref: string): string[] {
  const field = kind === 'environment-specs' ? 'environment_spec' : 'compute_spec';

  return environments.value.filter(e => e[field] === ref).map(e => e.name);
}

async function remove(kind: EnvironmentKind, item: { name: string; workspace: string }) {
  const users = kind === 'environments' ? [] : usersOf(kind, entityRef(item));

  if (!confirm(`Delete ${ item.name }?${ users.length ? ` Environments ${ users.join(', ') } reference it and stop resolving.` : '' } Running deployments keep the copy they took.`)) return;
  actionError.value = null;
  try {
    await deleteEnvironmentEntity(selected.value!, workspace.value, kind, item.name);
    await load();
  } catch (e: any) {
    actionError.value = e?.message || `Failed to delete ${ item.name }`;
  }
}

// ── Create ──────────────────────────────────────────────────────────────────
const creating = ref<EnvironmentKind | null>(null);
const saving   = ref(false);

const emptySpec = (): EnvironmentSpecForm => ({
  name: '', description: '', env: [], secrets: [], mcp: [],
});
const emptyCompute = (): ComputeSpecForm => ({
  name: '', description: '', cpuRequest: '', cpuLimit: '', memoryRequest: '', memoryLimit: '',
});
const emptyEnv = (): EnvironmentForm => ({
  name: '', description: '', environmentSpec: '', computeSpec: '',
});

const specForm    = ref<EnvironmentSpecForm>(emptySpec());
const computeForm = ref<ComputeSpecForm>(emptyCompute());
const envForm     = ref<EnvironmentForm>(emptyEnv());

function openCreate(kind: EnvironmentKind) {
  actionError.value = null;
  specForm.value = emptySpec();
  computeForm.value = emptyCompute();
  envForm.value = emptyEnv();
  creating.value = kind;
}

const formName = computed(() => {
  switch (creating.value) {
    case 'environment-specs': return toEntityName(specForm.value.name);
    case 'compute-specs':     return toEntityName(computeForm.value.name);
    default:                  return toEntityName(envForm.value.name);
  }
});

const formProblem = computed(() => {
  switch (creating.value) {
    case 'environment-specs': return environmentSpecProblem(specForm.value);
    case 'compute-specs':     return computeSpecProblem(computeForm.value);
    default:                  return envForm.value.environmentSpec || envForm.value.computeSpec ? null : 'Pick an environment spec, a compute spec, or both.';
  }
});

const secretRef = (s: HelixSecret) => `${ s.workspace }/${ s.name }`;

async function save() {
  const kind = creating.value!;
  const name = formName.value;

  saving.value = true;
  actionError.value = null;
  try {
    const body = kind === 'environment-specs' ? buildEnvironmentSpec({ ...specForm.value, name }) : kind === 'compute-specs' ? buildComputeSpec({ ...computeForm.value, name }) : buildEnvironment({ ...envForm.value, name });

    await createEnvironmentEntity(selected.value!, workspace.value, kind, body);
    creating.value = null;
    tab.value = kind;
    await load();
  } catch (e: any) {
    actionError.value = e?.message || `Failed to create ${ name }`;
  } finally {
    saving.value = false;
  }
}

watch(() => `${ selected.value ? helixInstanceKey(selected.value) : '' }|${ workspace.value }`, () => {
  creating.value = null;
  void load();
}, { immediate: true });
</script>

<template>
  <main class="main-layout">
    <div class="outlet">
      <header class="page-header">
        <h1>Agent environments</h1>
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
            What an agent deployment runs with: variables, secrets such as a harness's API key, MCP server endpoints, and CPU and memory. Pick an environment when you deploy.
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
              @click="openCreate(tab)"
            >
              New {{ tab === 'environments' ? 'environment' : tab === 'environment-specs' ? 'environment spec' : 'compute spec' }}
            </button>
          </div>
        </div>

        <!-- ── Create ─────────────────────────────────────────────────── -->
        <div
          v-if="creating"
          class="panel mb-20"
        >
          <h3>New {{ creating === 'environments' ? 'environment' : creating === 'environment-specs' ? 'environment spec' : 'compute spec' }} in {{ workspace }}</h3>

          <template v-if="creating === 'environments'">
            <div class="form-grid mb-10">
              <LabeledInput
                v-model:value="envForm.name"
                label="Name"
                :required="true"
              />
              <LabeledInput
                v-model:value="envForm.description"
                label="Description"
              />
              <div>
                <label class="text-muted">Environment spec</label>
                <select v-model="envForm.environmentSpec">
                  <option value="">
                    None
                  </option>
                  <option
                    v-for="s in specs"
                    :key="entityRef(s)"
                    :value="entityRef(s)"
                  >
                    {{ s.name }}
                  </option>
                </select>
              </div>
              <div>
                <label class="text-muted">Compute spec</label>
                <select v-model="envForm.computeSpec">
                  <option value="">
                    None
                  </option>
                  <option
                    v-for="c in computes"
                    :key="entityRef(c)"
                    :value="entityRef(c)"
                  >
                    {{ c.name }} ({{ resourcesLabel(c.resources) }})
                  </option>
                </select>
              </div>
            </div>
          </template>

          <template v-else-if="creating === 'environment-specs'">
            <div class="form-grid mb-10">
              <LabeledInput
                v-model:value="specForm.name"
                label="Name"
                :required="true"
              />
              <LabeledInput
                v-model:value="specForm.description"
                label="Description"
              />
            </div>

            <h4>Secrets</h4>
            <p class="text-muted small">
              Set as environment variables in the sandbox. A Claude Code agent reads <code>ANTHROPIC_API_KEY</code>, a Codex agent <code>OPENAI_API_KEY</code>.
            </p>
            <div
              v-for="(r, i) in specForm.secrets"
              :key="`s${ i }`"
              class="row mb-5"
            >
              <input
                v-model="r.name"
                type="text"
                placeholder="ANTHROPIC_API_KEY"
                aria-label="Variable name"
              >
              <select
                v-model="r.secret"
                aria-label="Secret"
              >
                <option value="">
                  Pick a secret
                </option>
                <option
                  v-for="s in secrets"
                  :key="secretRef(s)"
                  :value="secretRef(s)"
                >
                  {{ s.name }}
                </option>
              </select>
              <button
                class="btn btn-sm role-link"
                type="button"
                @click="specForm.secrets.splice(i, 1)"
              >
                Remove
              </button>
            </div>
            <button
              class="btn btn-sm role-secondary mb-10"
              type="button"
              @click="specForm.secrets.push({ name: '', secret: '' })"
            >
              Add secret
            </button>
            <p
              v-if="!secrets.length"
              class="text-muted small"
            >
              No secrets in {{ workspace }} yet: create them under System › Secrets.
            </p>

            <h4>Variables</h4>
            <div
              v-for="(r, i) in specForm.env"
              :key="`e${ i }`"
              class="row mb-5"
            >
              <input
                v-model="r.name"
                type="text"
                placeholder="NAME"
                aria-label="Variable name"
              >
              <input
                v-model="r.value"
                type="text"
                placeholder="value"
                aria-label="Value"
              >
              <button
                class="btn btn-sm role-link"
                type="button"
                @click="specForm.env.splice(i, 1)"
              >
                Remove
              </button>
            </div>
            <button
              class="btn btn-sm role-secondary mb-10"
              type="button"
              @click="specForm.env.push({ name: '', value: '' })"
            >
              Add variable
            </button>

            <h4>MCP servers</h4>
            <p class="text-muted small">
              The endpoint for an MCP server the agent declares, matched by name. Its secret is set as a variable the server reads.
            </p>
            <div
              v-for="(r, i) in specForm.mcp"
              :key="`m${ i }`"
              class="row mb-5"
            >
              <input
                v-model="r.server"
                type="text"
                placeholder="server name"
                aria-label="Server name"
              >
              <input
                v-model="r.url"
                type="text"
                placeholder="https://mcp.example.com/mcp"
                aria-label="URL"
              >
              <input
                v-model="r.secretEnv"
                type="text"
                placeholder="TOKEN variable (optional)"
                aria-label="Secret variable"
              >
              <select
                v-model="r.secret"
                aria-label="Secret"
              >
                <option value="">
                  No secret
                </option>
                <option
                  v-for="s in secrets"
                  :key="secretRef(s)"
                  :value="secretRef(s)"
                >
                  {{ s.name }}
                </option>
              </select>
              <button
                class="btn btn-sm role-link"
                type="button"
                @click="specForm.mcp.splice(i, 1)"
              >
                Remove
              </button>
            </div>
            <button
              class="btn btn-sm role-secondary mb-10"
              type="button"
              @click="specForm.mcp.push({ server: '', url: '', secretEnv: '', secret: '' })"
            >
              Add MCP server
            </button>
          </template>

          <template v-else>
            <div class="form-grid mb-10">
              <LabeledInput
                v-model:value="computeForm.name"
                label="Name"
                :required="true"
              />
              <LabeledInput
                v-model:value="computeForm.description"
                label="Description"
              />
              <LabeledInput
                v-model:value="computeForm.cpuRequest"
                label="CPU request"
                placeholder="500m"
              />
              <LabeledInput
                v-model:value="computeForm.cpuLimit"
                label="CPU limit"
                placeholder="2"
              />
              <LabeledInput
                v-model:value="computeForm.memoryRequest"
                label="Memory request"
                placeholder="1Gi"
              />
              <LabeledInput
                v-model:value="computeForm.memoryLimit"
                label="Memory limit"
                placeholder="4Gi"
              />
            </div>
            <p class="text-muted small">
              Applies to docker and k8s deployments.
            </p>
          </template>

          <Banner
            v-if="formName && formProblem"
            color="warning"
          >
            {{ formProblem }}
          </Banner>
          <div class="form-actions">
            <button
              class="btn role-secondary"
              type="button"
              @click="creating = null"
            >
              Cancel
            </button>
            <button
              class="btn role-primary"
              type="button"
              :disabled="saving || !formName || !!formProblem"
              @click="save"
            >
              {{ saving ? 'Creating…' : 'Create' }}
            </button>
          </div>
        </div>

        <div class="tabs mb-10">
          <button
            v-for="t in TABS"
            :key="t[0]"
            type="button"
            :class="['tab', { active: tab === t[0] }]"
            @click="tab = t[0]"
          >
            {{ t[1] }}
          </button>
        </div>

        <Banner
          v-if="listError"
          color="error"
        >
          {{ listError }}
        </Banner>

        <!-- ── Environments ───────────────────────────────────────────── -->
        <template v-else-if="tab === 'environments'">
          <div
            v-if="!environments.length"
            class="panel-empty"
          >
            {{ loading ? 'Loading…' : `No environments in ${ workspace }.` }}
          </div>
          <table
            v-else
            class="table"
            aria-label="Environments"
          >
            <thead>
              <tr>
                <th>Name</th>
                <th>Environment spec</th>
                <th>Compute spec</th>
                <th>Created</th>
                <th />
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="e in environments"
                :key="e.name"
              >
                <td class="col-name">
                  {{ e.name }}
                  <div
                    v-if="e.description"
                    class="text-muted small"
                  >
                    {{ e.description }}
                  </div>
                </td>
                <td class="mono">
                  {{ specPartLabel(e.environment_spec) }}
                </td>
                <td class="mono">
                  {{ specPartLabel(e.compute_spec) }}
                </td>
                <td>{{ formatDate(e.created_at) }}</td>
                <td class="col-actions">
                  <button
                    class="btn btn-sm role-secondary"
                    type="button"
                    @click="remove('environments', e)"
                  >
                    Delete
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </template>

        <!-- ── Environment specs ──────────────────────────────────────── -->
        <template v-else-if="tab === 'environment-specs'">
          <div
            v-if="!specs.length"
            class="panel-empty"
          >
            {{ loading ? 'Loading…' : `No environment specs in ${ workspace }.` }}
          </div>
          <table
            v-else
            class="table"
            aria-label="Environment specs"
          >
            <thead>
              <tr>
                <th>Name</th>
                <th>Secrets</th>
                <th>Variables</th>
                <th>MCP servers</th>
                <th>Created</th>
                <th />
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="s in specs"
                :key="s.name"
              >
                <td class="col-name">
                  {{ s.name }}
                  <div
                    v-if="s.description"
                    class="text-muted small"
                  >
                    {{ s.description }}
                  </div>
                </td>
                <td class="mono">
                  <div
                    v-for="(target, k) in s.secrets || {}"
                    :key="k"
                  >
                    {{ k }} ← {{ target }}
                  </div>
                  <span v-if="!Object.keys(s.secrets || {}).length">—</span>
                </td>
                <td class="mono">
                  {{ Object.keys(s.env || {}).join(', ') || '—' }}
                </td>
                <td class="mono">
                  {{ Object.keys(s.mcp || {}).join(', ') || '—' }}
                </td>
                <td>{{ formatDate(s.created_at) }}</td>
                <td class="col-actions">
                  <button
                    class="btn btn-sm role-secondary"
                    type="button"
                    @click="remove('environment-specs', s)"
                  >
                    Delete
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </template>

        <!-- ── Compute specs ──────────────────────────────────────────── -->
        <template v-else>
          <div
            v-if="!computes.length"
            class="panel-empty"
          >
            {{ loading ? 'Loading…' : `No compute specs in ${ workspace }.` }}
          </div>
          <table
            v-else
            class="table"
            aria-label="Compute specs"
          >
            <thead>
              <tr>
                <th>Name</th>
                <th>Resources</th>
                <th>Created</th>
                <th />
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="c in computes"
                :key="c.name"
              >
                <td class="col-name">
                  {{ c.name }}
                  <div
                    v-if="c.description"
                    class="text-muted small"
                  >
                    {{ c.description }}
                  </div>
                </td>
                <td class="mono">
                  {{ resourcesLabel(c.resources) }}
                </td>
                <td>{{ formatDate(c.created_at) }}</td>
                <td class="col-actions">
                  <button
                    class="btn btn-sm role-secondary"
                    type="button"
                    @click="remove('compute-specs', c)"
                  >
                    Delete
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
  flex-shrink: 0;
}

.panel {
  background: var(--body-bg);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 16px;

  h3 { margin: 0 0 12px; font-size: 15px; font-weight: 600; }
  h4 { margin: 12px 0 4px; font-size: 14px; font-weight: 600; }
}

.form-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}

.row {
  display: flex;
  align-items: center;
  gap: 8px;

  > input, > select { flex: 1; }
}

.form-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.tabs {
  display: flex;
  gap: 4px;
  border-bottom: 1px solid var(--border);
}

.tab {
  background: none;
  border: none;
  border-bottom: 2px solid transparent;
  padding: 8px 16px;
  color: var(--muted);
  cursor: pointer;

  &.active {
    color: var(--body-text);
    border-bottom-color: var(--primary);
  }
}

.panel-empty {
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
