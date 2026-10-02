<script lang="ts" setup>
import { ref, computed, watch, onMounted, getCurrentInstance } from 'vue';
import { Banner }     from '@components/Banner';
import { BadgeState } from '@components/BadgeState';
import Loading        from '@shell/components/Loading';
import { checkOperatorConnection, getConnectionError } from '../../utils/operator-config';
import OperatorErrorBanner from '../../components/OperatorErrorBanner.vue';
import { listBlueprints, groupBlueprintsByFamily, latestVersion } from '../../utils/blueprint-api';
import type { Blueprint } from '../../types/blueprint-types';
import { PRODUCT, PAGE_TYPES } from '../../config/suseai';
import { getClusters } from '../../services/cluster-service';
import type { ClusterInfo } from '../../types/rancher-types';
import { helixInstanceKey } from '../../services/helix/helix-client';
import { HELIX_COMPONENT } from '../../services/helix/instances';
import {
  fetchClusterFacts, fetchHelixStatus, fetchHelixClusterInfo, checkHelixVersion, helixPreflight,
  SUPPORTED_HELIX_MINOR, GPU_RESOURCE,
  type ClusterFacts, type HelixClusterInfo, type HelixStatus,
} from '../../services/helix/capabilities';
import { useHelixInstance } from '../../composables/useHelixInstance';
import { useHelixWorkspace } from '../../composables/useHelixWorkspace';
import { useJobPolling } from '../../composables/useJobPolling';

const vm      = getCurrentInstance()!.proxy as any;
const router  = vm.$router;
const cluster = (vm.$route?.params?.cluster as string) || '_';

const loading       = ref(true);
const operatorError = ref<string | null>(null);
const blueprints    = ref<Blueprint[]>([]);
const clusters      = ref<ClusterInfo[]>([]);

const { instances, pending, selected, selectedKey, error: discoveryError, select, refresh: refreshInstances } = useHelixInstance(vm.$store);
const { workspaces, workspace, error: workspaceError, select: selectWorkspace } = useHelixWorkspace(selected);

// ── Enable: Blueprints that install the nemo-helix chart ────────────────────
const helixBlueprints = computed(() => {
  const out: Blueprint[] = [];
  for (const versions of groupBlueprintsByFamily(blueprints.value).values()) {
    const active = versions.filter(bp => !bp.spec.deprecated);
    if (!active.length) continue;
    const latest = latestVersion(active);
    if ((latest.spec.components || []).some(c => c.chartName === HELIX_COMPONENT)) out.push(latest);
  }
  // The bundled NVIDIA Blueprint first
  return out.sort((a, b) => Number(b.spec.source === 'Nvidia') - Number(a.spec.source === 'Nvidia'));
});

function familyOf(bp: Blueprint): string {
  return bp.metadata.labels?.['ai-factory.suse.com/blueprint-name'] || bp.metadata.name;
}

function enable(bp: Blueprint) {
  router.push({
    name:   `c-cluster-${ PRODUCT }-blueprint-install`,
    params: { cluster },
    query:  { name: familyOf(bp), version: bp.spec.version },
  });
}

// ── Preflight (not enabled yet) ─────────────────────────────────────────────
const preflightCluster = ref('local');
const preflightFacts   = ref<ClusterFacts | null>(null);
const preflightError   = ref<string | null>(null);
const preflightChecks  = computed(() => (preflightFacts.value ? helixPreflight(preflightFacts.value) : []));

async function runPreflight() {
  preflightError.value = null;
  preflightFacts.value = null;
  try {
    preflightFacts.value = await fetchClusterFacts(vm.$store, preflightCluster.value);
  } catch (e: any) {
    preflightError.value = e?.message || `Cannot read nodes and storage classes on ${ preflightCluster.value }`;
  }
}

// ── Enabled: selected instance ──────────────────────────────────────────────
const clusterInfo  = ref<HelixClusterInfo | null>(null);
const facts        = ref<ClusterFacts | null>(null);
const versionCheck = computed(() => checkHelixVersion(clusterInfo.value?.platform_version));

const statusPoll = useJobPolling<HelixStatus>(
  () => fetchHelixStatus(selected.value!),
  s => s.status !== 'healthy' || (s.services?.not_ready?.length ?? 0) > 0,
);
const status      = computed(() => statusPoll.data.value);
const readyList   = computed(() => [...(status.value?.services?.ready || [])].sort());
const notReady    = computed(() => [...(status.value?.services?.not_ready || [])].sort());

