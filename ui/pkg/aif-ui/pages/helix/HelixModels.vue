<script lang="ts" setup>
import { ref, computed, watch, getCurrentInstance } from 'vue';
import { Banner }       from '@components/Banner';
import { BadgeState }   from '@components/BadgeState';
import { LabeledInput } from '@components/Form/LabeledInput';
import { PRODUCT, PAGE_TYPES } from '../../config/suseai';
import HelixContextBar from '../../components/helix/HelixContextBar.vue';
import { helixInstanceKey } from '../../services/helix/helix-client';
import {
  listProviders, addProvider, providerProblem, deleteProvider, listModels, listVirtualModels, listAll,
  discoverAllAifEndpoints, fetchServedModels, toEntityName,
  type HelixProvider, type HelixModel, type HelixVirtualModel, type AifEndpoint,
} from '../../services/helix/models';
import { listAIWorkloads } from '../../utils/operator-api';
import { fetchNodeAddresses } from '../../services/helix/runtimes';
import { loadPlacement, providerWhere, locationsLabel, type Placement } from '../../services/helix/placement';
import { useHelixInstance } from '../../composables/useHelixInstance';
import { useHelixWorkspace } from '../../composables/useHelixWorkspace';
import { useJobPolling } from '../../composables/useJobPolling';

const vm      = getCurrentInstance()!.proxy as any;
const router  = vm.$router;
const cluster = (vm.$route?.params?.cluster as string) || '_';

const { selected } = useHelixInstance(vm.$store);
const { workspace } = useHelixWorkspace(selected);

type Tab = 'providers' | 'models' | 'virtual';
const tab = ref<Tab>('providers');

// ── Providers ───────────────────────────────────────────────────────────────
const SETTLED: string[] = ['READY', 'ERROR', 'DELETED', 'LOST'];

const providerPoll = useJobPolling<HelixProvider[]>(
  () => listAll(p => listProviders(selected.value!, workspace.value, p)),
  list => list.some(p => !SETTLED.includes(p.status || 'UNKNOWN')),
);
const providers = computed(() => providerPoll.data.value || []);

// Where each provider, model and router runs (central or a runtime cluster).
const placement = ref<Placement | null>(null);
watch([selected, workspace], async([inst, ws]) => {
  placement.value = inst ? await loadPlacement(vm.$store, inst as any, ws as string).catch(() => null) : null;
}, { immediate: true });
const whereProvider = (p: HelixProvider) => (placement.value ? providerWhere(p.host_url || '', placement.value) : '…');
const whereModel = (workspaceName: string, name: string) => (placement.value ? locationsLabel(placement.value.locations[`${ workspaceName }/${ name }`]) : '…');

function statusColor(status: string | undefined): string {
  switch (status) {
    case 'READY':  return 'bg-success';
    case 'ERROR':
    case 'LOST':   return 'bg-error';
    default:       return 'bg-info';
  }
}

async function removeProvider(p: HelixProvider) {
  if (!confirm(`Delete provider ${ p.name }? Its model entities go with it.`)) return;
  actionError.value = null;
  try {
    await deleteProvider(selected.value!, workspace.value, p.name);
    providerPoll.stop();
    providerPoll.start();
  } catch (e: any) {
    actionError.value = e?.message || `Failed to delete ${ p.name }`;
  }
}

// ── Add provider ────────────────────────────────────────────────────────────
const showForm      = ref(false);
const form          = ref({ name: '', hostUrl: '', apiKey: '', description: '' });
const aifEndpoints  = ref<AifEndpoint[]>([]);
const aifSource     = ref('');
const servedModels  = ref<string[]>([]);
const enabledModels = ref<string[]>([]);
const modelsError   = ref<string | null>(null);
const saving        = ref(false);
const actionError   = ref<string | null>(null);

const endpointKey = (ep: AifEndpoint) => `${ ep.clusterId }/${ ep.namespace }/${ ep.service }`;
const pickedEndpoint = computed(() => aifEndpoints.value.find(e => endpointKey(e) === aifSource.value));

async function openForm() {
  showForm.value = true;
  actionError.value = null;
  form.value = { name: '', hostUrl: '', apiKey: '', description: '' };
  aifSource.value = '';
  servedModels.value = [];
  enabledModels.value = [];
  try {
    const { items } = await listAIWorkloads();
    // Engines on every cluster: Helix's own in-cluster, runtime clusters through a NodePort
    aifEndpoints.value = await discoverAllAifEndpoints(vm.$store, items || [], selected.value!.clusterId, async c => (await fetchNodeAddresses(vm.$store, c))[0]);
  } catch {
    aifEndpoints.value = [];
  }
}

