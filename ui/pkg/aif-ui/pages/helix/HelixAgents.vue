<script lang="ts" setup>
import { ref, computed, watch, getCurrentInstance } from 'vue';
import { Banner }       from '@components/Banner';
import { BadgeState }   from '@components/BadgeState';
import { LabeledInput } from '@components/Form/LabeledInput';
import HelixContextBar from '../../components/helix/HelixContextBar.vue';
import AgentCreatePanel from '../../components/helix/agents/AgentCreatePanel.vue';
import AgentClonePanel from '../../components/helix/agents/AgentClonePanel.vue';
import AgentChat from '../../components/helix/agents/AgentChat.vue';
import AgentLogs from '../../components/helix/agents/AgentLogs.vue';
import AgentDetails from '../../components/helix/agents/AgentDetails.vue';
import { helixInstanceKey } from '../../services/helix/helix-client';
import { listAll, toEntityName } from '../../services/helix/models';
import {
  listAgents, deleteAgent, agentSummary, type HelixAgent,
} from '../../services/helix/agents';
import { deleteEthosFileset } from '../../services/helix/agent-sources';
import {
  listDeployments, createDeployment, deleteDeployment, listDeploymentModes, isSettledDeployment, agentStatus, agentStatusColor,
  type AgentDeployment, type DeploymentMode,
} from '../../services/helix/agent-deployments';
import { useHelixInstance } from '../../composables/useHelixInstance';
import { useHelixWorkspace } from '../../composables/useHelixWorkspace';
import { useJobPolling } from '../../composables/useJobPolling';

const vm = getCurrentInstance()!.proxy as any;

const { selected } = useHelixInstance(vm.$store);
const { workspace } = useHelixWorkspace(selected);

const actionError = ref<string | null>(null);

function statusColor(status: string | undefined): string {
  switch (status) {
    case 'running': return 'bg-success';
    case 'failed':  return 'bg-error';
    default:        return 'bg-info';
  }
}

function formatDate(iso?: string): string {
  return iso ? new Date(iso).toLocaleString() : '—';
}

// ── Agents and deployments ──────────────────────────────────────────────────
const agents      = ref<HelixAgent[]>([]);
const modes       = ref<DeploymentMode[]>([]);
const agentsError = ref<string | null>(null);
const loading     = ref(false);

async function loadAgents() {
  const inst = selected.value;
  agents.value = [];
  if (!inst) return;
  loading.value = true;
  agentsError.value = null;
  try {
    agents.value = await listAll(p => listAgents(inst, workspace.value, p));
    modes.value = (await listDeploymentModes(inst, workspace.value)).filter(m => m.enabled);
  } catch (e: any) {
    agentsError.value = e?.message || 'Failed to list agents';
  } finally {
    loading.value = false;
  }
}

const deployPoll = useJobPolling<AgentDeployment[]>(
  () => listAll(p => listDeployments(selected.value!, workspace.value, p)),
  list => list.some(d => !isSettledDeployment(d.status)),
);
const deployments = computed(() => deployPoll.data.value || []);

function deploymentsOf(agent: string): AgentDeployment[] {
  return deployments.value.filter(d => d.agent === agent);
}

function restartDeployPoll() {
  deployPoll.stop();
  deployPoll.start();
}

async function removeAgent(a: HelixAgent) {
  const n = deploymentsOf(a.name).length;
  if (!confirm(`Delete agent ${ a.name }?${ n ? ` Its ${ n } deployment(s) keep running until you delete them.` : '' }`)) return;
  actionError.value = null;
  try {
    await deleteAgent(selected.value!, workspace.value, a.name);
    if (current.value?.name === a.name) showAgent(null);
    await loadAgents();
    // Helix keeps the agent's fileset; a new agent of the same name must not inherit it
    await deleteEthosFileset(selected.value!, workspace.value, a.name).catch((e: any) => {
      actionError.value = `Agent ${ a.name } is deleted, but its fileset ${ a.name }-ethos is not: ${ e?.message || e }`;
    });
  } catch (e: any) {
    actionError.value = e?.message || `Failed to delete ${ a.name }`;
  }
}