async function loadInstanceDetails() {
  statusPoll.stop();
  statusPoll.data.value = null;
  clusterInfo.value = null;
  facts.value = null;
  const inst = selected.value;
  if (!inst) return;
  statusPoll.start();
  const [ci, cf] = await Promise.allSettled([
    fetchHelixClusterInfo(inst),
    fetchClusterFacts(vm.$store, inst.clusterId),
  ]);
  clusterInfo.value = ci.status === 'fulfilled' ? ci.value : null;
  facts.value = cf.status === 'fulfilled' ? cf.value : null;
}

watch(() => (selected.value ? helixInstanceKey(selected.value) : ''), loadInstanceDetails, { immediate: true });

function clusterLabel(id: string): string {
  return clusters.value.find(c => c.id === id)?.name || id;
}

function phaseColor(phase: string | undefined): string {
  switch (phase) {
    case 'Running':  return 'bg-success';
    case 'Degraded': return 'bg-warning';
    case 'Failed':   return 'bg-error';
    default:         return 'bg-info';
  }
}

function goTo(pageType: string) {
  router.push({ name: `c-cluster-${ PRODUCT }-${ pageType }`, params: { cluster } });
}

async function refresh() {
  loading.value = true;
  await checkOperatorConnection();
  operatorError.value = getConnectionError();
  if (operatorError.value) {
    loading.value = false;
    return;
  }
  const [bp, cl] = await Promise.all([
    listBlueprints().catch(() => ({ items: [] as Blueprint[] })),
    getClusters(vm.$store).catch(() => [] as ClusterInfo[]),
    refreshInstances(),
  ]);
  blueprints.value = bp.items || [];
  clusters.value = cl;
  loading.value = false;
  if (!instances.value.length && !preflightFacts.value) void runPreflight();
}

onMounted(refresh);
</script>