async function pickAifEndpoint(key: string) {
  aifSource.value = key;
  servedModels.value = [];
  enabledModels.value = [];
  modelsError.value = null;
  const ep = aifEndpoints.value.find(e => endpointKey(e) === key);
  if (!ep) return;
  form.value.hostUrl = ep.hostUrl;
  form.value.name = toEntityName(ep.clusterId === selected.value!.clusterId ? `aif-${ ep.service }` : `aif-${ ep.service }-${ ep.clusterId }`);
  form.value.description = `AIF workload ${ ep.workloadName } (${ ep.component })`;
  try {
    servedModels.value = await fetchServedModels(ep.clusterId, ep);
    enabledModels.value = [...servedModels.value];
  } catch (e: any) {
    modelsError.value = e?.message || 'Cannot list the served models';
  }
}

function toggleModel(id: string) {
  const i = enabledModels.value.indexOf(id);
  if (i >= 0) enabledModels.value.splice(i, 1);
  else enabledModels.value.push(id);
}

const formProblem = computed(() => providerProblem(form.value));
const canSave = computed(() => !formProblem.value && !saving.value);

async function saveProvider() {
  saving.value = true;
  actionError.value = null;
  try {
    await addProvider(selected.value!, workspace.value, form.value, servedModels.value, enabledModels.value);
    showForm.value = false;
    providerPoll.stop();
    providerPoll.start();
  } catch (e: any) {
    actionError.value = e?.message || 'Failed to create the provider';
  } finally {
    saving.value = false;
  }
}

// ── Models and virtual models ───────────────────────────────────────────────
const PAGE_SIZE = 25;
const models        = ref<HelixModel[]>([]);
const virtualModels = ref<HelixVirtualModel[]>([]);
const listError     = ref<string | null>(null);
const listLoading   = ref(false);
const search        = ref('');
const page          = ref(1);

const filteredModels = computed(() => {
  const q = search.value.trim().toLowerCase();
  return q ? models.value.filter(m => m.name.toLowerCase().includes(q) || (m.base_model || '').toLowerCase().includes(q)) : models.value;
});
const pageCount = computed(() => Math.max(1, Math.ceil(filteredModels.value.length / PAGE_SIZE)));
const pagedModels = computed(() => filteredModels.value.slice((page.value - 1) * PAGE_SIZE, page.value * PAGE_SIZE));

watch(search, () => {
  page.value = 1;
});

async function loadLists() {
  const inst = selected.value;
  if (!inst) return;
  listLoading.value = true;
  listError.value = null;
  try {
    const [m, v] = await Promise.all([
      listAll(p => listModels(inst, workspace.value, p)),
      listAll(p => listVirtualModels(inst, workspace.value, p)),
    ]);
    models.value = m;
    virtualModels.value = v;
  } catch (e: any) {
    listError.value = e?.message || 'Failed to list models';
  } finally {
    listLoading.value = false;
  }
}

function chatWith(model: string) {
  router.push({ name: `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_PLAYGROUND }`, params: { cluster }, query: { model } });
}

watch(() => `${ selected.value ? helixInstanceKey(selected.value) : '' }|${ workspace.value }`, () => {
  providerPoll.stop();
  providerPoll.data.value = null;
  models.value = [];
  virtualModels.value = [];
  page.value = 1;
  if (!selected.value) return;
  providerPoll.start();
  void loadLists();
}, { immediate: true });
</script>