async function removeDeployment(d: AgentDeployment) {
  if (!confirm(`Delete deployment ${ d.name }? The running agent stops.`)) return;
  actionError.value = null;
  try {
    await deleteDeployment(selected.value!, workspace.value, d.name);
    restartDeployPoll();
  } catch (e: any) {
    actionError.value = e?.message || `Failed to delete ${ d.name }`;
  }
}

// ── New agent, clone ────────────────────────────────────────────────────────
const showCreate  = ref(false);
const cloneSource = ref<HelixAgent | null>(null);

function openCreate() {
  actionError.value = null;
  showAgent(null);
  cloneSource.value = null;
  showCreate.value = true;
}

function openClone(a: HelixAgent) {
  actionError.value = null;
  showAgent(null);
  showCreate.value = false;
  cloneSource.value = a;
}

async function onCreated(name: string) {
  showCreate.value = false;
  cloneSource.value = null;
  await loadAgents();
  showAgent(name);
}

// ── Agent detail ────────────────────────────────────────────────────────────
// The open agent and tab live in the query (?agent=…&tab=…), so a reload or a
// shared link lands on the same view
type Tab = 'deployments' | 'chat' | 'logs' | 'details';

const TABS: [Tab, string][] = [['deployments', 'Deployments'], ['chat', 'Chat'], ['logs', 'Logs'], ['details', 'Details']];

const current = computed(() => agents.value.find(a => a.name === vm.$route.query.agent) || null);
const tab = computed<Tab>(() => (TABS.some(t => t[0] === vm.$route.query.tab) ? vm.$route.query.tab : 'deployments'));

function showAgent(name: string | null, t: Tab = 'deployments') {
  const query = { ...vm.$route.query, agent: name || undefined, tab: name && t !== 'deployments' ? t : undefined };

  if (query.agent !== vm.$route.query.agent || query.tab !== vm.$route.query.tab) {
    vm.$router.replace({ query }).catch(() => undefined);
  }
  if (name) {
    showCreate.value = false;
    cloneSource.value = null;
  }
}

const chatTarget = ref('');
const logsTarget = ref('');

function openChat(d: AgentDeployment) {
  chatTarget.value = d.name;
  showAgent(d.agent, 'chat');
}

function openLogs(d: AgentDeployment) {
  logsTarget.value = d.name;
  showAgent(d.agent, 'logs');
}

const deployForm = ref({ name: '', mode: '', image: '' });
const deploying  = ref(false);

const deployMode = computed(() => modes.value.find(m => m.mode === deployForm.value.mode));
const canDeploy  = computed(() => !!deployForm.value.mode && (!deployMode.value?.requires_image || !!deployForm.value.image.trim()) && !deploying.value);

// Reuse an existing deployment's image: agents built into an image redeploy with it
watch(() => current.value?.name, (name) => {
  if (!name) return;
  const prev = deploymentsOf(name)[0];
  deployForm.value = {
    name:  '',
    mode:  prev?.deployment_mode || modes.value[0]?.mode || '',
    image: prev?.image || '',
  };
}, { immediate: true });

async function deploy() {
  deploying.value = true;
  actionError.value = null;
  try {
    await createDeployment(selected.value!, workspace.value, {
      agent:           current.value!.name,
      deployment_mode: deployForm.value.mode,
      ...(deployForm.value.name ? { name: toEntityName(deployForm.value.name) } : {}),
      ...(deployMode.value?.requires_image ? { image: deployForm.value.image.trim() } : {}),
    });
    restartDeployPoll();
  } catch (e: any) {
    actionError.value = e?.message || 'Failed to deploy';
  } finally {
    deploying.value = false;
  }
}

