<script lang="ts" setup>
// New agent, from one of five sources. Form builds a nemo-agents-spec-v1
// config (Advanced shows it as editable YAML, which then becomes what is
// saved); Upload folder, GitHub and Sample bring their own. Fabric agents get
// an `{agent}-ethos` fileset holding their files and the sandbox policy
// (policy.yaml), which Helix applies on deploy. From traces registers a
// config-less agent under a name seen in Intake.
import { ref, computed, onMounted, watch } from 'vue';
import YamlEditor from '@shell/components/YamlEditor';
import { Banner }       from '@components/Banner';
import { LabeledInput } from '@components/Form/LabeledInput';
import type { HelixInstance } from '../../../services/helix/helix-client';
import {
  listAll, listModels, toEntityName, type HelixModel,
} from '../../../services/helix/models';
import { listSecrets, formatBytes, type HelixSecret } from '../../../services/helix/system';
import {
  buildFabricConfig, fabricConfigProblem, mcpRowProblem, agentSummary, AGENT_HARNESSES, MCP_TRANSPORTS, FABRIC_FORMAT, type AgentForm,
} from '../../../services/helix/agents';
import {
  SANDBOX_POLICIES, DEFAULT_POLICY, POLICY_BINARIES, POLICY_FILE, RULE_ACCESS, buildCustomPolicy, ruleProblem, policyFile,
  type PolicyRule, type SandboxPolicy,
} from '../../../services/helix/agent-policies';
import {
  createAgentWithFileset, createAgentFromGitHub, createTraceAgent, readAgentFolder, unregisteredTraceAgents,
  parseGitHubRef, gitHubAgentName, gitHubLabel, sampleAgentConfig, sampleAgentFiles, sampleAgentName, agentSlug,
  SAMPLE_AGENTS, UPLOAD_LIMITS, OrphanFilesetError, type AgentFolder,
} from '../../../services/helix/agent-sources';

const props = defineProps<{ inst: HelixInstance; workspace: string }>();
const emit = defineEmits<{ created: [name: string]; cancel: [] }>();

type Source = 'form' | 'upload' | 'github' | 'sample' | 'traces';

const SOURCES: [Source, string][] = [['form', 'Form'], ['upload', 'Upload folder'], ['github', 'GitHub'], ['sample', 'Sample'], ['traces', 'From traces']];

const source = ref<Source>('form');
const error  = ref<string | null>(null);

const emptyForm = (): AgentForm => ({
  name: '', description: '', harness: 'deepagents', model: '', vendorModel: '', temperature: 0, instructions: '', mcpServers: [], blockedTools: '', maxTurns: '', timeoutSeconds: '',
});

const form       = ref<AgentForm>(emptyForm());
const models     = ref<HelixModel[]>([]);
const advanced   = ref(false);
const newConfig  = ref<Record<string, unknown>>({});
const editorKey  = ref(0);
const saving     = ref(false);

const modelId = (m: HelixModel) => `${ m.workspace }/${ m.name }`;
const harness = computed(() => AGENT_HARNESSES.find(h => h.value === form.value.harness));

function addMcpServer() {
  form.value.mcpServers.push({
    name: '', transport: 'streamable-http', url: '', args: '',
  });
}

const mcpProblem = computed(() => form.value.mcpServers.map(mcpRowProblem).find(Boolean) ||
  (new Set(form.value.mcpServers.map(r => r.name.trim())).size < form.value.mcpServers.length ? 'Two MCP servers have the same name.' : null));

// ── Upload folder ───────────────────────────────────────────────────────────
const folder      = ref<AgentFolder | null>(null);
const folderError = ref<string | null>(null);
const folderPolicy = computed(() => !!folder.value?.files.some(f => f.path === POLICY_FILE));

async function onFolderPicked(e: Event) {
  const list = Array.from((e.target as HTMLInputElement).files || []);

  folder.value = null;
  folderError.value = null;
  if (!list.length) return;
  try {
    folder.value = await readAgentFolder(list.map(f => ({ path: (f as any).webkitRelativePath || f.name, body: f })));
  } catch (err: any) {
    folderError.value = err?.message || String(err);
  }
}

