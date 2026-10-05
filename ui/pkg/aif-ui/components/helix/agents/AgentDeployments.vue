<script lang="ts" setup>
// An agent's deployments and the New deployment form: mode, image, an
// environment (env vars and secrets such as a vendor harness's API key) and,
// for a GitHub-backed agent, the commit each deployment staged.
import { ref, computed, watch, onMounted, getCurrentInstance } from 'vue';
import { Banner }       from '@components/Banner';
import { BadgeState }   from '@components/BadgeState';
import { LabeledInput } from '@components/Form/LabeledInput';
import type { HelixInstance } from '../../../services/helix/helix-client';
import { listAll, toEntityName } from '../../../services/helix/models';
import { requiredKeyEnvs, type HelixAgent } from '../../../services/helix/agents';
import { ethosFileset } from '../../../services/helix/agent-policies';
import { getFileset, refreshFileset, filesetSource, type HelixFileset } from '../../../services/helix/system';
import { createDeployment, type AgentDeployment, type DeploymentMode } from '../../../services/helix/agent-deployments';
import { fetchHelixConfig, parseHelixConfig, type OpenShellExecutor } from '../../../services/helix/runtimes';
import {
  listEnvironmentEntities, environmentVariables, entityRef, specPartLabel, type AgentEnvironment, type AgentEnvironmentSpec,
} from '../../../services/helix/agent-environments';

const props = defineProps<{
  inst: HelixInstance; workspace: string; agent: HelixAgent; deployments: AgentDeployment[]; modes: DeploymentMode[];
}>();
const emit = defineEmits<{ chat: [d: AgentDeployment]; logs: [d: AgentDeployment]; remove: [d: AgentDeployment]; deployed: [] }>();

const error = ref<string | null>(null);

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

const short = (rev?: string) => (rev ? rev.slice(0, 7) : '—');

// ── Source (GitHub-backed agents) ───────────────────────────────────────────
const fileset    = ref<HelixFileset | null>(null);
const refreshing = ref(false);
const refreshed  = ref(false);

const isGitHub = computed(() => fileset.value?.storage?.type === 'github');
const pinned   = computed(() => (isGitHub.value ? String(fileset.value!.storage.revision || '') : ''));
// The branch or tag the pin came from; a refresh moves the pin to its head
const tracked  = computed(() => {
  const s = fileset.value?.storage;
  const orig = s?.original_revision;

  return isGitHub.value && orig && orig !== s?.revision ? String(orig) : '';
});

async function refreshSource() {
  refreshing.value = true;
  error.value = null;
  try {
    fileset.value = await refreshFileset(props.inst, props.workspace, ethosFileset(props.agent.name));
    refreshed.value = true;
  } catch (e: any) {
    error.value = e?.message || 'Failed to refresh the source';
  } finally {
    refreshing.value = false;
  }
}

// ── Environments ────────────────────────────────────────────────────────────
const environments = ref<AgentEnvironment[]>([]);
const specs        = ref<AgentEnvironmentSpec[]>([]);

onMounted(async() => {
  getFileset(props.inst, props.workspace, ethosFileset(props.agent.name)).then((f) => {
    fileset.value = f;
  }, () => undefined);
  try {
    [environments.value, specs.value] = await Promise.all([
      listAll(p => listEnvironmentEntities<AgentEnvironment>(props.inst, props.workspace, 'environments', p)),
      listAll(p => listEnvironmentEntities<AgentEnvironmentSpec>(props.inst, props.workspace, 'environment-specs', p)),
    ]);
  } catch (e: any) {
    error.value = e?.message || 'Failed to list environments';
  }
});

function environmentLabel(d: AgentDeployment): string {
  return typeof d.environment === 'string' ? d.environment : specPartLabel(d.environment);
}

// ── New deployment ──────────────────────────────────────────────────────────
const form      = ref({
  name: '', mode: '', image: '', entrypoint: false, environment: '', executor: '',
});