<template>
  <main class="main-layout">
    <div class="outlet">
      <header class="page-header">
        <h1>Models</h1>
      </header>

      <HelixContextBar>
        <div class="tabs mb-20">
          <button
            v-for="t in ([['providers', 'Providers'], ['models', 'Models'], ['virtual', 'Virtual models']] as [Tab, string][])"
            :key="t[0]"
            type="button"
            :class="['tab', { active: tab === t[0] }]"
            @click="tab = t[0]"
          >
            {{ t[1] }}
          </button>
        </div>

        <Banner
          v-if="actionError"
          color="error"
        >
          {{ actionError }}
        </Banner>

        <!-- ── Providers ──────────────────────────────────────────────── -->
        <template v-if="tab === 'providers'">
          <div class="toolbar mb-10">
            <p class="text-muted">
              OpenAI-compatible endpoints Helix calls. Helix creates a model entity for each model a provider serves.
            </p>
            <button
              v-if="!showForm"
              class="btn role-primary"
              type="button"
              @click="openForm"
            >
              Add provider
            </button>
          </div>

          <section
            v-if="showForm"
            class="panel mb-20"
          >
            <h3>Add provider</h3>
            <div
              v-if="aifEndpoints.length"
              class="mb-10"
            >
              <label class="text-muted">From an AI Factory workload</label>
              <select
                :value="aifSource"
                @change="pickAifEndpoint(($event.target as HTMLSelectElement).value)"
              >
                <option value="">
                  None, enter a URL
                </option>
                <option
                  v-for="ep in aifEndpoints"
                  :key="endpointKey(ep)"
                  :value="endpointKey(ep)"
                >
                  {{ ep.workloadName }}: {{ ep.component }} ({{ ep.service }}.{{ ep.namespace }}:{{ ep.port }}){{ ep.clusterId !== selected?.clusterId ? ` · cluster ${ ep.clusterId }` : '' }}
                </option>
              </select>
              <Banner
                v-if="pickedEndpoint?.exposeCommand"
                color="warning"
              >
                This engine runs on another cluster behind a ClusterIP Service, which Helix cannot reach. Expose it
                (lab: a NodePort), then enter <code>http://&lt;node address&gt;:&lt;node port&gt;</code> as the Host URL:
                <pre>{{ pickedEndpoint.exposeCommand }}</pre>
              </Banner>
            </div>
            <div class="form-grid">
              <LabeledInput
                v-model:value="form.name"
                label="Name"
                required
              />
              <LabeledInput
                v-model:value="form.hostUrl"
                label="Host URL"
                placeholder="http://my-model.my-ns.svc.cluster.local:8000"
                required
              />
              <LabeledInput
                v-model:value="form.apiKey"
                label="API key (optional)"
                type="password"
              />
              <LabeledInput
                v-model:value="form.description"
                label="Description (optional)"
              />
            </div>
            <p class="text-muted small mt-5">
              The host URL is the server root, without /v1. An API key is stored as a Helix secret named after the provider.
            </p>
            <Banner
              v-if="modelsError"
              color="warning"
            >
              {{ modelsError }}. Every model the endpoint serves will be enabled.
            </Banner>
            <div
              v-if="servedModels.length"
              class="mt-10"
            >
              <label class="text-muted">Models to enable</label>
              <div class="model-checks">
                <label
                  v-for="id in servedModels"
                  :key="id"
                >
                  <input
                    type="checkbox"
                    :checked="enabledModels.includes(id)"
                    @change="toggleModel(id)"
                  > {{ id }}
                </label>
              </div>
            </div>
            <div class="form-actions mt-20">
              <span
                v-if="formProblem && (form.name || form.hostUrl)"
                class="text-muted small"
              >{{ formProblem }}</span>
              <button
                class="btn role-secondary"
                type="button"
                @click="showForm = false"
              >
                Cancel
              </button>
              <button
                class="btn role-primary"
                type="button"
                :disabled="!canSave || (servedModels.length > 0 && !enabledModels.length)"
                @click="saveProvider"
              >
                <i
                  v-if="saving"
                  class="icon icon-spinner icon-spin"
                /> Create
              </button>
            </div>
          </section>

          <Banner
            v-if="providerPoll.error.value"
            color="error"
          >
            {{ providerPoll.error.value }}
          </Banner>
          <div
            v-else-if="!providerPoll.data.value"
            class="panel-empty"
          >
            <i class="icon icon-spinner icon-spin" /> Loading providers…
          </div>
          <div
            v-else-if="!providers.length"
            class="panel-empty"
          >
            No providers in workspace {{ workspace }}.
          </div>
          <table
            v-else
            class="table"
            aria-label="Model providers"
          >
            <thead>
              <tr>
                <th>Name</th>
                <th>Status</th>
                <th>Host URL</th>
                <th>Runs on</th>
                <th>Models</th>
                <th>API key secret</th>
                <th />
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="p in providers"
                :key="p.name"
              >
                <td class="col-name">
                  {{ p.name }}
                </td>
                <td>
                  <BadgeState
                    :color="statusColor(p.status)"
                    :label="p.status || 'UNKNOWN'"
                  />
                  <div
                    v-if="p.status_message && p.status !== 'READY'"
                    class="text-muted small"
                  >
                    {{ p.status_message }}
                  </div>
                </td>
                <td class="mono">
                  {{ p.host_url }}
                </td>
                <td>{{ whereProvider(p) }}</td>
                <td>
                  <template v-if="p.enabled_models?.length">
                    {{ p.enabled_models.join(', ') }}
                  </template>
                  <span
                    v-else
                    class="text-muted"
                  >all served ({{ p.served_models?.length ?? 0 }})</span>
                </td>
                <td>{{ p.api_key_secret_name || '—' }}</td>
                <td class="col-actions">
                  <button
                    class="btn btn-sm role-secondary"
                    type="button"
                    @click="removeProvider(p)"
                  >
                    Delete
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </template>

        <!-- ── Models ─────────────────────────────────────────────────── -->
        <template v-else-if="tab === 'models'">
          <div class="toolbar mb-10">
            <input
              v-model="search"
              class="search"
              type="search"
              placeholder="Filter by name or base model"
            >
            <button
              class="btn role-secondary"
              type="button"
              :disabled="listLoading"
              @click="loadLists"
            >
              <i :class="['icon', listLoading ? 'icon-spinner icon-spin' : 'icon-refresh']" /> Refresh
            </button>
          </div>
          <Banner
            v-if="listError"
            color="error"
          >
            {{ listError }}
          </Banner>
          <div
            v-else-if="!filteredModels.length"
            class="panel-empty"
          >
            {{ listLoading ? 'Loading models…' : `No models in workspace ${ workspace }.` }}
          </div>
          <template v-else>
            <table
              class="table"
              aria-label="Models"
            >
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Served as</th>
                  <th>Providers</th>
                  <th>Runs on</th>
                  <th>Format</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="m in pagedModels"
                  :key="m.name"
                >
                  <td class="col-name">
                    {{ m.name }}
                  </td>
                  <td class="mono">
                    {{ m.api_endpoint?.model_id || m.base_model || '—' }}
                  </td>
                  <td>{{ (m.model_providers || []).join(', ') || '—' }}</td>
                  <td>{{ whereModel(m.workspace, m.name) }}</td>
                  <td>{{ m.backend_format || '—' }}</td>
                  <td class="col-actions">
                    <button
                      class="btn btn-sm role-secondary"
                      type="button"
                      @click="chatWith(m.name)"
                    >
                      Chat
                    </button>
                  </td>
                </tr>
              </tbody>
            </table>
            <div
              v-if="pageCount > 1"
              class="pager mt-10"
            >
              <button
                class="btn btn-sm role-secondary"
                type="button"
                :disabled="page <= 1"
                @click="page--"
              >
                Previous
              </button>
              <span class="text-muted">Page {{ page }} of {{ pageCount }} · {{ filteredModels.length }} models</span>
              <button
                class="btn btn-sm role-secondary"
                type="button"
                :disabled="page >= pageCount"
                @click="page++"
              >
                Next
              </button>
            </div>
          </template>
        </template>

        <!-- ── Virtual models ─────────────────────────────────────────── -->
        <template v-else>
          <p class="text-muted mb-10">
            Routing names the inference gateway serves. Helix creates one per model entity; guardrails and middleware attach here.
          </p>
          <Banner
            v-if="listError"
            color="error"
          >
            {{ listError }}
          </Banner>
          <div
            v-else-if="!virtualModels.length"
            class="panel-empty"
          >
            {{ listLoading ? 'Loading virtual models…' : `No virtual models in workspace ${ workspace }.` }}
          </div>
          <table
            v-else
            class="table"
            aria-label="Virtual models"
          >
            <thead>
              <tr>
                <th>Name</th>
                <th>Default model</th>
                <th>Origin</th>
                <th>Runs on</th>
                <th>Guardrails</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="v in virtualModels"
                :key="v.name"
              >
                <td class="col-name">
                  {{ v.name }}
                </td>
                <td class="mono">
                  {{ v.default_model_entity || '—' }}
                </td>
                <td>{{ v.autoprovisioned ? 'Automatic' : 'Manual' }}</td>
                <td>{{ whereModel(v.workspace, v.name) }}</td>
                <td>{{ v.guardrail_config_ids?.length || 0 }}</td>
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

.toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;

  p { margin: 0; }
}

.search { max-width: 360px; }

.panel {
  background: var(--body-bg);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 16px;

  h3 { margin: 0 0 12px; font-size: 15px; font-weight: 600; }
  select { width: auto; }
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

.model-checks {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 20px;
  font-family: monospace;
  font-size: 13px;

  label { display: flex; align-items: center; gap: 6px; }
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
.col-actions { text-align: right; }
.mono { font-family: monospace; font-size: 13px; }
.small { font-size: 13px; }

.pager {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 12px;
}
</style>
