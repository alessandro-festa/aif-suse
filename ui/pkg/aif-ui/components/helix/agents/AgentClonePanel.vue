<script lang="ts" setup>
// Clone an agent, optionally onto another gateway model. A Fabric agent's
// ethos fileset (skills, policy.yaml) is copied with it.
import { ref, computed, onMounted } from 'vue';
import { Banner }       from '@components/Banner';
import { LabeledInput } from '@components/Form/LabeledInput';
import type { HelixInstance } from '../../../services/helix/helix-client';
import {
  listAll, listModels, toEntityName, type HelixModel,
} from '../../../services/helix/models';
import {
  agentSummary, usesGatewayModels, FABRIC_FORMAT, type HelixAgent,
} from '../../../services/helix/agents';
import { cloneAgent, cloneAgentName, OrphanFilesetError } from '../../../services/helix/agent-sources';

const props = defineProps<{ inst: HelixInstance; workspace: string; agent: HelixAgent }>();
const emit = defineEmits<{ created: [name: string]; cancel: [] }>();

const error      = ref<string | null>(null);
const name       = ref('');
const model      = ref(''); // '' keeps the agent's model
const models     = ref<HelixModel[]>([]);
const saving     = ref(false);
const replaceFor = ref<string | null>(null);

const defaultName = cloneAgentName(props.agent.name);
const agentName   = computed(() => toEntityName(name.value) || defaultName);
const isFabric    = computed(() => (props.agent.config_format || (props.agent.config as any)?.config_format) === FABRIC_FORMAT);
const current     = computed(() => agentSummary(props.agent).models.join(', ') || 'none');
const swappable   = usesGatewayModels(props.agent.config as any, props.agent.config_format);

const modelId = (m: HelixModel) => `${ m.workspace }/${ m.name }`;

onMounted(async() => {
  try {
    models.value = await listAll(p => listModels(props.inst, props.workspace, p));
  } catch (e: any) {
    error.value = e?.message || 'Failed to list models';
  }
});

async function save() {
  const n = agentName.value;

  saving.value = true;
  error.value = null;
  try {
    const a = await cloneAgent(props.inst, props.workspace, props.agent, { name: n, model: model.value || undefined, replaceOrphan: replaceFor.value === n });

    emit('created', a.name);
  } catch (e: any) {
    if (e instanceof OrphanFilesetError) replaceFor.value = n;
    error.value = e?.message || 'Failed to clone the agent';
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
    <h3 class="mb-10">
      Clone {{ agent.name }}
    </h3>
    <div class="form-grid mb-10">
      <LabeledInput
        v-model:value="name"
        label="Name"
        :placeholder="defaultName"
      />
      <div v-if="!swappable">
        <label class="text-muted">Model</label>
        <div class="mono">
          {{ current }}
        </div>
        <div class="text-muted small mt-5">
          This harness calls its provider's API, so the clone keeps the model.
        </div>
      </div>
      <div v-else>
        <label class="text-muted">Model</label>
        <select v-model="model">
          <option value="">
            Keep {{ current }}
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
          {{ isFabric ? 'Every model in the config is replaced and called through the Helix inference gateway.' : 'Replaces the workflow\'s LLM.' }}
        </div>
      </div>
    </div>
    <div
      v-if="isFabric"
      class="text-muted small mb-10"
    >
      The agent's files and sandbox policy are copied. A clone of a GitHub agent keeps a copy and no longer follows the repository.
    </div>
    <div class="form-actions">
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
        :disabled="saving"
        @click="save"
      >
        {{ saving ? 'Cloning…' : (replaceFor && replaceFor === agentName ? 'Replace and clone' : 'Clone') }}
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

.small { font-size: 13px; }
.mono { font-family: monospace; font-size: 13px; }
</style>