// ── GitHub ──────────────────────────────────────────────────────────────────
const ghInput  = ref('');
const ghToken  = ref('');
const secrets  = ref<HelixSecret[]>([]);
const ghRef    = computed(() => parseGitHubRef(ghInput.value));

// ── Sample ──────────────────────────────────────────────────────────────────
const sampleKey  = ref(SAMPLE_AGENTS[0].key);
const sample     = computed(() => SAMPLE_AGENTS.find(s => s.key === sampleKey.value)!);
const sampleName = ref(sampleAgentName(SAMPLE_AGENTS[0].key));

watch(sampleKey, (k) => {
  sampleName.value = sampleAgentName(k);
});

// ── From traces ─────────────────────────────────────────────────────────────
const traceNames   = ref<string[] | null>(null); // null while loading
const traceName    = ref('');
const tracesError  = ref<string | null>(null);

watch(source, async(s) => {
  error.value = null;
  if (s === 'github' && !secrets.value.length) {
    secrets.value = await listAll(p => listSecrets(props.inst, props.workspace, p)).catch(() => []);
  }
  if (s === 'traces' && traceNames.value === null) {
    try {
      traceNames.value = await unregisteredTraceAgents(props.inst, props.workspace);
      traceName.value = traceNames.value[0] || '';
    } catch (e: any) {
      traceNames.value = [];
      tracesError.value = e?.message || 'Failed to read traces';
    }
  }
});

// The Name field, or the source's default (shown as its placeholder)
const defaultName = computed(() => {
  switch (source.value) {
    case 'upload': return folder.value ? agentSlug(String(folder.value.config.name || '')) : '';
    case 'github': return ghRef.value ? gitHubAgentName(ghRef.value) : '';
    case 'sample': return sampleName.value;
    default:       return '';
  }
});
const agentName = computed(() => (source.value === 'traces' ? traceName.value : toEntityName(form.value.name) || defaultName.value));

// "Replace and create" is armed for the name that hit a leftover fileset
const replaceFor = ref<string | null>(null);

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

// A sample that reaches a service (Rancher) starts on the policy that allows it
watch([source, sampleKey], () => {
  if (source.value === 'sample') policyChoice.value = sample.value.policy || DEFAULT_POLICY;
});

/** Whether this source takes its policy from the picker. */
const pickPolicy = computed(() => source.value === 'form' || source.value === 'sample' || (source.value === 'upload' && !!folder.value && !folderPolicy.value));

const policyProblem = computed(() => {
  if (!pickPolicy.value || policyAsYaml.value || preset.value) return null;
  if (!rules.value.length) return 'Add at least one rule, or pick a pre-baked policy.';

  return rules.value.map(ruleProblem).find(Boolean) || null;
});

