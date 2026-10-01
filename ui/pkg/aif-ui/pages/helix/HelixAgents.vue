<script lang="ts" setup>
import { ref, computed, watch, nextTick, onUnmounted, getCurrentInstance } from 'vue';
import YamlEditor from '@shell/components/YamlEditor';
import { Banner }       from '@components/Banner';
import { BadgeState }   from '@components/BadgeState';
import { LabeledInput } from '@components/Form/LabeledInput';
import HelixContextBar from '../../components/helix/HelixContextBar.vue';
import { helixInstanceKey } from '../../services/helix/helix-client';
import {
  listAll, listModels, toEntityName, type ChatMessage, type HelixModel,
} from '../../services/helix/models';
import {
  listAgents, createAgent, deleteAgent, listDeployments, createDeployment, deleteDeployment, listDeploymentModes,
  deploymentLogs, followDeploymentLogs, chatWithDeployment, isSettledDeployment, agentSummary, buildFabricConfig, fabricConfigProblem,
  AGENT_HARNESSES, FABRIC_FORMAT,
  type AgentForm, type HelixAgent, type AgentDeployment, type DeploymentMode, type DeploymentLogLine,
} from '../../services/helix/agents';
import {
  SANDBOX_POLICIES, DEFAULT_POLICY, POLICY_BINARIES, POLICY_FILE, RULE_ACCESS, buildCustomPolicy, ruleProblem, saveAgentPolicy, ethosFileset,
  type PolicyRule, type SandboxPolicy,
} from '../../services/helix/agent-policies';
import { downloadFilesetFile } from '../../services/helix/files';
import yaml from 'js-yaml';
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
    if (current.value?.name === a.name) current.value = null;
    await loadAgents();
  } catch (e: any) {
    actionError.value = e?.message || `Failed to delete ${ a.name }`;
  }
}

async function removeDeployment(d: AgentDeployment) {
  if (!confirm(`Delete deployment ${ d.name }? The running agent stops.`)) return;
  actionError.value = null;
  try {
    await deleteDeployment(selected.value!, workspace.value, d.name);
    if (chatTarget.value === d.name) closeChat();
    if (logsTarget.value === d.name) closeLogs();
    restartDeployPoll();
  } catch (e: any) {
    actionError.value = e?.message || `Failed to delete ${ d.name }`;
  }
}

// ── New agent ───────────────────────────────────────────────────────────────
// The guided form builds a Fabric agent spec; Advanced shows it as editable
// YAML, which then becomes what is saved. The sandbox policy is saved as
// policy.yaml in the agent's ethos fileset, which Helix applies on deploy.
const emptyForm = (): AgentForm => ({
  name: '', description: '', harness: 'deepagents', model: '', temperature: 0, instructions: '',
});

const showCreate = ref(false);
const form       = ref<AgentForm>(emptyForm());
const models     = ref<HelixModel[]>([]);
const advanced   = ref(false);
const newConfig  = ref<Record<string, unknown>>({});
const editorKey  = ref(0);
const saving     = ref(false);

const modelId = (m: HelixModel) => `${ m.workspace }/${ m.name }`;
const harness = computed(() => AGENT_HARNESSES.find(h => h.value === form.value.harness));

// Policy: a pre-baked one, custom rules, or (policyAsYaml) hand-edited YAML
const policyChoice = ref(DEFAULT_POLICY);
const rules        = ref<PolicyRule[]>([]);
const policyAsYaml = ref(false);
const policyDoc    = ref<SandboxPolicy>({});
const policyKey    = ref(0);

const preset = computed(() => SANDBOX_POLICIES.find(p => p.key === policyChoice.value));

const policy = computed<SandboxPolicy>(() => {
  if (policyAsYaml.value) return policyDoc.value;

  return preset.value ? preset.value.policy : buildCustomPolicy(rules.value);
});

const policyProblem = computed(() => {
  if (policyAsYaml.value || preset.value) return null;
  if (!rules.value.length) return 'Add at least one rule, or pick a pre-baked policy.';

  return rules.value.map(ruleProblem).find(Boolean) || null;
});

function addRule() {
  rules.value.push({
    host: '', port: 443, access: 'any', binaries: ['python'],
  });
}

