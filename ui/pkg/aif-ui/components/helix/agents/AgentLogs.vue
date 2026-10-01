<script lang="ts" setup>
// Logs of one deployment of an agent: the last lines, then a live follow.
import { ref, computed, watch, nextTick, onUnmounted } from 'vue';
import type { HelixInstance } from '../../../services/helix/helix-client';
import {
  deploymentLogs, followDeploymentLogs, type AgentDeployment, type DeploymentLogLine,
} from '../../../services/helix/agent-deployments';

const props = defineProps<{ inst: HelixInstance; workspace: string; deployments: AgentDeployment[]; deployment: string }>();
const emit = defineEmits<{ 'update:deployment': [name: string] }>();

const target = computed({
  get: () => props.deployment,
  set: name => emit('update:deployment', name),
});

const logLines  = ref<DeploymentLogLine[]>([]);
const logsInfo  = ref<string | null>(null);
const following = ref(false);
const logBox    = ref<HTMLElement | null>(null);
let logsAbort: AbortController | null = null;

const MAX_LOG_LINES = 2000;

function scrollLogs() {
  void nextTick(() => {
    if (logBox.value) logBox.value.scrollTop = logBox.value.scrollHeight;
  });
}

function closeLogs() {
  logsAbort?.abort();
  logsAbort = null;
  logLines.value = [];
  logsInfo.value = null;
}

async function openLogs(name: string) {
  closeLogs();
  if (!name) return;
  const inst = props.inst;
  const ws = props.workspace;
  let offset: number | undefined;
  try {
    const tail = await deploymentLogs(inst, ws, name);
    logLines.value = tail.data || [];
    offset = tail.next_offset;
    scrollLogs();
  } catch (e: any) {
    // 404 until the agent writes its first line; the stream picks it up then
    logsInfo.value = e?.message || 'No logs yet';
  }
  if (target.value !== name) return;
  logsAbort = new AbortController();
  following.value = true;
  followDeploymentLogs(inst, ws, name, offset, (line) => {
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

// Default to the first deployment; drop a target that was deleted
watch(() => props.deployments.map(d => d.name).join(','), () => {
  if (!props.deployments.some(d => d.name === target.value)) target.value = props.deployments[0]?.name || '';
}, { immediate: true });

watch(target, name => void openLogs(name), { immediate: true });

onUnmounted(closeLogs);
</script>

<template>
  <div>
    <div
      v-if="!deployments.length"
      class="panel-empty"
    >
      Not deployed.
    </div>
    <template v-else>
      <div class="picker mb-10">
        <label class="text-muted">
          Deployment
          <span
            v-if="following"
            class="small"
          > · following</span>
        </label>
        <select
          v-model="target"
          aria-label="Deployment"
        >
          <option
            v-for="d in deployments"
            :key="d.name"
            :value="d.name"
          >
            {{ d.name }} ({{ d.status }})
          </option>
        </select>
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
    </template>
  </div>
</template>

<style lang="scss" scoped>
.picker { max-width: 360px; }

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

.small { font-size: 13px; }
</style>
