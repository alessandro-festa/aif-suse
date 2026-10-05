<script lang="ts" setup>
// Runtimes: the clusters the central Agentic Platform can place agents and
// models on. One row per cluster: its OpenShell gateway, engine, how central
// Helix reaches it, and how many agent deployments run there.
import { ref, computed, watch, getCurrentInstance } from 'vue';
import { Banner }     from '@components/Banner';
import { BadgeState } from '@components/BadgeState';
import Loading        from '@shell/components/Loading';
import HelixContextBar from '../../components/helix/HelixContextBar.vue';
import { PRODUCT, PAGE_TYPES } from '../../config/suseai';
import { listAIWorkloads } from '../../utils/operator-api';
import { getAllClusters } from '../../services/rancher-apps';
import { listAll } from '../../services/helix/models';
import { listDeployments, type AgentDeployment } from '../../services/helix/agent-deployments';
import { listAgents, type HelixAgent } from '../../services/helix/agents';
import { fetchModelLocations, fetchObservedModels, type ModelLocation, type ObservedModel } from '../../services/helix/placement';
import RuntimeDetail from '../../components/helix/runtimes/RuntimeDetail.vue';
import type { AIWorkload } from '../../types/aiworkload-types';
import {
  buildRuntimes, fetchHelixConfig, parseHelixConfig, runtimeState, runtimeStateColor, fetchNodeAddresses, type Runtime, type HelixAgentDefaults,
} from '../../services/helix/runtimes';
import type { HelixInstance } from '../../services/helix/helix-client';
import { useHelixInstance } from '../../composables/useHelixInstance';
import { useHelixWorkspace } from '../../composables/useHelixWorkspace';

const vm      = getCurrentInstance()!.proxy as any;
const cluster = (vm.$route?.params?.cluster as string) || '_';

const { selected } = useHelixInstance(vm.$store);
const { workspace } = useHelixWorkspace(selected);

const loading  = ref(false);
const error    = ref('');
const runtimes = ref<Runtime[]>([]);
const agents   = ref<HelixAgentDefaults>({});
const workloadList = ref<AIWorkload[]>([]);
const deploymentList = ref<AgentDeployment[]>([]);
const agentList = ref<HelixAgent[]>([]);
const observed  = ref<Record<string, ObservedModel[]>>({});
const locations = ref<Record<string, ModelLocation[]>>({});
const openCluster = ref('');

async function load(inst: HelixInstance | null, ws: string) {
  if (!inst) return;
  loading.value = true;
  error.value = '';
  try {
    const [wl, clusters, cfg, deployments] = await Promise.all([
      listAIWorkloads(),
      getAllClusters(vm.$store),
      fetchHelixConfig(vm.$store, inst).catch(() => ''),
      listAll(p => listDeployments(inst, ws, p)).catch(() => []),
    ]);
    const parsed = parseHelixConfig(cfg);
    agents.value = parsed.agents;
    workloadList.value = wl.items || [];
    deploymentList.value = deployments as AgentDeployment[];
    runtimes.value = buildRuntimes({
      workloads: wl.items || [], clusters, executors: parsed.executors, deployments, helixClusterId: inst.clusterId,
    });
    // Placement details for the panels: which cluster serves each model, what each agent really used.
    const nodeAddresses = Object.fromEntries(await Promise.all(clusters.map(async c => [c.id, await fetchNodeAddresses(vm.$store, c.id).catch(() => [])] as const)));
    const [locs, obs, ags] = await Promise.all([
      fetchModelLocations(inst, ws, inst.clusterId, clusters, nodeAddresses).catch(() => ({})),
      fetchObservedModels(inst, ws).catch(() => ({})),
      listAll(p => listAgents(inst, ws, p)).catch(() => []),
    ]);
    locations.value = locs;
    observed.value = obs;
    agentList.value = ags;
  } catch (e: any) {
    error.value = e?.message || String(e);
  } finally {
    loading.value = false;
  }
}

watch([selected, workspace], ([inst, ws]) => load(inst as HelixInstance | null, ws as string), { immediate: true });

const labExceptions = computed(() => runtimes.value.filter(r => r.labAuthException));

function addRoute(r?: Runtime) {
  return {
    name:   `c-cluster-${ PRODUCT }-helix-runtime-add`,
    params: { cluster },
    query:  r ? (r.workloadName ? { connect: r.workloadName, namespace: r.workloadNamespace } : { target: r.clusterId }) : {},
  };
}

function gatewayLabel(r: Runtime): string {
  if (!r.workloadName) return '—';
  if (r.central) return 'in-cluster';
  return r.gatewayEndpoint || (r.addresses[0] ? `${ r.addresses[0] } (not connected)` : 'address unknown');
}
</script>