function togglePolicyYaml() {
  if (policyAsYaml.value) {
    if (!confirm('Go back to the policy picker? Your YAML edits are discarded.')) return;
    policyAsYaml.value = false;

    return;
  }
  policyDoc.value = JSON.parse(JSON.stringify(policy.value));
  policyKey.value++;
  policyAsYaml.value = true;
}

async function openCreate() {
  actionError.value = null;
  showCreate.value = true;
  current.value = null;
  advanced.value = false;
  form.value = emptyForm();
  policyChoice.value = DEFAULT_POLICY;
  rules.value = [];
  policyAsYaml.value = false;
  try {
    models.value = await listAll(p => listModels(selected.value!, workspace.value, p));
    form.value.model = models.value[0] ? modelId(models.value[0]) : '';
  } catch (e: any) {
    models.value = [];
    actionError.value = e?.message || 'Failed to list models';
  }
}

function toggleAdvanced() {
  if (advanced.value) {
    if (!confirm('Go back to the form? Your YAML edits are discarded.')) return;
    advanced.value = false;

    return;
  }
  newConfig.value = buildFabricConfig({ ...form.value, name: toEntityName(form.value.name) });
  editorKey.value++;
  advanced.value = true;
}

const canSave = computed(() => !!toEntityName(form.value.name) && !saving.value && !policyProblem.value &&
  (advanced.value || (!!form.value.model && !harness.value?.unavailable)));

async function saveAgent() {
  const inst = selected.value!;
  const ws = workspace.value;
  const name = toEntityName(form.value.name);
  // The Name field wins over the YAML's name: Helix keys the agent by it
  const config = advanced.value ? { ...newConfig.value, name } : buildFabricConfig({ ...form.value, name });
  const problem = fabricConfigProblem(config);

  if (problem) {
    actionError.value = problem;

    return;
  }
  saving.value = true;
  actionError.value = null;
  try {
    const a = await createAgent(inst, ws, {
      name,
      config,
      config_format: FABRIC_FORMAT,
      ...(form.value.description.trim() ? { description: form.value.description.trim() } : {}),
    });

    // Always written, even for the default, so a policy.yaml left in an old
    // fileset of the same name can't apply
    try {
      await saveAgentPolicy(inst, ws, name, policy.value);
    } catch (e: any) {
      await deleteAgent(inst, ws, name).catch(() => undefined);
      throw new Error(`The agent was not created: saving its sandbox policy failed (${ e?.message || e }).`);
    }
    showCreate.value = false;
    await loadAgents();
    openAgent(agents.value.find(x => x.name === a.name) || a);
  } catch (e: any) {
    actionError.value = e?.message || 'Failed to create the agent';
  } finally {
    saving.value = false;
  }
}

// ── Agent detail ────────────────────────────────────────────────────────────
const current    = ref<HelixAgent | null>(null);
const deployForm = ref({ name: '', mode: '', image: '' });
// The agent's policy.yaml: undefined while loading, null when it has none
const currentPolicy = ref<SandboxPolicy | null | undefined>(undefined);
const deploying  = ref(false);

const deployMode = computed(() => modes.value.find(m => m.mode === deployForm.value.mode));
const canDeploy  = computed(() => !!deployForm.value.mode && (!deployMode.value?.requires_image || !!deployForm.value.image.trim()) && !deploying.value);

function openAgent(a: HelixAgent) {
  showCreate.value = false;
  current.value = a;
  // Reuse an existing deployment's image: agents built into an image redeploy with it
  const prev = deploymentsOf(a.name)[0];
  deployForm.value = {
    name:  '',
    mode:  prev?.deployment_mode || modes.value[0]?.mode || '',
    image: prev?.image || '',
  };
  editorKey.value++;
  void loadPolicy(a);
}

async function loadPolicy(a: HelixAgent) {
  currentPolicy.value = undefined;
  if (a.config_format !== FABRIC_FORMAT) {
    currentPolicy.value = null;

    return;
  }
  try {
    const blob = await downloadFilesetFile(selected.value!, { workspace: workspace.value, fileset: ethosFileset(a.name) }, POLICY_FILE);
    const doc = yaml.load(await blob.text()) as SandboxPolicy;

    if (current.value?.name === a.name) currentPolicy.value = doc;
  } catch {
    // No ethos fileset or no policy.yaml: Helix generates the default
    if (current.value?.name === a.name) currentPolicy.value = null;
  }
}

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