<template>
  <main class="main-layout">
    <div class="outlet">
      <header class="page-header">
        <div>
          <h1>Agentic Platform</h1>
          <p class="text-muted">
            SUSE AI Factory Agentic Platform, powered by NVIDIA NeMo Helix
          </p>
        </div>
        <button
          class="btn role-secondary"
          :disabled="loading"
          type="button"
          @click="refresh"
        >
          <i
            v-if="loading"
            class="icon icon-spinner icon-spin"
          />
          <i
            v-else
            class="icon icon-refresh"
          />
          Refresh
        </button>
      </header>

      <OperatorErrorBanner
        v-if="operatorError"
        :operator-error="operatorError"
        @retry="refresh"
      />
      <Banner
        v-if="discoveryError"
        color="error"
        class="mb-20"
      >
        {{ discoveryError }}
      </Banner>

      <Loading v-if="loading" />

      <template v-else-if="!operatorError">
        <!-- ── Installs still coming up ────────────────────────────────── -->
        <Banner
          v-for="p in pending"
          :key="`${ p.workload.metadata.namespace }/${ p.workload.metadata.name }/${ p.clusterId }`"
          color="info"
          class="mb-20"
        >
          {{ p.workload.spec.displayName || p.workload.metadata.name }} on {{ clusterLabel(p.clusterId) }} is
          {{ p.workload.status?.phase || 'Pending' }}: the platform API service is not there yet.
        </Banner>

        <!-- ── Not enabled ──────────────────────────────────────────────── -->
        <template v-if="!instances.length">
          <section class="panel mb-20">
            <h3>Enable the Agentic Platform</h3>
            <p class="text-muted mb-10">
              The SUSE AI Factory Agentic Platform, powered by NVIDIA NeMo Helix, builds and improves AI: model providers and a playground,
              evaluations, guardrails, agents, synthetic data and fine-tuning. The control plane runs on CPU;
              fine-tuning and model deployments need GPU nodes.
            </p>
            <p class="text-muted mb-20">
              Enabling installs a Blueprint on one cluster (one platform per cluster). Its pages then appear here,
              working through the Rancher proxy; no ingress is created.
            </p>

            <div
              v-if="!helixBlueprints.length"
              class="panel-empty"
            >
              <i class="icon icon-document" />
              No Blueprint installs the {{ HELIX_COMPONENT }} chart. Check the operator's bundled Blueprints on the Blueprints page.
            </div>
            <div
              v-else
              class="enable-list"
            >
              <div
                v-for="bp in helixBlueprints"
                :key="bp.metadata.name"
                class="enable-row"
              >
                <div>
                  <div class="col-name">
                    {{ bp.spec.displayName }} <span class="version-chip">v{{ bp.spec.version }}</span>
                  </div>
                  <div class="text-muted small">
                    {{ bp.spec.description }}
                  </div>
                </div>
                <button
                  class="btn role-primary"
                  type="button"
                  @click="enable(bp)"
                >
                  Enable
                </button>
              </div>
            </div>
          </section>

          <section class="panel">
            <div class="panel-header">
              <h3>Preflight</h3>
              <div class="preflight-controls">
                <select
                  v-model="preflightCluster"
                  @change="runPreflight"
                >
                  <option
                    v-for="c in clusters"
                    :key="c.id"
                    :value="c.id"
                  >
                    {{ c.name }}
                  </option>
                  <option
                    v-if="!clusters.some(c => c.id === 'local')"
                    value="local"
                  >
                    local
                  </option>
                </select>
                <button
                  class="btn btn-sm role-secondary"
                  type="button"
                  @click="runPreflight"
                >
                  Re-run
                </button>
              </div>
            </div>
            <Banner
              v-if="preflightError"
              color="error"
            >
              {{ preflightError }}
            </Banner>
            <ul
              v-else
              class="check-list"
            >
              <li
                v-for="c in preflightChecks"
                :key="c.id"
              >
                <i :class="['icon', c.status === 'ok' ? 'icon-checkmark text-success' : 'icon-warning text-warning']" />
                <strong>{{ c.label }}:</strong> {{ c.message }}
              </li>
            </ul>
          </section>
        </template>

        <!-- ── Enabled ──────────────────────────────────────────────────── -->
        <template v-else-if="selected">
          <section class="panel mb-20">
            <div class="panel-header">
              <h3>Instance</h3>
              <select
                v-if="instances.length > 1"
                :value="selectedKey || helixInstanceKey(selected)"
                @change="select(($event.target as HTMLSelectElement).value)"
              >
                <option
                  v-for="i in instances"
                  :key="helixInstanceKey(i)"
                  :value="helixInstanceKey(i)"
                >
                  {{ i.displayName }} ({{ clusterLabel(i.clusterId) }})
                </option>
              </select>
            </div>
            <table class="kv-table">
              <tr>
                <th>State</th>
                <td>
                  <BadgeState
                    :color="phaseColor(selected.phase)"
                    :label="selected.phase"
                  />
                </td>
              </tr>
              <tr>
                <th>Workload</th>
                <td>
                  <a
                    href="#"
                    @click.prevent="goTo(PAGE_TYPES.WORKLOADS)"
                  >{{ selected.displayName }}</a>
                  <span class="text-muted"> from Blueprint {{ selected.blueprintName }} v{{ selected.blueprintVersion }}</span>
                </td>
              </tr>
              <tr>
                <th>Cluster</th>
                <td>{{ clusterLabel(selected.clusterId) }} <span class="text-muted">· namespace {{ selected.namespace }} · service {{ selected.service }}:{{ selected.port }}</span></td>
              </tr>
              <tr>
                <th>Version</th>
                <td>
                  <template v-if="clusterInfo">
                    {{ clusterInfo.platform_version }} <span class="text-muted">({{ clusterInfo.revision.slice(0, 8) }})</span>
                  </template>
                  <span
                    v-else
                    class="text-muted"
                  >unknown</span>
                </td>
              </tr>
              <tr>
                <th>Workspace</th>
                <td>
                  <select
                    v-if="workspaces.length"
                    :value="workspace"
                    @change="selectWorkspace(($event.target as HTMLSelectElement).value)"
                  >
                    <option
                      v-for="w in workspaces"
                      :key="w.name"
                      :value="w.name"
                    >
                      {{ w.name }}
                    </option>
                  </select>
                  <span
                    v-else
                    class="text-muted"
                  >{{ workspaceError || workspace }}</span>
                </td>
              </tr>
            </table>
            <Banner
              v-if="clusterInfo && versionCheck === 'unsupported'"
              color="warning"
              class="mt-10"
            >
              This Helix reports version {{ clusterInfo.platform_version }}; these pages are written for {{ SUPPORTED_HELIX_MINOR }}.x. Some pages may fail.
            </Banner>
            <Banner
              v-else-if="clusterInfo && versionCheck === 'dev'"
              color="info"
              class="mt-10"
            >
              Development build of Helix (unversioned, revision {{ clusterInfo.revision.slice(0, 8) }}). Compatibility with {{ SUPPORTED_HELIX_MINOR }}.x is assumed.
            </Banner>
          </section>

          <div class="lower-grid">
            <section class="panel">
              <div class="panel-header">
                <h3>Services</h3>
                <BadgeState
                  v-if="status"
                  :color="status.status === 'healthy' && !notReady.length ? 'bg-success' : 'bg-warning'"
                  :label="`${ readyList.length } ready${ notReady.length ? `, ${ notReady.length } not ready` : '' }`"
                />
              </div>
              <Banner
                v-if="statusPoll.error.value"
                color="error"
              >
                {{ statusPoll.error.value }}
              </Banner>
              <div
                v-else-if="!status"
                class="panel-empty"
              >
                <i class="icon icon-spinner icon-spin" /> Reading /status…
              </div>
              <ul
                v-else
                class="service-list"
              >
                <li
                  v-for="s in notReady"
                  :key="`nr-${ s }`"
                >
                  <i class="icon icon-warning text-warning" /> {{ s }}
                </li>
                <li
                  v-for="s in readyList"
                  :key="s"
                >
                  <i class="icon icon-checkmark text-success" /> {{ s }}
                </li>
              </ul>
            </section>

            <section class="panel">
              <div class="panel-header">
                <h3>Cluster capabilities</h3>
              </div>
              <div
                v-if="!facts"
                class="panel-empty"
              >
                Cannot read the nodes of {{ clusterLabel(selected.clusterId) }}.
              </div>
              <ul
                v-else
                class="check-list"
              >
                <li>
                  <i :class="['icon', facts.gpuAllocatable ? 'icon-checkmark text-success' : 'icon-warning text-warning']" />
                  <strong>GPUs:</strong>
                  <template v-if="facts.gpuAllocatable">
                    {{ facts.gpuAllocatable }} {{ GPU_RESOURCE }} allocatable<template v-if="facts.gpuProducts.length"> ({{ facts.gpuProducts.join(', ') }})</template>. Fine-tuning and model deployments are available.
                  </template>
                  <template v-else>
                    No {{ GPU_RESOURCE }} allocatable on {{ clusterLabel(selected.clusterId) }}. Fine-tuning, model deployments and Safe Synthesizer are disabled.
                  </template>
                </li>
                <li>
                  <i class="icon icon-info" />
                  <strong>Nodes:</strong> {{ facts.nodeCount }} ({{ facts.archs.join(', ') }})
                </li>
              </ul>
            </section>
          </div>
        </template>
      </template>
    </div>
  </main>
