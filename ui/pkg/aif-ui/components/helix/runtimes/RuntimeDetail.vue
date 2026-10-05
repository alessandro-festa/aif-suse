<script lang="ts" setup>
// Detail of one runtime: how central Helix reaches its gateway, the model its
// agents really use (inference.local), the agents running there and the
// models it serves.
import { computed } from 'vue';
import { BadgeState } from '@components/BadgeState';
import type { AIWorkload } from '../../../types/aiworkload-types';
import type { Runtime } from '../../../services/helix/runtimes';
import type { AgentDeployment } from '../../../services/helix/agent-deployments';
import { agentSummary, type HelixAgent } from '../../../services/helix/agents';
import {
  deploymentRuntime, runtimeRoute, runtimeWorkload, locationsLabel, type ModelLocation, type ObservedModel,
} from '../../../services/helix/placement';
import { RUNTIME_BLUEPRINT } from '../../../services/helix/runtimes';

const props = defineProps<{
  runtime:         Runtime;
  runtimes:        Runtime[];
  workloads:       AIWorkload[];
  deployments:     AgentDeployment[];
  agents:          HelixAgent[];
  observed:        Record<string, ObservedModel[]>;
  locations:       Record<string, ModelLocation[]>;
  defaultExecutor: string;
}>();

const workload = computed(() => runtimeWorkload(props.runtime, props.workloads));
const route = computed(() => runtimeRoute(workload.value));
const routeWhere = computed(() => {
  if (!route.value) return '';
  const locs = props.locations[route.value.model];
  if (locs?.length) return locationsLabel(locs);
  // A model on the runtime's own engine (e.g. "qwen2.5:1.5b" via ollama-local)
  return route.value.provider.endsWith('-local') ? `${ props.runtime.clusterName } (${ route.value.provider.replace(/-local$/, '') })` : '';
});

const here = computed(() => props.deployments.filter(d => deploymentRuntime(d, props.runtimes, props.defaultExecutor)?.clusterId === props.runtime.clusterId));
const configured = (agent: string) => agentSummary(props.agents.find(a => a.name === agent) || { config: {} } as any).models;

const servedHere = computed(() => Object.entries(props.locations)
  .filter(([, locs]) => locs.some(l => l.clusterId === props.runtime.clusterId))
  .map(([id, locs]) => ({ id, locs: locs.filter(l => l.clusterId === props.runtime.clusterId) }))
  .sort((a, b) => a.id.localeCompare(b.id)));

const clientSecret = computed(() => (props.runtime.blueprintName === RUNTIME_BLUEPRINT && props.runtime.workloadName ? `${ props.runtime.workloadNamespace }/${ props.runtime.workloadName }-openshell-client` : ''));
const statusColor = (s?: string) => (s === 'running' ? 'bg-success' : s === 'failed' ? 'bg-error' : 'bg-info');
const fmt = (iso: string) => (iso ? new Date(iso.endsWith('Z') ? iso : `${ iso }Z`).toLocaleString() : '—');
</script>

<template>
  <div class="runtime-detail">
    <div class="cols">
      <section>
        <h4>Gateway</h4>
        <dl>
          <dt>Reached at</dt>
          <dd>{{ runtime.central ? 'in-cluster Service' : (runtime.gatewayEndpoint || '— (not connected)') }}</dd>
          <template v-if="runtime.serviceDomain">
            <dt>Service domain</dt><dd><code>*.{{ runtime.serviceDomain }}</code></dd>
          </template>
          <template v-if="runtime.addresses.length">
            <dt>Node addresses</dt><dd>{{ runtime.addresses.join(', ') }}</dd>
          </template>
          <dt>Helix executor</dt>
          <dd>{{ runtime.executor || '—' }}<span v-if="runtime.executor && runtime.executor === defaultExecutor" class="text-muted"> (default for docker deployments)</span></dd>
          <template v-if="clientSecret">
            <dt>Helix client certificate</dt><dd><code>{{ clientSecret }}</code> (operator-issued)</dd>
          </template>
          <dt>User auth</dt>
          <dd>{{ runtime.labAuthException ? 'lab exception: unauthenticated users accepted (mTLS required)' : (runtime.central ? 'in-cluster' : 'mTLS + user token') }}</dd>
        </dl>
      </section>
      <section>
        <h4>Model for agents here (<code>inference.local</code>)</h4>
        <template v-if="route">
          <p><strong>{{ route.model }}</strong> via <code>{{ route.provider }}</code></p>
          <p v-if="routeWhere" class="text-muted">Runs on: {{ routeWhere }}</p>
          <p class="text-muted small">{{ route.applied ? 'Set by the runtime (openshell-runtime-config).' : 'Recorded on the runtime and applied by hand (lab).' }} {{ route.baseUrl }}</p>
        </template>
        <p v-else class="text-muted">
          Not recorded. {{ runtime.central ? 'The central gateway\'s route is set with the openshell CLI after install.' : 'Set it with the Add runtime form or by hand (lab runbook, section 6).' }}
          The agents' own config model is ignored inside a sandbox; the traces below show what they really used.
        </p>
      </section>
    </div>

    <section>
      <h4>Agents running here ({{ here.length }})</h4>
      <p v-if="!here.length" class="text-muted">None.</p>
      <table v-else class="table small">
        <thead>
          <tr><th>Deployment</th><th>Agent</th><th>Status</th><th>Configured model</th><th>Models really used (traces)</th></tr>
        </thead>
        <tbody>
          <tr v-for="d in here" :key="d.name">
            <td class="mono">{{ d.name }}<div v-if="d.executor" class="text-muted">executor {{ d.executor }}</div></td>
            <td>{{ d.agent }}</td>
            <td><BadgeState :color="statusColor(d.status)" :label="d.status" /></td>
            <td>{{ configured(d.agent).join(', ') || '—' }}</td>
            <td>
              <div v-for="o in (observed[d.agent] || [])" :key="o.model">
                {{ o.model }} <span class="text-muted">· {{ locationsLabel(locations[o.model]) }} · {{ o.calls }} call{{ o.calls === 1 ? '' : 's' }} · last {{ fmt(o.lastSeen) }}</span>
              </div>
              <span v-if="!(observed[d.agent] || []).length" class="text-muted">no traces yet</span>
            </td>
          </tr>
        </tbody>
      </table>
      <p class="text-muted small">Models really used are per agent (all its deployments), from its LLM spans.</p>
    </section>

    <section>
      <h4>Models served from this cluster ({{ servedHere.length }})</h4>
      <p v-if="!servedHere.length" class="text-muted">
        No Helix model is served from here{{ runtime.engines.length ? ` (engine ${ runtime.engines.join(', ') } is not registered as a Helix provider)` : '' }}.
      </p>
      <table v-else class="table small">
        <thead><tr><th>Model</th><th>Provider</th><th>Endpoint</th></tr></thead>
        <tbody>
          <tr v-for="m in servedHere" :key="m.id">
            <td>{{ m.id }}</td>
            <td>{{ m.locs.map(l => l.provider).join(', ') }}</td>
            <td class="mono">{{ m.locs.map(l => l.hostUrl).join(', ') }}</td>
          </tr>
        </tbody>
      </table>
    </section>
  </div>
</template>

<style lang="scss" scoped>
.runtime-detail { padding: 12px 16px; border: 1px solid var(--border); border-radius: 4px; margin: 8px 0 16px; }
.cols { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 4px 12px; margin: 0; }
dt { color: var(--muted); }
.small { font-size: 0.85em; }
.mono { font-family: monospace; }
section { margin-bottom: 12px; }
</style>