// ── Chat ────────────────────────────────────────────────────────────────────
const chatTarget = ref<string | null>(null);
const messages   = ref<ChatMessage[]>([]);
const input      = ref('');
const chatting   = ref(false);
const chatError  = ref<string | null>(null);
const started    = ref<number | null>(null);
const now        = ref(Date.now());
const lastTook   = ref<number | null>(null);
const transcript = ref<HTMLElement | null>(null);
let chatAbort: AbortController | null = null;
let ticker: ReturnType<typeof setInterval> | null = null;

const waited = computed(() => (started.value ? Math.floor((now.value - started.value) / 1000) : 0));

function openChat(d: AgentDeployment) {
  closeChat();
  chatTarget.value = d.name;
}

function closeChat() {
  chatAbort?.abort();
  chatTarget.value = null;
  messages.value = [];
  chatError.value = null;
  lastTook.value = null;
}

function scrollDown() {
  void nextTick(() => {
    if (transcript.value) transcript.value.scrollTop = transcript.value.scrollHeight;
  });
}

async function send() {
  const text = input.value.trim();
  if (!text || !chatTarget.value || chatting.value) return;
  chatError.value = null;
  messages.value.push({ role: 'user', content: text });
  input.value = '';
  const history = [...messages.value];
  messages.value.push({ role: 'assistant', content: '' });
  const idx = messages.value.length - 1;
  chatting.value = true;
  chatAbort = new AbortController();
  started.value = Date.now();
  now.value = started.value;
  ticker = setInterval(() => {
    now.value = Date.now();
  }, 1000);
  scrollDown();
  try {
    await chatWithDeployment(selected.value!, workspace.value, chatTarget.value, history, {}, (delta) => {
      messages.value[idx].content += delta;
      scrollDown();
    }, chatAbort.signal);
  } catch (e: any) {
    if (e?.name !== 'AbortError') chatError.value = e?.message || 'Chat failed';
  } finally {
    lastTook.value = (Date.now() - (started.value || Date.now())) / 1000;
    if (ticker) clearInterval(ticker);
    ticker = null;
    started.value = null;
    chatting.value = false;
    chatAbort = null;
    if (!messages.value[idx]?.content) messages.value.splice(idx, 1);
  }
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    void send();
  }
}

// ── Logs ────────────────────────────────────────────────────────────────────
const logsTarget = ref<string | null>(null);
const logLines   = ref<DeploymentLogLine[]>([]);
const logsInfo   = ref<string | null>(null);
const following  = ref(false);
const logBox     = ref<HTMLElement | null>(null);
let logsAbort: AbortController | null = null;

const MAX_LOG_LINES = 2000;

function scrollLogs() {
  void nextTick(() => {
    if (logBox.value) logBox.value.scrollTop = logBox.value.scrollHeight;
  });
}

async function openLogs(d: AgentDeployment) {
  closeLogs();
  logsTarget.value = d.name;
  const inst = selected.value!;
  const ws = workspace.value;
  let offset: number | undefined;
  try {
    const tail = await deploymentLogs(inst, ws, d.name);
    logLines.value = tail.data || [];
    offset = tail.next_offset;
    scrollLogs();
  } catch (e: any) {
    // 404 until the agent writes its first line; the stream picks it up then
    logsInfo.value = e?.message || 'No logs yet';
  }
  if (logsTarget.value !== d.name) return;
  logsAbort = new AbortController();
  following.value = true;
  followDeploymentLogs(inst, ws, d.name, offset, (line) => {
    logsInfo.value = null;
    logLines.value.push(line);
    if (logLines.value.length > MAX_LOG_LINES) logLines.value.splice(0, logLines.value.length - MAX_LOG_LINES);
    scrollLogs();
  }, logsAbort.signal).catch((e: any) => {
    if (e?.name !== 'AbortError' && !logLines.value.length) logsInfo.value = e?.message || 'Log stream unavailable';
  }).finally(() => {
    following.value = false;
  });
}

function closeLogs() {
  logsAbort?.abort();
  logsAbort = null;
  logsTarget.value = null;
  logLines.value = [];
  logsInfo.value = null;
}

watch(() => `${ selected.value ? helixInstanceKey(selected.value) : '' }|${ workspace.value }`, () => {
  closeChat();
  closeLogs();
  current.value = null;
  showCreate.value = false;
  deployPoll.stop();
  deployPoll.data.value = null;
  void loadAgents();
  if (selected.value) deployPoll.start();
}, { immediate: true });

