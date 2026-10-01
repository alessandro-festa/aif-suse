<script lang="ts" setup>
// New Fabric agent: the guided form builds a nemo-agents-spec-v1 config;
// Advanced shows it as editable YAML, which then becomes what is saved. The
// sandbox policy is saved as policy.yaml in the agent's ethos fileset, which
// Helix applies on deploy.
import { ref, computed, onMounted } from 'vue';
import YamlEditor from '@shell/components/YamlEditor';
import { Banner }       from '@components/Banner';
import { LabeledInput } from '@components/Form/LabeledInput';
import type { HelixInstance } from '../../../services/helix/helix-client';
import {
  listAll, listModels, toEntityName, type HelixModel,
} from '../../../services/helix/models';
import {
  createAgent, deleteAgent, buildFabricConfig, fabricConfigProblem, AGENT_HARNESSES, FABRIC_FORMAT, type AgentForm,
} from '../../../services/helix/agents';
import {
  SANDBOX_POLICIES, DEFAULT_POLICY, POLICY_BINARIES, RULE_ACCESS, buildCustomPolicy, ruleProblem, saveAgentPolicy,
  type PolicyRule, type SandboxPolicy,
} from '../../../services/helix/agent-policies';

const props = defineProps<{ inst: HelixInstance; workspace: string }>();
const emit = defineEmits<{ created: [name: string]; cancel: [] }>();

const error = ref<string | null>(null);

const emptyForm = (): AgentForm => ({
  name: '', description: '', harness: 'deepagents', model: '', temperature: 0, instructions: '',
});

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

const canSave = computed(() => !!toEntityName(form.value.name) && !saving.value && !policyProblem.value &&
  (advanced.value || (!!form.value.model && !harness.value?.unavailable)));

async function saveAgent() {
  const inst = props.inst;
  const ws = props.workspace;
  const name = toEntityName(form.value.name);
  // The Name field wins over the YAML's name: Helix keys the agent by it
  const config = advanced.value ? { ...newConfig.value, name } : buildFabricConfig({ ...form.value, name });
  const problem = fabricConfigProblem(config);

  if (problem) {
    error.value = problem;

    return;
  }
  saving.value = true;
  error.value = null;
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
    emit('created', a.name);
  } catch (e: any) {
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
        {{ saving ? 'Creating…' : 'Create' }}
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

.small { font-size: 13px; }
</style>
