<script lang="ts" setup>
// What an agent declares, for either format (Fabric or NAT), its config and,
// for Fabric agents, the sandbox policy in its ethos fileset.
import { ref, computed, watch } from 'vue';
import yaml from 'js-yaml';
import YamlEditor from '@shell/components/YamlEditor';
import type { HelixInstance } from '../../../services/helix/helix-client';
import { downloadFilesetFile } from '../../../services/helix/files';
import { agentDetails, FABRIC_FORMAT, type HelixAgent } from '../../../services/helix/agents';
import { POLICY_FILE, ethosFileset, type SandboxPolicy } from '../../../services/helix/agent-policies';

const props = defineProps<{ inst: HelixInstance; workspace: string; agent: HelixAgent }>();

const isFabric = computed(() => (props.agent.config_format || props.agent.config?.config_format) === FABRIC_FORMAT);

const rows = computed(() => [
  { label: 'Format', value: props.agent.config_format || '—', mono: true },
  ...agentDetails(props.agent),
  { label: 'ID', value: props.agent.id || '—', mono: true },
  { label: 'Created', value: formatDate(props.agent.created_at) },
  { label: 'Updated', value: formatDate(props.agent.updated_at) },
]);

function formatDate(iso?: string): string {
  return iso ? new Date(iso).toLocaleString() : '—';
}

// The agent's policy.yaml: undefined while loading, null when it has none
const policy = ref<SandboxPolicy | null | undefined>(undefined);

async function loadPolicy() {
  const name = props.agent.name;

  policy.value = undefined;
  if (!isFabric.value) return;
  try {
    const blob = await downloadFilesetFile(props.inst, { workspace: props.workspace, fileset: ethosFileset(name) }, POLICY_FILE);
    const doc = yaml.load(await blob.text()) as SandboxPolicy;

    if (props.agent.name === name) policy.value = doc;
  } catch {
    // No ethos fileset or no policy.yaml: Helix generates the default
    if (props.agent.name === name) policy.value = null;
  }
}

watch(() => props.agent.name, loadPolicy, { immediate: true });
</script>

<template>
  <div>
    <table
      class="details mb-20"
      aria-label="Agent details"
    >
      <tbody>
        <tr
          v-for="r in rows"
          :key="r.label"
        >
          <th>{{ r.label }}</th>
          <td :class="{ mono: r.mono }">
            {{ r.value }}
          </td>
        </tr>
      </tbody>
    </table>

    <h4>Config</h4>
    <YamlEditor
      :key="agent.name"
      :value="agent.config"
      :as-object="true"
      editor-mode="VIEW_CODE"
      class="config-editor"
    />

    <template v-if="isFabric">
      <h4>Sandbox policy</h4>
      <div
        v-if="policy === undefined"
        class="text-muted"
      >
        Loading…
      </div>
      <div
        v-else-if="policy === null"
        class="text-muted"
      >
        No {{ POLICY_FILE }} in fileset {{ ethosFileset(agent.name) }}: deployments get Helix's default, which allows only the model gateway.
      </div>
      <template v-else>
        <div class="text-muted small mb-5">
          From {{ ethosFileset(agent.name) }}/{{ POLICY_FILE }}. Changes apply to new deployments.
        </div>
        <YamlEditor
          :key="`policy-${ agent.name }`"
          :value="policy"
          :as-object="true"
          editor-mode="VIEW_CODE"
          class="config-editor"
        />
      </template>
    </template>
  </div>
</template>

<style lang="scss" scoped>
h4 { margin: 12px 0 8px; font-size: 14px; font-weight: 600; }

.details {
  th {
    width: 180px;
    padding: 4px 12px 4px 0;
    text-align: left;
    vertical-align: top;
    color: var(--muted);
    font-weight: normal;
  }

  td {
    padding: 4px 0;
    white-space: pre-wrap;
    word-break: break-word;
  }
}

.config-editor { min-height: 260px; }
.mono { font-family: monospace; font-size: 13px; }
.small { font-size: 13px; }
</style>