</template>

<style lang="scss" scoped>
.page-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 24px;

  h1 { margin: 0; }
}

.lower-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 16px;

  @media (max-width: 800px) {
    grid-template-columns: 1fr;
  }
}

.panel {
  background: var(--body-bg);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 16px;

  h3 { margin: 0 0 12px; font-size: 15px; font-weight: 600; }
}

.panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 12px;

  h3 { margin: 0; }
  select { width: auto; }
}

.panel-empty {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--muted);
  font-size: 14px;
  padding: 20px 0;
}

.enable-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 12px 0;
  border-top: 1px solid var(--border);
}

.col-name { font-weight: 600; }
.small { font-size: 13px; }

.version-chip {
  display: inline-block;
  font-size: 12px;
  padding: 1px 8px;
  border-radius: 10px;
  background: var(--accent-btn);
  margin-left: 6px;
}

.preflight-controls {
  display: flex;
  gap: 8px;
  align-items: center;

  select { width: auto; }
}

.check-list, .service-list {
  list-style: none;
  margin: 0;
  padding: 0;

  li { padding: 4px 0; }
  .icon { margin-right: 6px; }
}

.service-list {
  columns: 2;
  font-family: monospace;
  font-size: 13px;
}

.kv-table {
  width: 100%;

  th {
    text-align: left;
    width: 120px;
    color: var(--muted);
    font-weight: normal;
    padding: 4px 0;
    vertical-align: top;
  }

  td { padding: 4px 0; }
  select { width: auto; }
}
</style>
