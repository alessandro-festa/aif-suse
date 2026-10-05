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
    <!-- What matters at a glance -->
    <div class="summary">
      <span>
        Agents here use
        <strong v-if="route">{{ route.model }}</strong>
        <em v-else class="text-muted">an unrecorded model</em>
        <span v-if="routeWhere" class="text-muted"> · runs on {{ routeWhere }}</span>
        <span v-if="route && !route.applied" class="tag">set by hand</span>
      </span>
      <span class="sep">|</span>
      <span>{{ here.length }} agent{{ here.length === 1 ? '' : 's' }}</span>
      <span class="sep">|</span>
      <span>{{ servedHere.length }} model{{ servedHere.length === 1 ? '' : 's' }} served here</span>
    </div>

    <div class="cols">
      <section>
        <h5>Agents</h5>
        <p v-if="!here.length" class="text-muted">None.</p>
        <ul v-else class="lean">
          <li v-for="d in here" :key="d.name">
            <BadgeState :color="statusColor(d.status)" :label="d.status" />
            <span class="name" :title="`Agent ${ d.agent }`">{{ d.name }}</span>
            <span
              v-if="(observed[d.agent] || [])[0]"
              class="text-muted"
              :title="(observed[d.agent] || []).map(o => `${ o.model }: ${ o.calls } call(s), last ${ fmt(o.lastSeen) }, on ${ locationsLabel(locations[o.model]) }`).join('\n')"
            >
              → {{ observed[d.agent][0].model }}
              <i
                v-if="!configured(d.agent).includes(observed[d.agent][0].model)"
                class="icon icon-info text-warning"
                :title="`Configured: ${ configured(d.agent).join(', ') || 'none' }. In a sandbox the agent uses the runtime's inference route.`"
              />
            </span>
            <span v-else class="text-muted">→ no traces yet</span>
          </li>
        </ul>
      </section>
      <section>
        <h5>Models served here</h5>
        <p v-if="!servedHere.length" class="text-muted">
          None{{ runtime.engines.length ? ` (${ runtime.engines.join(', ') } is not a Helix provider yet)` : '' }}.
        </p>
        <ul v-else class="lean">
          <li v-for="m in servedHere" :key="m.id" :title="m.locs.map(l => l.hostUrl).join(', ')">
            <span class="name">{{ m.id }}</span>
            <span class="text-muted">via {{ m.locs.map(l => l.provider.split('/').pop()).join(', ') }}</span>
          </li>
        </ul>
      </section>
    </div>

    <details class="connection">
      <summary>Connection details</summary>
      <dl>
        <dt>Reached at</dt>
        <dd>{{ runtime.central ? 'in-cluster Service' : (runtime.gatewayEndpoint || 'not connected') }}</dd>
        <template v-if="runtime.serviceDomain">
          <dt>Service domain</dt><dd><code>*.{{ runtime.serviceDomain }}</code></dd>
        </template>
        <template v-if="runtime.addresses.length">
          <dt>Node addresses</dt><dd>{{ runtime.addresses.join(', ') }}</dd>
        </template>
        <dt>Helix executor</dt>
        <dd>{{ runtime.executor || '—' }}<span v-if="runtime.executor && runtime.executor === defaultExecutor" class="text-muted"> (default)</span></dd>
        <template v-if="clientSecret">
          <dt>Client certificate</dt><dd><code>{{ clientSecret }}</code></dd>
        </template>
        <dt>User auth</dt>
        <dd>{{ runtime.labAuthException ? 'lab exception (mTLS only)' : (runtime.central ? 'in-cluster' : 'mTLS + user token') }}</dd>
        <template v-if="route">
          <dt>Inference route</dt><dd><code>{{ route.provider }}</code> · {{ route.baseUrl }}</dd>
        </template>
      </dl>
    </details>
  </div>
</template>

<style lang="scss" scoped>
.runtime-detail { padding: 10px 14px; border-left: 3px solid var(--primary); background: var(--box-bg); margin: 4px 0 12px; }
.summary { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 10px; }
.sep { color: var(--border); }
.tag { margin-left: 6px; font-size: 0.75em; padding: 1px 6px; border-radius: 8px; background: var(--warning-banner-bg, #fff3cd); }
.cols { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; }
h5 { margin: 0 0 6px; text-transform: uppercase; font-size: 0.75em; letter-spacing: 0.05em; color: var(--muted); }
.lean { list-style: none; margin: 0; padding: 0; li { display: flex; gap: 8px; align-items: center; padding: 3px 0; } }
.name { font-family: monospace; }
.connection { margin-top: 10px; font-size: 0.9em; summary { cursor: pointer; color: var(--link); } }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 4px 12px; margin: 8px 0 0; }
dt { color: var(--muted); }
</style>