// A deep link keeps its agent on the first load; switching instance or
// workspace closes it
watch(() => `${ selected.value ? helixInstanceKey(selected.value) : '' }|${ workspace.value }`, (_key, prev) => {
  if (prev !== undefined) showAgent(null);
  showCreate.value = false;
  cloneSource.value = null;
  deployPoll.stop();
  deployPoll.data.value = null;
  void loadAgents();
  if (selected.value) deployPoll.start();
}, { immediate: true });
</script>

<template>
  <main class="main-layout">
    <div class="outlet">
      <header class="page-header">
        <h1>Agents</h1>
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
            NeMo Fabric agents (and older NeMo Agent Toolkit workflows) and their running deployments.
          </p>
          <div class="toolbar-actions">
            <button
              class="btn role-secondary"
              type="button"
              :disabled="loading"
              @click="loadAgents(); restartDeployPoll()"
            >
              <i :class="['icon', loading ? 'icon-spinner icon-spin' : 'icon-refresh']" /> Refresh
            </button>
            <button
              class="btn role-primary"
              type="button"
              @click="openCreate"
            >
              New agent
            </button>
          </div>
        </div>

        <Banner
          v-if="agentsError"
          color="error"
        >
          {{ agentsError }}
        </Banner>
        <div
          v-else-if="!agents.length"
          class="panel-empty"
        >
          {{ loading ? 'Loading agents…' : `No agents in workspace ${ workspace }.` }}
        </div>
        <table
          v-else
          class="table mb-20"
          aria-label="Agents"
        >
          <thead>
            <tr>
              <th>Name</th>
              <th>Status</th>
              <th>Harness</th>
              <th>Tools</th>
              <th>Model</th>
              <th>Deployments</th>
              <th>Created</th>
              <th />
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="a in agents"
              :key="a.name"
              :class="{ selected: current?.name === a.name }"
            >
              <td class="col-name">
                <a
                  href="#"
                  @click.prevent="showAgent(a.name)"
                >{{ a.name }}</a>
                <div
                  v-if="a.description"
                  class="text-muted small"
                >
                  {{ a.description }}
                </div>
              </td>
              <td>
                <BadgeState
                  :color="agentStatusColor(agentStatus(deploymentsOf(a.name)))"
                  :label="agentStatus(deploymentsOf(a.name))"
                />
              </td>
              <td class="mono">
                {{ agentSummary(a).kind || a.config_format || '—' }}
              </td>
              <td>{{ agentSummary(a).tools.join(', ') || '—' }}</td>
              <td class="mono">
                {{ agentSummary(a).models.join(', ') || '—' }}
              </td>
              <td>
                {{ deploymentsOf(a.name).filter(d => d.status === 'running').length }} running
                <span class="text-muted">/ {{ deploymentsOf(a.name).length }}</span>
              </td>
              <td>{{ formatDate(a.created_at) }}</td>
              <td class="col-actions">
                <button
                  class="btn btn-sm role-secondary"
                  type="button"
                  @click="openClone(a)"
                >
                  Clone
                </button>
                <button
                  class="btn btn-sm role-secondary ml-5"
                  type="button"
                  @click="removeAgent(a)"
                >
                  Delete
                </button>
              </td>
            </tr>
          </tbody>
        </table>

        <AgentCreatePanel
          v-if="showCreate && selected"
          :inst="selected"
          :workspace="workspace"
          @created="onCreated"
          @cancel="showCreate = false"
        />
        <AgentClonePanel
          v-if="cloneSource && selected"
          :key="cloneSource.name"
          :inst="selected"
          :workspace="workspace"
          :agent="cloneSource"
          @created="onCreated"
          @cancel="cloneSource = null"
        />

        <!-- ── Agent detail ─────────────────────────────────────────────── -->
        <div
          v-if="current && selected"
          class="panel mb-20"
        >
          <div class="toolbar mb-10">
            <h3>
              {{ current.name }}
              <BadgeState
                class="ml-10"
                :color="agentStatusColor(agentStatus(deploymentsOf(current.name)))"
                :label="agentStatus(deploymentsOf(current.name))"
              />
            </h3>
            <button
              class="btn btn-sm role-link"
              type="button"
              @click="showAgent(null)"
            >
              Close
            </button>
          </div>

          <div class="tabs mb-20">
            <button
              v-for="t in TABS"
              :key="t[0]"
              type="button"
              :class="['tab', { active: tab === t[0] }]"
              @click="showAgent(current.name, t[0])"
            >
              {{ t[1] }}
            </button>
          </div>

          <template v-if="tab === 'deployments'">
            <div
              v-if="!deploymentsOf(current.name).length"
              class="panel-empty"
            >
              Not deployed.
            </div>
            <table
              v-else
              class="table mb-10"
              aria-label="Deployments"
            >
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Mode</th>
                  <th>Status</th>
                  <th>Image</th>
                  <th>Created</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="d in deploymentsOf(current.name)"
                  :key="d.name"
                >
                  <td class="mono">
                    {{ d.name }}
                  </td>
                  <td>{{ d.deployment_mode || '—' }}</td>
                  <td>
                    <BadgeState
                      :color="statusColor(d.status)"
                      :label="d.status"
                    />
                    <div
                      v-if="d.error"
                      class="text-error small"
                    >
                      {{ d.error }}
                    </div>
                  </td>
                  <td class="mono">
                    {{ d.image || '—' }}
                  </td>
                  <td>{{ formatDate(d.created_at) }}</td>
                  <td class="col-actions">
                    <button
                      class="btn btn-sm role-primary"
                      type="button"
                      :disabled="d.status !== 'running'"
                      @click="openChat(d)"
                    >
                      Chat
                    </button>
                    <button
                      class="btn btn-sm role-secondary ml-5"
                      type="button"
                      @click="openLogs(d)"
                    >
                      Logs
                    </button>
                    <button
                      class="btn btn-sm role-secondary ml-5"
                      type="button"
                      :disabled="d.status === 'deleting'"
                      @click="removeDeployment(d)"
                    >
                      Delete
                    </button>
                  </td>
                </tr>
              </tbody>
            </table>

            <h4>New deployment</h4>
            <div class="deploy-row">
              <div>
                <label class="text-muted">Mode</label>
                <select v-model="deployForm.mode">
                  <option
                    v-for="m in modes"
                    :key="m.mode"
                    :value="m.mode"
                  >
                    {{ m.mode }}
                  </option>
                </select>
              </div>
              <LabeledInput
                v-if="deployMode?.requires_image"
                v-model:value="deployForm.image"
                label="Image"
                placeholder="registry/agent:tag"
              />
              <LabeledInput
                v-model:value="deployForm.name"
                label="Deployment name"
                placeholder="Generated when empty"
              />
              <button
                class="btn role-primary"
                type="button"
                :disabled="!canDeploy"
                @click="deploy"
              >
                {{ deploying ? 'Deploying…' : 'Deploy' }}
              </button>
            </div>
          </template>

          <AgentChat
            v-else-if="tab === 'chat'"
            v-model:deployment="chatTarget"
            :inst="selected"
            :workspace="workspace"
            :deployments="deploymentsOf(current.name)"
          />

          <AgentLogs
            v-else-if="tab === 'logs'"
            v-model:deployment="logsTarget"
            :inst="selected"
            :workspace="workspace"
            :deployments="deploymentsOf(current.name)"
          />

          <AgentDetails
            v-else
            :inst="selected"
            :workspace="workspace"
            :agent="current"
          />
        </div>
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

  p, h3 { margin: 0; }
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
  h4 { margin: 12px 0 8px; font-size: 14px; font-weight: 600; }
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

.deploy-row {
  display: flex;
  align-items: flex-end;
  gap: 12px;

  > * { flex: 1; }
  > .btn { flex: 0 0 auto; }
  label { margin: 0; }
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
  tr.selected td { background: var(--accent-btn); }
}

.col-name { font-weight: 600; }
.col-actions { text-align: right; white-space: nowrap; }
.mono { font-family: monospace; font-size: 13px; }
.small { font-size: 13px; }
</style>