onUnmounted(() => {
  closeChat();
  closeLogs();
  if (ticker) clearInterval(ticker);
});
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
                  @click.prevent="openAgent(a)"
                >{{ a.name }}</a>
                <div
                  v-if="a.description"
                  class="text-muted small"
                >
                  {{ a.description }}
                </div>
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
                  @click="removeAgent(a)"
                >
                  Delete
                </button>
              </td>
            </tr>
          </tbody>
        </table>

        <!-- ── New agent ────────────────────────────────────────────────── -->
        <div
          v-if="showCreate"
          class="panel mb-20"
        >
          <div class="toolbar mb-10">
            <h3>New agent</h3>
            <button
              class="btn btn-sm role-link"
              type="button"
              @click="toggleAdvanced"
            >
              {{ advanced ? 'Back to the form' : 'Advanced: edit the YAML' }}
            </button>
          </div>
          <div class="form-grid mb-10">
            <LabeledInput
              v-model:value="form.name"
              label="Name"
            />
            <LabeledInput
              v-model:value="form.description"
              label="Description"
            />
          </div>

          <template v-if="!advanced">
            <div class="form-grid mb-10">
              <div>
                <label class="text-muted">Harness</label>
                <select v-model="form.harness">
                  <option
                    v-for="h in AGENT_HARNESSES"
                    :key="h.value"
                    :value="h.value"
                    :disabled="!!h.unavailable"
                  >
                    {{ h.label }}{{ h.unavailable ? ' (not available yet)' : '' }}
                  </option>
                </select>
                <div class="text-muted small mt-5">
                  {{ harness?.description }}
                </div>
              </div>
              <div>
                <label class="text-muted">Model</label>
                <select
                  v-model="form.model"
                  :disabled="!models.length"
                >
                  <option
                    v-if="!models.length"
                    value=""
                  >
                    No models in {{ workspace }}
                  </option>
                  <option
                    v-for="m in models"
                    :key="modelId(m)"
                    :value="modelId(m)"
                  >
                    {{ m.name }}
                  </option>
                </select>
                <div class="text-muted small mt-5">
                  Called through the Helix inference gateway.
                </div>
              </div>
            </div>
            <div
              v-if="AGENT_HARNESSES.some(h => h.unavailable)"
              class="text-muted small mb-10"
            >
              <div
                v-for="h in AGENT_HARNESSES.filter(x => x.unavailable)"
                :key="h.value"
              >
                {{ h.label }}: {{ h.unavailable }}
              </div>
            </div>

            <div class="form-grid mb-10">
              <div>
                <label class="text-muted">Temperature: {{ form.temperature }}</label>
                <input
                  v-model.number="form.temperature"
                  type="range"
                  min="0"
                  max="1"
                  step="0.1"
                  aria-label="Temperature"
                >
                <div class="text-muted small">
                  0 keeps tool use predictable; raise it for more varied answers.
                </div>
              </div>
            </div>

            <label class="text-muted">System instructions (optional)</label>
            <textarea
              v-model="form.instructions"
              rows="3"
              placeholder="For example: you triage support emails. Answer with a category and one sentence of reasoning."
            />
            <div class="text-muted small mt-5">
              Replaces the harness's default system prompt.
            </div>
          </template>

          <template v-else>
            <label class="text-muted">Agent config (YAML, {{ FABRIC_FORMAT }})</label>
            <YamlEditor
              :key="editorKey"
              v-model:value="newConfig"
              :as-object="true"
              class="config-editor"
            />
            <div class="text-muted small mt-5">
              The agent's name comes from the Name field.
            </div>
          </template>

          <!-- ── Sandbox policy ────────────────────────────────────────── -->
          <div class="toolbar mt-20 mb-10">
            <h4>Sandbox policy</h4>
            <button
              class="btn btn-sm role-link"
              type="button"
              @click="togglePolicyYaml"
            >
              {{ policyAsYaml ? 'Back to the policy picker' : 'Edit the policy YAML' }}
            </button>
          </div>
          <p class="text-muted small mb-10">
            What the agent's sandbox may reach on the network. Everything else is blocked. Applies to every deployment of the agent that runs on OpenShell.
          </p>

          <template v-if="!policyAsYaml">
            <div class="form-grid mb-10">
              <div>
                <label class="text-muted">Policy</label>
                <select v-model="policyChoice">
                  <option
                    v-for="p in SANDBOX_POLICIES"
                    :key="p.key"
                    :value="p.key"
                  >
                    {{ p.label }}
                  </option>
                  <option value="custom">
                    Custom rules
                  </option>
                </select>
                <div class="text-muted small mt-5">
                  {{ preset ? preset.description : 'Allow the hosts you list, for the programs you pick. The model gateway is always reachable.' }}
                </div>
              </div>
            </div>

            <template v-if="!preset">
              <table
                v-if="rules.length"
                class="table mb-10"
                aria-label="Policy rules"
              >
                <thead>
                  <tr>
                    <th>Host</th>
                    <th>Port</th>
                    <th>Access</th>
                    <th>Programs</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  <tr
                    v-for="(r, i) in rules"
                    :key="i"
                  >
                    <td>
                      <input
                        v-model="r.host"
                        type="text"
                        placeholder="api.example.com"
                        aria-label="Host"
                      >
                      <div
                        v-if="r.host && ruleProblem(r)"
                        class="text-error small"
                      >
                        {{ ruleProblem(r) }}
                      </div>
                    </td>
                    <td class="col-port">
                      <input
                        v-model.number="r.port"
                        type="number"
                        min="1"
                        max="65535"
                        aria-label="Port"
                      >
                    </td>
                    <td>
                      <select
                        v-model="r.access"
                        aria-label="Access"
                      >
                        <option
                          v-for="o in RULE_ACCESS"
                          :key="o.value"
                          :value="o.value"
                        >
                          {{ o.label }}
                        </option>
                      </select>
                    </td>
                    <td>
                      <label
                        v-for="b in POLICY_BINARIES"
                        :key="b.key"
                        class="tool"
                      >
                        <input
                          v-model="r.binaries"
                          type="checkbox"
                          :value="b.key"
                        >
                        <span>{{ b.label }}</span>
                      </label>
                    </td>
                    <td class="col-actions">
                      <button
                        class="btn btn-sm role-secondary"
                        type="button"
                        @click="rules.splice(i, 1)"
                      >
                        Remove
                      </button>
                    </td>
                  </tr>
                </tbody>
              </table>
              <button
                class="btn btn-sm role-secondary mb-10"
                type="button"
                @click="addRule"
              >
                Add rule
              </button>
              <div class="text-muted small mb-10">
                "Any traffic" passes the connection through untouched. The HTTP options inspect HTTPS requests so they can block methods; the program must then trust the sandbox's certificate authority, which Python and curl do.
              </div>
            </template>
          </template>

          <template v-else>
            <YamlEditor
              :key="policyKey"
              v-model:value="policyDoc"
              :as-object="true"
              class="config-editor"
            />
            <div class="text-muted small mt-5">
              An OpenShell policy. It must be complete, including filesystem_policy.
            </div>
          </template>

          <Banner
            v-if="policyProblem"
            color="warning"
          >
            {{ policyProblem }}
          </Banner>

          <div class="form-actions mt-10">
            <button
              class="btn role-secondary"
              type="button"
              @click="showCreate = false"
            >
              Cancel
            </button>
            <button
              class="btn role-primary"
              type="button"
              :disabled="!canSave"
              @click="saveAgent"
            >
              {{ saving ? 'Creating…' : 'Create' }}
            </button>
          </div>
        </div>

        <!-- ── Agent detail ─────────────────────────────────────────────── -->
        <template v-if="current">
          <div class="panel mb-20">
            <div class="toolbar mb-10">
              <h3>{{ current.name }}</h3>
              <button
                class="btn btn-sm role-link"
                type="button"
                @click="current = null"
              >
                Close
              </button>
            </div>

            <h4>Deployments</h4>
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
                      @click="removeDeployment(d)"
                    >
                      Delete
                    </button>
                  </td>
                </tr>
              </tbody>
            </table>

            <div class="deploy-row mb-20">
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

            <h4>Config</h4>
            <YamlEditor
              :key="editorKey"
              :value="current.config"
              :as-object="true"
              editor-mode="VIEW_CODE"
              class="config-editor"
            />

            <template v-if="current.config_format === FABRIC_FORMAT">
              <h4>Sandbox policy</h4>
              <div
                v-if="currentPolicy === undefined"
                class="text-muted"
              >
                Loading…
              </div>
              <div
                v-else-if="currentPolicy === null"
                class="text-muted"
              >
                No {{ POLICY_FILE }} in fileset {{ ethosFileset(current.name) }}: deployments get Helix's default, which allows only the model gateway.
              </div>
              <template v-else>
                <div class="text-muted small mb-5">
                  From {{ ethosFileset(current.name) }}/{{ POLICY_FILE }}. Changes apply to new deployments.
                </div>
                <YamlEditor
                  :key="`policy-${ editorKey }`"
                  :value="currentPolicy"
                  :as-object="true"
                  editor-mode="VIEW_CODE"
                  class="config-editor"
                />
              </template>
            </template>
          </div>

          <div
            v-if="chatTarget"
            class="panel mb-20"
          >
            <div class="toolbar mb-10">
              <h3>Chat with <span class="mono">{{ chatTarget }}</span></h3>
              <button
                class="btn btn-sm role-link"
                type="button"
                @click="closeChat"
              >
                Close
              </button>
            </div>
            <div
              ref="transcript"
              class="transcript"
            >
              <div
                v-if="!messages.length"
                class="panel-empty"
              >
                Agents call tools and the model several times per answer; on CPU a reply can take minutes.
              </div>
              <div
                v-for="(m, i) in messages"
                :key="i"
                :class="['message', m.role]"
              >
                <div class="role">
                  {{ m.role === 'user' ? 'You' : chatTarget }}
                </div>
                <div class="content">
                  <template v-if="m.content">
                    {{ m.content }}
                  </template>
                  <span
                    v-else-if="chatting && i === messages.length - 1"
                    class="text-muted"
                  ><i class="icon icon-spinner icon-spin" /> Working… {{ waited }} s</span>
                </div>
              </div>
            </div>
            <Banner
              v-if="chatError"
              color="error"
            >
              {{ chatError }}
            </Banner>
            <div
              v-if="lastTook !== null && !chatting"
              class="text-muted small"
            >
              {{ lastTook.toFixed(1) }} s
            </div>
            <div class="composer mt-10">
              <textarea
                v-model="input"
                rows="2"
                placeholder="Message (Enter to send)"
                @keydown="onKeydown"
              />
              <div class="form-actions mt-10">
                <button
                  v-if="chatting"
                  class="btn role-secondary"
                  type="button"
                  @click="chatAbort?.abort()"
                >
                  Stop
                </button>
                <button
                  v-else
                  class="btn role-primary"
                  type="button"
                  :disabled="!input.trim()"
                  @click="send"
                >
                  Send
                </button>
              </div>
            </div>
          </div>

          <div
            v-if="logsTarget"
            class="panel"
          >
            <div class="toolbar mb-10">
              <h3>
                Logs of <span class="mono">{{ logsTarget }}</span>
                <span
                  v-if="following"
                  class="text-muted small"
                > · following</span>
              </h3>
              <button
                class="btn btn-sm role-link"
                type="button"
                @click="closeLogs"
              >
                Close
              </button>
            </div>
            <pre
              v-if="logLines.length"
              ref="logBox"
              class="logs"
            ><template
              v-for="(l, i) in logLines"
              :key="i"
            >{{ l.timestamp ? `${ l.timestamp } ` : '' }}{{ l.message }}
</template></pre>
            <div
              v-else
              class="panel-empty"
            >
              {{ logsInfo || 'Waiting for log lines…' }}
            </div>
          </div>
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

.form-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;

  .span-2 { grid-column: span 2; }
}

.deploy-row {
  display: flex;
  align-items: flex-end;
  gap: 12px;

  > * { flex: 1; }
  > .btn { flex: 0 0 auto; }
  label { margin: 0; }
}

.form-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.config-editor { min-height: 260px; }

.col-port { width: 100px; }

.tool-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.tool {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin: 0;
  cursor: pointer;

  input { margin-top: 3px; }
  .tool-desc { display: block; }
}

.transcript {
  max-height: 50vh;
  min-height: 160px;
  overflow-y: auto;
}

.message {
  padding: 10px 12px;
  border-radius: 6px;
  margin-bottom: 8px;

  &.user { background: var(--accent-btn); }

  .role { font-size: 12px; color: var(--muted); margin-bottom: 4px; }
  .content { white-space: pre-wrap; word-break: break-word; }
}

.composer textarea { width: 100%; resize: vertical; }

.logs {
  max-height: 400px;
  overflow: auto;
  font-size: 12px;
  white-space: pre-wrap;
  margin: 0;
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