// A vendor harness needs its provider's API host; the others go back to the default
watch(() => form.value.harness, () => {
  const vendorPolicy = harness.value?.vendor?.policy;
  const vendorPolicies = AGENT_HARNESSES.map(h => h.vendor?.policy);

  if (vendorPolicy) policyChoice.value = vendorPolicy;
  else if (vendorPolicies.includes(policyChoice.value)) policyChoice.value = DEFAULT_POLICY;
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

onMounted(async() => {
  try {
    models.value = await listAll(p => listModels(props.inst, props.workspace, p));
    form.value.model = models.value[0] ? modelId(models.value[0]) : '';
  } catch (e: any) {
    error.value = e?.message || 'Failed to list models';
  }
});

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

const canSave = computed(() => {
  if (saving.value || !agentName.value || policyProblem.value) return false;
  switch (source.value) {
    case 'form':   return advanced.value || ((!!harness.value?.vendor || !!form.value.model) && !harness.value?.unavailable && !mcpProblem.value);
    case 'upload': return !!folder.value;
    case 'github': return !!ghRef.value;
    case 'sample': return !!form.value.model;
    default:       return true;
  }
});

async function create(name: string, replaceOrphan: boolean) {
  const inst = props.inst;
  const ws = props.workspace;
  const policyFiles = pickPolicy.value ? [policyFile(policy.value)] : [];

  switch (source.value) {
    case 'form': {
      const config = advanced.value ? { ...newConfig.value, name } : buildFabricConfig({ ...form.value, name });
      const problem = fabricConfigProblem(config);

      if (problem) throw new Error(problem);

      // policy.yaml is always written, even for the default, so the fileset is
      // the agent's own
      return createAgentWithFileset(inst, ws, {
        name, description: form.value.description.trim() || undefined, config, files: policyFiles, replaceOrphan,
      });
    }
    case 'upload':
      return createAgentWithFileset(inst, ws, {
        name, config: folder.value!.config, files: [...folder.value!.files, ...policyFiles], replaceOrphan,
      });
    case 'github':
      return createAgentFromGitHub(inst, ws, {
        name, ref: ghRef.value!, tokenSecret: ghToken.value || undefined, replaceOrphan,
      });
    case 'sample':
      return createAgentWithFileset(inst, ws, {
        name, config: sampleAgentConfig(sample.value.yaml, form.value.model), files: [...sampleAgentFiles(sample.value), ...policyFiles], replaceOrphan,
      });
    default:
      return createTraceAgent(inst, ws, name);
  }
}

async function saveAgent() {
  const name = agentName.value;

  saving.value = true;
  error.value = null;
  try {
    const a = await create(name, replaceFor.value === name);

    emit('created', a.name);
  } catch (e: any) {
    if (e instanceof OrphanFilesetError) replaceFor.value = name;
    error.value = e?.message || 'Failed to create the agent';
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="panel mb-20">
    <Banner
      v-if="error"
      color="error"
    >
      {{ error }}
    </Banner>
    <div class="toolbar mb-10">
      <h3>New agent</h3>
      <button
        v-if="source === 'form'"
        class="btn btn-sm role-link"
        type="button"
        @click="toggleAdvanced"
      >
        {{ advanced ? 'Back to the form' : 'Advanced: edit the YAML' }}
      </button>
    </div>

    <div class="tabs mb-20">
      <button
        v-for="s in SOURCES"
        :key="s[0]"
        type="button"
        :class="['tab', { active: source === s[0] }]"
        @click="source = s[0]"
      >
        {{ s[1] }}
      </button>
    </div>

    <div
      v-if="source !== 'traces'"
      class="form-grid mb-10"
    >
      <LabeledInput
        v-model:value="form.name"
        label="Name"
        :placeholder="defaultName || undefined"
      />
      <LabeledInput
        v-if="source === 'form'"
        v-model:value="form.description"
        label="Description"
      />
    </div>

    <!-- ── Form ──────────────────────────────────────────────────── -->
    <template v-if="source === 'form' && !advanced">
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
        <div v-if="harness?.vendor">
          <LabeledInput
            v-model:value="form.vendorModel"
            label="Model"
            :placeholder="harness.vendor.defaultModel"
          />
          <div class="text-muted small mt-5">
            Called on the {{ harness.vendor.provider === 'anthropic' ? 'Anthropic' : 'OpenAI' }} API. Deploy it with an environment whose spec has a secret named <code>{{ harness.vendor.keyEnv }}</code>.
          </div>
        </div>
        <div v-else>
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

      <div
        v-if="!harness?.vendor"
        class="form-grid mb-10"
      >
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
      <div class="text-muted small mt-5 mb-10">
        Replaces the harness's default system prompt.
      </div>

      <h4 class="mt-20 mb-10">
        MCP servers
      </h4>
      <table
        v-if="form.mcpServers.length"
        class="table mb-10"
        aria-label="MCP servers"
      >
        <thead>
          <tr>
            <th>Name</th>
            <th>Transport</th>
            <th>URL or command</th>
            <th>Arguments</th>
            <th />
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="(r, i) in form.mcpServers"
            :key="i"
          >
            <td>
              <input
                v-model="r.name"
                type="text"
                placeholder="docs"
                aria-label="Server name"
              >
              <div
                v-if="(r.name || r.url) && mcpRowProblem(r)"
                class="text-error small"
              >
                {{ mcpRowProblem(r) }}
              </div>
            </td>
            <td>
              <select
                v-model="r.transport"
                aria-label="Transport"
              >
                <option
                  v-for="t in MCP_TRANSPORTS"
                  :key="t"
                  :value="t"
                >
                  {{ t }}
                </option>
              </select>
            </td>
            <td>
              <input
                v-model="r.url"
                type="text"
                :placeholder="r.transport === 'stdio' ? 'mcp-server-fetch' : 'https://mcp.example.com/mcp'"
                aria-label="URL or command"
              >
            </td>
            <td>
              <input
                v-model="r.args"
                type="text"
                :disabled="r.transport !== 'stdio'"
                :placeholder="r.transport === 'stdio' ? '--flag value' : 'stdio only'"
                aria-label="Arguments"
              >
            </td>
            <td class="col-actions">
              <button
                class="btn btn-sm role-secondary"
                type="button"
                @click="form.mcpServers.splice(i, 1)"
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
        @click="addMcpServer"
      >
        Add MCP server
      </button>
      <div class="text-muted small mb-10">
        A remote server's host must be allowed by the sandbox policy below. A stdio command must exist in the agent image.
      </div>

      <h4 class="mt-20 mb-10">
        Tools and limits
      </h4>
      <div class="form-grid mb-10">
        <div>
          <LabeledInput
            v-model:value="form.blockedTools"
            label="Blocked tools (optional)"
            placeholder="execute, write_file"
          />
          <div class="text-muted small mt-5">
            The harness refuses these when the model calls them.
          </div>
        </div>
        <div class="form-grid">
          <LabeledInput
            v-model:value.number="form.maxTurns"
            label="Max turns"
            type="number"
            min="1"
          />
          <LabeledInput
            v-model:value.number="form.timeoutSeconds"
            label="Timeout (seconds)"
            type="number"
            min="1"
          />
        </div>
      </div>
    </template>

    <template v-else-if="source === 'form'">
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

    <!-- ── Upload folder ─────────────────────────────────────────── -->
    <template v-else-if="source === 'upload'">
      <label class="text-muted">Agent folder</label>
      <input
        type="file"
        webkitdirectory
        multiple
        aria-label="Agent folder"
        @change="onFolderPicked"
      >
      <div class="text-muted small mt-5 mb-10">
        A folder with an agent.yaml ({{ FABRIC_FORMAT }}) at its top, plus skills and other files it uses. Up to {{ UPLOAD_LIMITS.files }} files and {{ formatBytes(UPLOAD_LIMITS.bytes) }}; caches, .git and binaries are skipped.
      </div>
      <Banner
        v-if="folderError"
        color="error"
      >
        {{ folderError }}
      </Banner>
      <div
        v-if="folder"
        class="summary mb-10"
      >
        <div>
          <b>{{ folder.config.name || '(no name)' }}</b>: {{ folder.files.length }} files, {{ formatBytes(folder.bytes) }}{{ folder.skipped ? `, ${ folder.skipped } skipped` : '' }}
        </div>
        <div class="text-muted small">
          Harness {{ agentSummary({ config: folder.config, config_format: FABRIC_FORMAT }).kind || '—' }} · model {{ agentSummary({ config: folder.config, config_format: FABRIC_FORMAT }).models.join(', ') || '—' }}
        </div>
        <div
          v-if="folderPolicy"
          class="text-muted small"
        >
          The folder's policy.yaml is the sandbox policy.
        </div>
      </div>
    </template>

    <!-- ── GitHub ────────────────────────────────────────────────── -->
    <template v-else-if="source === 'github'">
      <div class="form-grid mb-10">
        <div>
          <LabeledInput
            v-model:value="ghInput"
            label="Repository"
            placeholder="owner/repo@ref#path/to/agent"
          />
          <div class="text-muted small mt-5">
            {{ ghInput && !ghRef ? 'Use owner/repo, a github.com URL, or a /tree/<ref>/<path> URL.' : (ghRef ? gitHubLabel(ghRef) : 'The directory must hold an agent.yaml.') }}
          </div>
        </div>
        <div>
          <label class="text-muted">Token secret</label>
          <select v-model="ghToken">
            <option value="">
              None (public repository)
            </option>
            <option
              v-for="s in secrets"
              :key="s.name"
              :value="s.name"
            >
              {{ s.name }}
            </option>
          </select>
          <div class="text-muted small mt-5">
            A workspace secret with a GitHub token. It stays on the server.
          </div>
        </div>
      </div>
      <div class="text-muted small mb-10">
        Helix mirrors the directory at the commit the ref points to now; the agent's config is read from its agent.yaml. The sandbox policy is the repository's policy.yaml, or Helix's default (inference only). The Files service must be able to reach api.github.com.
      </div>
    </template>

    <!-- ── Sample ────────────────────────────────────────────────── -->
    <template v-else-if="source === 'sample'">
      <div class="form-grid mb-10">
        <div>
          <label class="text-muted">Sample</label>
          <select v-model="sampleKey">
            <option
              v-for="s in SAMPLE_AGENTS"
              :key="s.key"
              :value="s.key"
            >
              {{ s.label }}
            </option>
          </select>
          <div class="text-muted small mt-5">
            {{ sample.description }}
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
            Replaces the sample's model. Traces go to this workspace's Intake.
          </div>
        </div>
      </div>
      <div class="text-muted small mb-10">
        {{ sample.credit }}
      </div>
    </template>

    <!-- ── From traces ───────────────────────────────────────────── -->
    <template v-else>
      <p class="text-muted small mb-10">
        Agents that send traces to this workspace's Intake under a name no agent is registered with. Registering the name groups its traces under an agent. It has no config, so it can't be deployed or chatted with.
      </p>
      <Banner
        v-if="tracesError"
        color="error"
      >
        {{ tracesError }}
      </Banner>
      <div
        v-else-if="traceNames === null"
        class="text-muted"
      >
        Reading traces…
      </div>
      <div
        v-else-if="!traceNames.length"
        class="text-muted"
      >
        Every agent name in the newest 1000 traces is registered.
      </div>
      <label
        v-for="n in traceNames || []"
        :key="n"
        class="tool mb-5"
      >
        <input
          v-model="traceName"
          type="radio"
          :value="n"
        >
        <span class="mono">{{ n }}</span>
      </label>
    </template>

    <!-- ── Sandbox policy ────────────────────────────────────────── -->
    <template v-if="pickPolicy">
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
    </template>

    <Banner
      v-if="policyProblem || (source === 'form' && !advanced && mcpProblem)"
      color="warning"
    >
      {{ policyProblem || mcpProblem }}
    </Banner>

    <div class="form-actions mt-10">
      <button
        class="btn role-secondary"
        type="button"
        @click="emit('cancel')"
      >
        Cancel
      </button>
      <button
        class="btn role-primary"
        type="button"
        :disabled="!canSave"
        @click="saveAgent"
      >
        {{ saving ? 'Creating…' : (replaceFor && replaceFor === agentName ? 'Replace and create' : 'Create') }}
      </button>
    </div>
  </div>
</template>

<style lang="scss" scoped>
.panel {
  background: var(--body-bg);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 16px;

  h3 { margin: 0; font-size: 15px; font-weight: 600; }
  h4 { margin: 0; font-size: 14px; font-weight: 600; }
}

.toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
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

.config-editor { min-height: 260px; }

.table {
  width: 100%;

  th { text-align: left; }
  td, th { padding: 8px; vertical-align: top; }
}

.col-port { width: 100px; }
.col-actions { text-align: right; white-space: nowrap; }

.tool {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin: 0;
  cursor: pointer;

  input { margin-top: 3px; }
}

.mono { font-family: monospace; }

.summary {
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 8px 12px;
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

.small { font-size: 13px; }
</style>