// Where a docker-mode deployment runs: an OpenShell executor, central or a
// runtime cluster's gateway (Helix patch 0006). Empty = the platform default.
const vm = getCurrentInstance()!.proxy as any;
const executors = ref<OpenShellExecutor[]>([]);
const defaultExecutor = ref('');
onMounted(async() => {
  const parsed = parseHelixConfig(await fetchHelixConfig(vm.$store, props.inst).catch(() => ''));
  executors.value = parsed.executors;
  defaultExecutor.value = parsed.agents.dockerExecutor || '';
});
/** Where a deployment runs: its executor, else the gateway its endpoint is under, else the docker default. */
function runsOnLabel(d: AgentDeployment): string {
  if (d.deployment_mode === 'subprocess') return 'Helix API pod';
  let host = '';
  try {
    host = new URL(d.endpoints?.[0]?.url || '').hostname;
  } catch {}
  const e = (d.executor && executors.value.find(x => x.name === d.executor)) ||
    executors.value.find(x => x.serviceDomain && host.endsWith(`.${ x.serviceDomain }`)) ||
    (host.endsWith('.openshell.localhost') ? executors.value.find(x => !x.serviceDomain) : undefined) ||
    (d.deployment_mode === 'docker' ? executors.value.find(x => x.name === defaultExecutor.value) : undefined);

  return e ? executorLabel(e) : (d.executor || '—');
}
function executorLabel(e: OpenShellExecutor): string {
  return e.serviceDomain ? `${ e.name } (runtime ${ e.serviceDomain.replace(/\.openshell\.localhost$/, '') })` : `${ e.name } (central)`;
}
const deploying = ref(false);

const mode      = computed(() => props.modes.find(m => m.mode === form.value.mode));
const container = computed(() => !!form.value.mode && form.value.mode !== 'subprocess');
const chosenEnv = computed(() => environments.value.find(e => entityRef(e) === form.value.environment));
const missing   = computed(() => {
  const provided = environmentVariables(chosenEnv.value, specs.value);

  return requiredKeyEnvs(props.agent.config as any).filter(k => !provided.includes(k));
});
const canDeploy = computed(() => !!form.value.mode && (!mode.value?.requires_image || !!form.value.image.trim()) && !deploying.value);

// Reuse the last deployment's settings: agents built into an image redeploy with it
watch(() => props.agent.name, () => {
  const prev = props.deployments[0];

  form.value = {
    name:        '',
    mode:        prev?.deployment_mode || props.modes[0]?.mode || '',
    image:       prev?.image || '',
    entrypoint:  !!prev?.use_image_entrypoint,
    environment: typeof prev?.environment === 'string' ? prev.environment : '',
    executor:    '',
  };
}, { immediate: true });

async function deploy() {
  const image = container.value ? form.value.image.trim() : '';

  deploying.value = true;
  error.value = null;
  try {
    await createDeployment(props.inst, props.workspace, {
      agent:           props.agent.name,
      deployment_mode: form.value.mode,
      ...(form.value.name ? { name: toEntityName(form.value.name) } : {}),
      ...(image ? { image, use_image_entrypoint: form.value.entrypoint } : {}),
      ...(form.value.environment ? { environment: form.value.environment } : {}),
      ...(form.value.mode === 'docker' && form.value.executor ? { executor: form.value.executor } : {}),
    });
    emit('deployed');
  } catch (e: any) {
    error.value = e?.message || 'Failed to deploy';
  } finally {
    deploying.value = false;
  }
}
</script>