<template>
  <div>
    <div class="header mb-10">
      <h1>Runtimes</h1>
      <div class="actions">
        <button
          class="btn role-secondary"
          :disabled="loading"
          @click="load(selected, workspace)"
        >
          <i class="icon icon-refresh" /> Refresh
        </button>
        <router-link
          class="btn role-primary"
          :to="addRoute()"
        >
          Add runtime
        </router-link>
      </div>
    </div>
    <p class="text-muted mb-20">
      Clusters the Agentic Platform runs agents and models on. The central cluster runs Helix and its own
      OpenShell gateway; a remote runtime is an OpenShell gateway, and optionally an inference engine, on a
      downstream cluster that central Helix reaches over mTLS.
    </p>

    <HelixContextBar>
      <Loading v-if="loading && !runtimes.length" />
      <Banner
        v-else-if="error"
        color="error"
      >
        {{ error }}
      </Banner>
      <template v-else>
        <Banner
          v-if="labExceptions.length"
          color="warning"
        >
          Lab exception on {{ labExceptions.map(r => r.clusterName).join(', ') }}: the gateway accepts
          unauthenticated users (mTLS still required), because Helix does not send a user token yet.
          Do not use this outside a lab.
        </Banner>

        <table class="table runtimes">
          <thead>
            <tr>
              <th>Cluster</th>
              <th>State</th>
              <th>Gateway</th>
              <th>Engine</th>
              <th>Helix executor</th>
              <th>Agents</th>
              <th />
            </tr>
          </thead>
          <tbody>
            <template
              v-for="r in runtimes"
              :key="r.clusterId"
            >
            <tr
              :class="{ clickable: !!r.workloadName, open: openCluster === r.clusterId }"
              @click="r.workloadName && (openCluster = openCluster === r.clusterId ? '' : r.clusterId)"
            >
              <td>
                <i
                  v-if="r.workloadName"
                  :class="['icon', openCluster === r.clusterId ? 'icon-chevron-down' : 'icon-chevron-right']"
                />
                <strong>{{ r.clusterName }}</strong>
                <span
                  v-if="r.central"
                  class="text-muted"
                > · central</span>
                <div
                  v-if="r.workloadName"
                  class="text-muted small"
                >
                  {{ r.workloadNamespace }}/{{ r.workloadName }}
                </div>
              </td>
              <td>
                <BadgeState
                  :color="runtimeStateColor(runtimeState(r))"
                  :label="runtimeState(r)"
                />
                <div
                  v-if="r.gatewayMessage && runtimeState(r) === 'Failed'"
                  class="text-error small"
                >
                  {{ r.gatewayMessage }}
                </div>
              </td>
              <td>
                {{ gatewayLabel(r) }}
                <div
                  v-if="r.serviceDomain"
                  class="text-muted small"
                >
                  *.{{ r.serviceDomain }}
                </div>
              </td>
              <td>{{ r.engines.length ? r.engines.join(', ') : '—' }}</td>
              <td>
                {{ r.executor || '—' }}
                <span
                  v-if="r.executor && r.executor === agents.dockerExecutor"
                  class="text-muted small"
                > (default)</span>
              </td>
              <td>{{ r.workloadName ? r.agents : '—' }}</td>
              <td class="row-actions">
                <router-link
                  v-if="!r.workloadName"
                  :to="addRoute(r)"
                >
                  Add runtime
                </router-link>
                <router-link
                  v-else-if="runtimeState(r) === 'Not connected'"
                  :to="addRoute(r)"
                  @click.stop
                >
                  Connect to Helix
                </router-link>
              </td>
            </tr>
            <tr
              v-if="openCluster === r.clusterId"
              class="detail-row"
            >
              <td colspan="7">
                <RuntimeDetail
                  :runtime="r"
                  :runtimes="runtimes"
                  :workloads="workloadList"
                  :deployments="deploymentList"
                  :agents="agentList"
                  :observed="observed"
                  :locations="locations"
                  :default-executor="agents.dockerExecutor || ''"
                />
              </td>
            </tr>
            </template>
          </tbody>
        </table>
        <p class="text-muted small mt-10">
          Agents are attributed to a runtime by the domain of their endpoint or by the executor they were
          deployed with. Traces from remote agents go to {{ agents.gatewayUrlOverride || 'the Helix Service' }}.
        </p>
      </template>
    </HelixContextBar>
  </div>
</template>

<style lang="scss" scoped>
.header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  .actions { display: flex; gap: 10px; }
}
.runtimes td { vertical-align: top; }
.small { font-size: 0.85em; }
.row-actions { white-space: nowrap; }
.clickable { cursor: pointer; }
.open td { border-bottom: none; }
.detail-row td { padding-top: 0; }
</style>