<template>
  <div>
    <Banner
      v-if="error"
      color="error"
    >
      {{ error }}
    </Banner>

    <div
      v-if="isGitHub"
      class="source mb-10"
    >
      <span class="text-muted">Source</span>
      <span class="mono">{{ filesetSource(fileset!.storage) }} @ {{ short(pinned) }}</span>
      <span
        v-if="tracked"
        class="text-muted"
      >(follows {{ tracked }})</span>
      <button
        v-if="tracked"
        class="btn btn-sm role-secondary"
        type="button"
        :disabled="refreshing"
        @click="refreshSource"
      >
        {{ refreshing ? 'Refreshing…' : 'Refresh source' }}
      </button>
      <span
        v-if="refreshed"
        class="text-muted small"
      >New deployments use {{ short(pinned) }}; running ones keep what they staged.</span>
    </div>

    <div
      v-if="!deployments.length"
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
          <th>Runs on</th>
          <th>Status</th>
          <th>Image</th>
          <th>Environment</th>
          <th v-if="isGitHub">
            Revision
          </th>
          <th>Created</th>
          <th />
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="d in deployments"
          :key="d.name"
        >
          <td class="mono">
            {{ d.name }}
          </td>
          <td>{{ d.deployment_mode || '—' }}</td>
          <td>{{ runsOnLabel(d) }}</td>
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
          <td class="mono">
            {{ environmentLabel(d) }}
          </td>
          <td
            v-if="isGitHub"
            class="mono"
          >
            {{ short(d.spec_revision) }}
            <div
              v-if="d.spec_revision && pinned && d.spec_revision !== pinned"
              class="text-warning small"
            >
              older than the source
            </div>
          </td>
          <td>{{ formatDate(d.created_at) }}</td>
          <td class="col-actions">
            <button
              class="btn btn-sm role-primary"
              type="button"
              :disabled="d.status !== 'running'"
              @click="emit('chat', d)"
            >
              Chat
            </button>
            <button
              class="btn btn-sm role-secondary ml-5"
              type="button"
              @click="emit('logs', d)"
            >
              Logs
            </button>
            <button
              class="btn btn-sm role-secondary ml-5"
              type="button"
              :disabled="d.status === 'deleting'"
              @click="emit('remove', d)"
            >
              Delete
            </button>
          </td>
        </tr>
      </tbody>
    </table>

    <h4>New deployment</h4>
    <div class="deploy-grid mb-10">
      <div>
        <label class="text-muted">Mode</label>
        <select v-model="form.mode">
          <option
            v-for="m in modes"
            :key="m.mode"
            :value="m.mode"
          >
            {{ m.mode }}
          </option>
        </select>
      </div>
      <div v-if="form.mode === 'docker' && executors.length">
        <label class="text-muted">Run on</label>
        <select v-model="form.executor">
          <option value="">
            Platform default{{ defaultExecutor ? ` (${ defaultExecutor })` : '' }}
          </option>
          <option
            v-for="e in executors"
            :key="e.name"
            :value="e.name"
          >
            {{ executorLabel(e) }}
          </option>
        </select>
      </div>
      <div>
        <label class="text-muted">Environment</label>
        <select v-model="form.environment">
          <option value="">
            None
          </option>
          <option
            v-for="e in environments"
            :key="entityRef(e)"
            :value="entityRef(e)"
          >
            {{ e.name }}
          </option>
        </select>
      </div>
      <LabeledInput
        v-model:value="form.name"
        label="Deployment name"
        placeholder="Generated when empty"
      />
      <LabeledInput
        v-if="container"
        v-model:value="form.image"
        label="Image"
        :placeholder="mode?.requires_image ? 'registry/agent:tag (required)' : 'The platform default when empty'"
      />
    </div>
    <label
      v-if="container && form.image.trim()"
      class="checkbox mb-10"
    >
      <input
        v-model="form.entrypoint"
        type="checkbox"
      >
      Start the image's own entrypoint (for an agent packaged with its server)
    </label>
    <Banner
      v-if="missing.length"
      color="warning"
    >
      This agent reads its API key from {{ missing.join(', ') }}. {{ form.environment ? `Environment ${ chosenEnv?.name || form.environment } doesn't set it` : 'No environment is picked' }}, so the deployment starts but its chats fail. Pick an environment whose spec has that secret (Agents › Environments).
    </Banner>
    <div class="form-actions">
      <button
        class="btn role-primary"
        type="button"
        :disabled="!canDeploy"
        @click="deploy"
      >
        {{ deploying ? 'Deploying…' : 'Deploy' }}
      </button>
    </div>
  </div>
</template>

<style lang="scss" scoped>
h4 { margin: 12px 0 8px; font-size: 14px; font-weight: 600; }

.source {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.deploy-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 12px;
  align-items: end;

  label { margin: 0; }
}

.checkbox {
  display: flex;
  align-items: center;
  gap: 8px;
}

.form-actions {
  display: flex;
  justify-content: flex-end;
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

.col-actions { text-align: right; white-space: nowrap; }
.mono { font-family: monospace; font-size: 13px; }
.small { font-size: 13px; }
</style>
