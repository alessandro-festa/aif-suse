<script setup lang="ts">
// Engine settings of an NVIDIA Dynamo model (DynamoGraphDeployment), or Deploy on Dynamo for a new one
// (aif-tf PRD-04 TF-EN-010…015, contract docs/contracts/tf-dynamo-models.md). Shows status, worker pods
// (restarts, KAI placement) and the frontend's metrics. Blueprint-owned models are read-only.
import {
  computed, getCurrentInstance, onBeforeUnmount, onMounted, reactive, ref, watch
} from 'vue';
import { Banner } from '@components/Banner';
import Loading from '@shell/components/Loading';
import { clusterName, loadClusterNames } from '../services/clusters';
import {
  ROUTER_MODES, defaultSpec, validateSpec, memoryEstimateGiB, listDynamoModels, detectPlatform, applyDynamoModel, deleteDynamoModel,
  loadMetrics, loadWorkerPods, loadDeviceMemory, cacheClaimName, catalogName,
  type DynamoSpec, type DynamoModel, type DynamoPlatform, type DynamoMetrics,
} from '../services/dynamo';
import {
  listQueues, listGpuNodes, type KaiQueue, type GpuNode
} from '../services/scheduling';

const props = defineProps<{
  /** Edit: the model's cluster, namespace and DGD name. Create: omit name; clusters lists where Dynamo may run. */
  cluster?:      string;
  namespace?:    string;
  name?:         string;
  /** Create: Hugging Face id to start from. */
  initialModel?: string;
  /** Create: candidate clusters (ids). */
  clusters?:     string[];
}>();
const emit = defineEmits<{ close: []; applied: [] }>();

const store = (getCurrentInstance()!.proxy as any).$store;
const creating = computed(() => !props.name);

const loading = ref(true);
const error = ref('');
const notice = ref('');
const cluster = ref(props.cluster || props.clusters?.[0] || '');
const spec = ref<DynamoSpec>(defaultSpec(props.initialModel || '', props.namespace || 'ns-models'));
const current = ref<DynamoModel | null>(null);
const platform = ref<DynamoPlatform | null>(null);
const platforms = reactive<Record<string, DynamoPlatform>>({});
const device = ref<{ gib: number; unified: boolean }>({ gib: 0, unified: false });
const queueInfo = ref<KaiQueue[]>([]);
const nodes = ref<GpuNode[]>([]);
const pods = ref<Awaited<ReturnType<typeof loadWorkerPods>>>([]);
const metrics = ref<DynamoMetrics | null>(null);
const metricsError = ref('');
const dirty = ref(false);
const busy = ref(false);
const errors = ref<string[]>([]);
const readOnly = computed(() => !creating.value && !!current.value && !current.value.uiOwned);
let timer: ReturnType<typeof setInterval> | null = null;

function errMsg(e: any, fallback: string): string {
  const status = e?._status || e?.status;

  if (status === 403) return 'You do not have permission for this action on the cluster.';
  const d = e?.detail || e?.data?.message || e?.message;

  return (typeof d === 'string' && d) || fallback;
}

async function loadPlatform(id: string) {
  if (!id) return;
  const [p, d, q, n] = await Promise.all([
    detectPlatform(store, id, spec.value.namespace), loadDeviceMemory(store, id), listQueues(store, id).catch(() => null), listGpuNodes(store, id),
  ]);

  platforms[id] = p;
  if (id === cluster.value) {
    platform.value = p;
    device.value = d;
    queueInfo.value = q || [];
    nodes.value = n;
  }
}

async function refreshStatus() {
  if (creating.value || !props.name) return;
  try {
    const all = await listDynamoModels(store, cluster.value);

    current.value = all.find(m => m.spec.name === props.name && m.spec.namespace === (props.namespace || m.spec.namespace)) || null;
    pods.value = await loadWorkerPods(store, cluster.value, { name: props.name, namespace: current.value?.spec.namespace || props.namespace || 'ns-models' });
  } catch (e: any) {
    error.value = errMsg(e, 'Cannot read the Dynamo model');
  }
  try {
    metrics.value = await loadMetrics(store, cluster.value, current.value?.spec || { name: props.name, namespace: props.namespace || 'ns-models', servedModel: '' });
    metricsError.value = '';
  } catch (e: any) {
    metricsError.value = errMsg(e, 'The frontend metrics are not reachable');
  }
}

onMounted(async() => {
  try {
    await loadClusterNames(store);
    if (creating.value) {
      await Promise.all((props.clusters || []).map(id => loadPlatform(id).catch(() => null)));
      const firstWithDynamo = (props.clusters || []).find(id => platforms[id]?.installed);

      if (firstWithDynamo) cluster.value = firstWithDynamo;
      platform.value = platforms[cluster.value] || null;
      await loadPlatform(cluster.value).catch(() => null);
    } else {
      await Promise.all([loadPlatform(cluster.value), refreshStatus()]);
      if (current.value) spec.value = JSON.parse(JSON.stringify(current.value.spec));
      else error.value = error.value || `DynamoGraphDeployment ${ props.name } not found on ${ clusterName(cluster.value) }.`;
      timer = setInterval(() => { if (!document.hidden) refreshStatus(); }, 15000);
    }
  } catch (e: any) {
    error.value = errMsg(e, 'Cannot read the cluster');
  } finally {
    loading.value = false;
  }
});
onBeforeUnmount(() => { if (timer) clearInterval(timer); });

watch(cluster, (id) => {
  platform.value = platforms[id] || null;
  loadPlatform(id).catch(() => null);
});

function touch() {
  dirty.value = true;
  notice.value = '';
}

/** New model id: recompute derived fields (name, served name, parsers) while creating. */
function setModel(v: string) {
  const d = defaultSpec(v, spec.value.namespace);

  spec.value = {
    ...spec.value, model: v, name: d.name, servedModel: d.servedModel, displayName: d.displayName, reasoningParser: d.reasoningParser, toolCallParser: d.toolCallParser, languageModelOnly: d.languageModelOnly,
  };
  touch();
}

const gpuChoice = computed({
  get: () => (spec.value.gpu.kind === 'claim' ? `claim:${ spec.value.gpu.claimName }` : 'device'),
  set: (v: string) => {
    spec.value.gpu = v === 'device' ? { kind: 'device' } : { kind: 'claim', claimName: v.slice(6) };
    touch();
  },
});
const claimOptions = computed(() => {
  const c = new Set(platform.value?.claims || []);

  if (spec.value.gpu.kind === 'claim') c.add(spec.value.gpu.claimName);

  return [...c];
});
const queueOptions = computed(() => {
  const q = new Set(platform.value?.queues || []);

  if (spec.value.queue) q.add(spec.value.queue);

  return [...q];
});
const claimQueue = computed(() => (spec.value.gpu.kind === 'claim' ? platform.value?.claimQueues?.[spec.value.gpu.claimName] || '' : ''));
const queueLabel = (name: string) => {
  const q = queueInfo.value.find(x => x.name === name);

  if (!q) return name;
  const who = q.tier ? 'tier' : q.tenant ? `tenant ${ q.tenant }` : '';

  return `${ name } · weight ${ q.weight || '–' }${ who ? ` · ${ who }` : '' }`;
};
const nodeOptions = computed(() => {
  const list = nodes.value.filter(n => n.gpus > 0 || n.name === spec.value.node);

  return list.length ? list : nodes.value;
});
const estimate = computed(() => (device.value.gib ? memoryEstimateGiB(spec.value, device.value.gib) : 0));
const ROUTER_HELP: Record<string, string> = {
  kv:            'KV-aware: sends a request to the worker that already holds its prompt prefix in cache (workers publish KV events).',
  'round-robin': 'Round-robin across workers.',
  random:        'Random worker.',
};

const pct = (v: number | null) => (v === null ? '–' : `${ Math.round(v * 100) }%`);
const ms = (v: number | null) => (v === null ? '–' : v < 1 ? `${ Math.round(v * 1000) } ms` : `${ v.toFixed(2) } s`);
const restarts = computed(() => pods.value.reduce((n, p) => n + p.restarts, 0));

async function doApply() {
  errors.value = validateSpec(spec.value);
  if (creating.value && !platform.value?.installed) errors.value.push(`NVIDIA Dynamo is not installed on ${ clusterName(cluster.value) }. Deploy the tf-engine-dynamo Blueprint there first.`);
  if (errors.value.length) return;
  busy.value = true;
  error.value = '';
  try {
    await applyDynamoModel(store, cluster.value, spec.value, device.value.unified ? 'nvidia-gb10' : 'nvidia-gpu');
    dirty.value = false;
    notice.value = creating.value ?
      `Deploying ${ spec.value.servedModel } on ${ clusterName(cluster.value) }. The first start downloads the weights; it is listed in the catalog now and serves once the worker is ready.` :
      'Applied. The Dynamo operator rolls out the change; the old worker serves until the new one is ready.';
    emit('applied');
    if (creating.value) setTimeout(() => emit('close'), 2500);
    else refreshStatus();
  } catch (e: any) {
    error.value = errMsg(e, 'Apply failed');
  } finally {
    busy.value = false;
  }
}

async function doDelete() {
  if (!window.confirm(`Delete ${ spec.value.servedModel } (DynamoGraphDeployment ${ spec.value.name } and its catalog entry)? Offerings and router rules that use it stop working. The weight cache ${ cacheClaimName(spec.value) } is kept.`)) return;
  busy.value = true;
  try {
    await deleteDynamoModel(store, cluster.value, spec.value);
    emit('applied');
    emit('close');
  } catch (e: any) {
    error.value = errMsg(e, 'Delete failed');
  } finally {
    busy.value = false;
  }
}

function close() {
  if (dirty.value && !window.confirm('Discard the unsaved engine changes?')) return;
  emit('close');
}
</script>

<template>
  <aside
    class="tf-drawer dynamo-drawer"
    role="dialog"
    :aria-label="creating ? 'Deploy on NVIDIA Dynamo' : 'Engine settings'"
  >
    <div class="drawer-header">
      <div class="drawer-title">
        <h3>{{ creating ? 'Deploy on NVIDIA Dynamo' : 'Engine settings' }} <span class="engine-badge">NVIDIA Dynamo</span></h3>
        <div class="text-muted small">
          <template v-if="creating">
            Creates a DynamoGraphDeployment (frontend with the Dynamo router, vLLM workers scheduled by KAI), a weight cache and its catalog entry.
          </template>
          <template v-else>
            DynamoGraphDeployment <code>{{ name }}</code> in <code>{{ spec.namespace }}</code> on <b>{{ clusterName(cluster) }}</b>.
          </template>
        </div>
      </div>
      <button
        class="drawer-close"
        type="button"
        aria-label="Close"
        @click="close"
      >
        <i class="icon icon-close" />
      </button>
    </div>

    <Loading v-if="loading" />
    <template v-else>
      <Banner
        v-if="error"
        color="error"
      >
        {{ error }}
      </Banner>
      <Banner
        v-if="notice"
        color="success"
      >
        {{ notice }}
      </Banner>
      <Banner
        v-if="readOnly"
        color="info"
      >
        Deployed by a Blueprint (Fleet). Change it in the Blueprint values (tf-dynamo-graph); edits here would be reverted.
      </Banner>
      <Banner
        v-if="platform && !platform.installed"
        color="warning"
      >
        NVIDIA Dynamo is not installed on {{ clusterName(cluster) }}. Deploy the <code>tf-engine-dynamo</code> Blueprint (Dynamo operator + KAI Scheduler) there first.
      </Banner>

      <!-- Status -->
      <section v-if="!creating && current">
        <div class="section-head">
          <h4>Status</h4>
          <button
            type="button"
            class="btn btn-sm role-link"
            @click="refreshStatus"
          >
            Refresh
          </button>
        </div>
        <div class="status-line">
          <span :class="current.ready ? 'dot ok' : 'dot warn'" />
          <b>{{ current.ready ? 'Ready' : 'Not ready' }}</b>
          <span
            v-if="current.message"
            class="text-muted"
          >· {{ current.message }}</span>
          <span
            v-for="c in current.components"
            :key="c.name"
            class="text-muted"
          >· {{ c.name }} {{ c.ready }}/{{ c.replicas }}</span>
        </div>
        <table
          v-if="pods.length"
          class="sortable-table pods"
        >
          <thead>
            <tr>
              <th>Pod</th>
              <th>Status</th>
              <th class="num">
                Restarts
              </th>
              <th>Scheduler</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="p in pods"
              :key="p.name"
            >
              <td class="mono">
                {{ p.name }}
              </td>
              <td>
                {{ p.ready ? 'Ready' : p.phase }}
                <div
                  v-if="p.reason"
                  class="text-muted small"
                >
                  {{ p.reason }}
                </div>
              </td>
              <td :class="['num', { 'text-warning': p.restarts }]">
                {{ p.restarts }}
              </td>
              <td>{{ p.scheduler }}</td>
            </tr>
          </tbody>
        </table>
        <p
          v-if="restarts"
          class="text-muted small"
        >
          Workers restart when vLLM finds less free GPU memory than its share at start (other models on the GPU). Lower the GPU memory share or free memory on the node.
        </p>
      </section>

      <!-- Metrics -->
      <section v-if="!creating">
        <h4 class="sub">
          Metrics <span class="text-muted small">(frontend, since start; refreshed every 15 s)</span>
        </h4>
        <p
          v-if="metricsError"
          class="text-muted small"
        >
          {{ metricsError }}
        </p>
        <div
          v-else-if="metrics"
          class="kpis"
        >
          <div class="kpi">
            <span class="v">{{ metrics.requests }}</span><span class="l">Requests</span>
          </div>
          <div class="kpi">
            <span :class="['v', { danger: metrics.errors }]">{{ metrics.errors }}</span><span class="l">Errors</span>
          </div>
          <div class="kpi">
            <span class="v">{{ metrics.inflight }}<small> / {{ metrics.queued }}</small></span><span class="l">In flight / queued</span>
          </div>
          <div class="kpi">
            <span class="v">{{ ms(metrics.ttftAvg) }}</span><span class="l">Avg time to first token</span>
          </div>
          <div class="kpi">
            <span class="v">{{ ms(metrics.itlAvg) }}</span><span class="l">Avg inter-token latency</span>
          </div>
          <div class="kpi">
            <span class="v">{{ pct(metrics.kvHitRate) }}</span><span class="l">KV cache hit rate</span>
          </div>
        </div>
      </section>

      <!-- Settings -->
      <section>
        <h4 class="sub">
          Model
        </h4>
        <fieldset
          :disabled="readOnly"
          class="grid"
        >
          <label v-if="creating">Cluster
            <select
              v-model="cluster"
              class="rs-select"
            >
              <option
                v-for="id in clusters || []"
                :key="id"
                :value="id"
                :disabled="platforms[id] && !platforms[id].installed"
              >
                {{ clusterName(id) }}{{ platforms[id] && !platforms[id].installed ? ' (no Dynamo)' : '' }}
              </option>
            </select>
          </label>
          <label>Hugging Face model
            <input
              :value="spec.model"
              :disabled="!creating"
              placeholder="Qwen/Qwen3.5-2B"
              @input="setModel(($event.target as HTMLInputElement).value.trim())"
            >
          </label>
          <label>Served model name
            <input
              v-model.trim="spec.servedModel"
              @input="touch"
            >
            <span class="hint">The name clients and the router send in <code>model</code>.</span>
          </label>
          <label>Display name
            <input
              v-model="spec.displayName"
              @input="touch"
            >
          </label>
          <label v-if="creating">Resource name
            <input
              v-model.trim="spec.name"
              @input="touch"
            >
            <span class="hint">Frontend Service <code>{{ spec.name }}-frontend</code>, catalog entry <code>{{ catalogName(spec) }}</code>.</span>
          </label>
        </fieldset>

        <h4 class="sub">
          Serving
        </h4>
        <fieldset
          :disabled="readOnly"
          class="grid"
        >
          <label>Workers
            <input
              v-model.number="spec.workerReplicas"
              type="number"
              min="0"
              max="16"
              @input="touch"
            >
            <span class="hint">0 stops the model and frees its GPU memory; the frontend stays.</span>
          </label>
          <label>Router mode
            <select
              v-model="spec.routerMode"
              class="rs-select"
              @change="touch"
            >
              <option
                v-for="m in ROUTER_MODES"
                :key="m"
                :value="m"
              >{{ m }}</option>
            </select>
            <span class="hint">{{ ROUTER_HELP[spec.routerMode] }}</span>
          </label>
          <label>GPU memory share
            <input
              v-model.number="spec.gpuMemoryUtilization"
              type="number"
              step="0.01"
              min="0.01"
              max="0.95"
              @input="touch"
            >
            <span
              v-if="estimate"
              class="hint"
            >≈ {{ estimate }} GiB of {{ device.gib }} GiB{{ device.unified ? ' unified memory (shared with the CPU and other models)' : ' per GPU' }}{{ spec.workerReplicas > 1 ? `, for ${ spec.workerReplicas } workers` : '' }}.</span>
          </label>
          <label>Context length (tokens)
            <input
              v-model.number="spec.maxModelLen"
              type="number"
              min="256"
              step="256"
              @input="touch"
            >
          </label>
          <label>Concurrent sequences per worker
            <input
              v-model.number="spec.maxNumSeqs"
              type="number"
              min="1"
              @input="touch"
            >
          </label>
        </fieldset>

        <h4 class="sub">
          Scheduling
        </h4>
        <fieldset
          :disabled="readOnly"
          class="grid"
        >
          <label>KAI queue
            <select
              v-model="spec.queue"
              class="rs-select"
              @change="touch"
            >
              <option value="">None (default scheduler)</option>
              <option
                v-for="q in queueOptions"
                :key="q"
                :value="q"
              >{{ queueLabel(q) }}</option>
            </select>
            <span class="hint">KAI places workers by queue weight and quota. Manage queues and weights in <b>Scheduling</b>.</span>
          </label>
          <label>Node
            <select
              v-model="spec.node"
              class="rs-select"
              @change="touch"
            >
              <option value="">Any node (scheduler picks)</option>
              <option
                v-for="n in nodeOptions"
                :key="n.name"
                :value="n.name"
              >{{ n.name }}{{ n.product ? ` · ${n.gpus} × ${n.product}` : '' }}</option>
            </select>
            <span class="hint">Pins the worker to this node (nodeSelector).</span>
          </label>
          <label class="check">
            <input
              v-model="spec.preemptible"
              type="checkbox"
              :disabled="!spec.queue"
              @change="touch"
            >
            Preemptible: KAI may stop it to make room for heavier queues
          </label>
          <span
            v-if="spec.tenant"
            class="hint"
          >Dedicated capacity of tenant <b>{{ spec.tenant.alias }}</b> ({{ spec.tenant.factory }}). Change its weight in the tenant's Capacity.</span>
          <label>GPU
            <select
              v-model="gpuChoice"
              class="rs-select"
            >
              <option
                v-for="c in claimOptions"
                :key="c"
                :value="`claim:${c}`"
              >Shared claim {{ c }} (DRA)</option>
              <option value="device">Whole GPU (nvidia.com/gpu)</option>
            </select>
            <span
              v-if="spec.gpu.kind === 'claim' && spec.queue && claimQueue && claimQueue !== spec.queue"
              class="hint warn"
            >KAI runs every pod of the shared claim <code>{{ spec.gpu.claimName }}</code> in queue <code>{{ claimQueue }}</code>: pick that queue, or the worker stays Pending.</span>
            <span
              v-else-if="spec.gpu.kind === 'claim' && spec.queue && !claimQueue"
              class="hint"
            >The claim needs the label <code>kai.scheduler/queue</code> for KAI to place pods that share it.</span>
          </label>
        </fieldset>

        <h4 class="sub">
          Model behaviour
        </h4>
        <fieldset
          :disabled="readOnly"
          class="grid"
        >
          <label>Reasoning parser
            <input
              v-model.trim="spec.reasoningParser"
              placeholder="qwen3"
              @input="touch"
            >
            <span class="hint">Moves thinking to <code>reasoning_content</code>. Empty: off.</span>
          </label>
          <label>Tool-call parser
            <input
              v-model.trim="spec.toolCallParser"
              placeholder="qwen3_coder"
              @input="touch"
            >
          </label>
          <label class="check"><input
            v-model="spec.languageModelOnly"
            type="checkbox"
            @change="touch"
          > Text only (skip the vision encoder)</label>
          <label class="check"><input
            v-model="spec.enforceEager"
            type="checkbox"
            @change="touch"
          > Eager mode (no CUDA graphs: faster start, less memory)</label>
        </fieldset>

        <details class="advanced">
          <summary>Advanced</summary>
          <fieldset
            :disabled="readOnly"
            class="grid"
          >
            <label>Runtime image
              <input
                v-model.trim="spec.image"
                class="mono"
                @input="touch"
              >
            </label>
            <label>Worker CPU request
              <input
                v-model.trim="spec.workerCpu"
                @input="touch"
              >
            </label>
            <label>Worker memory request
              <input
                v-model.trim="spec.workerMemory"
                @input="touch"
              >
            </label>
            <label v-if="creating">Weight cache size
              <input
                v-model.trim="spec.cacheSize"
                @input="touch"
              >
            </label>
          </fieldset>
        </details>
      </section>
    </template>

    <div
      v-if="!loading"
      class="apply-bar"
    >
      <Banner
        v-if="errors.length"
        color="error"
      >
        <div>Fix these before applying:</div>
        <ul>
          <li
            v-for="e in errors"
            :key="e"
          >
            {{ e }}
          </li>
        </ul>
      </Banner>
      <div class="apply-buttons">
        <button
          v-if="!creating && current?.uiOwned"
          class="btn role-secondary danger"
          type="button"
          :disabled="busy"
          @click="doDelete"
        >
          Delete
        </button>
        <span class="text-muted small">{{ dirty ? 'Unsaved changes' : '' }}</span>
        <button
          class="btn role-secondary"
          type="button"
          @click="close"
        >
          Close
        </button>
        <button
          v-if="!readOnly"
          class="btn role-primary"
          type="button"
          :disabled="busy || (!creating && !current)"
          @click="doApply"
        >
          {{ busy ? 'Applying…' : creating ? 'Deploy' : 'Apply' }}
        </button>
      </div>
    </div>
  </aside>
</template>

<style scoped>
.tf-drawer {
  position: fixed; top: 55px; right: 0; width: 760px; max-width: 100vw; height: calc(100vh - 55px); z-index: 50; overflow-y: auto;
  background: var(--body-bg); border-left: 1px solid var(--border); padding: 24px 24px 0; box-shadow: -8px 0 24px rgba(0, 0, 0, .08);
  display: flex; flex-direction: column;
}
.drawer-header { display: flex; gap: 16px; align-items: flex-start; margin-bottom: 14px; }
.drawer-title { flex: 1; }
.drawer-title h3 { margin: 0 0 4px; font-size: 18px; display: flex; align-items: center; }
.drawer-close { background: none; border: 0; color: var(--muted); cursor: pointer; font-size: 18px; }
.tf-drawer section { margin-bottom: 8px; }
.tf-drawer h4 { font-size: 14px; font-weight: 600; margin-bottom: 8px; }
.tf-drawer h4.sub { margin-top: 18px; }
.section-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
.section-head h4 { margin: 0; }
.small { font-size: 12px; }
.num { text-align: right; }
.mono { font-family: monospace; font-size: 12px; }
.danger { color: var(--error) !important; }
.text-warning { color: var(--warning); }
.engine-badge { display: inline-flex; margin-left: 8px; font-size: 11px; font-weight: 600; line-height: 16px; padding: 0 7px; border-radius: 10px; color: #76b900; border: 1px solid #76b900; }
.status-line { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin-bottom: 8px; }
.dot { width: 9px; height: 9px; border-radius: 50%; display: inline-block; }
.dot.ok { background: var(--success); }
.dot.warn { background: var(--warning); }
.pods { width: 100%; }
.kpis { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
.kpi { border: 1px solid var(--border); border-radius: 6px; padding: 10px 12px; display: flex; flex-direction: column; }
.kpi .v { font-size: 20px; font-weight: 600; }
.kpi .v small { font-size: 13px; color: var(--muted); }
.kpi .l { font-size: 12px; color: var(--muted); }
fieldset.grid { border: 0; padding: 0; margin: 0; display: grid; grid-template-columns: 1fr 1fr; gap: 12px 18px; }
fieldset.grid label { display: flex; flex-direction: column; gap: 4px; font-size: 13px; font-weight: 600; }
fieldset.grid label.check { flex-direction: row; align-items: center; gap: 8px; font-weight: 400; }
.hint { font-weight: 400; font-size: 12px; color: var(--muted); }
.hint.warn { color: var(--warning); }
.tf-drawer input:not([type=checkbox]), .rs-select { height: 30px; padding: 3px 8px; font-size: 13px; }
.advanced { margin-top: 16px; }
.advanced summary { cursor: pointer; font-weight: 600; font-size: 13px; margin-bottom: 10px; }
.apply-bar { position: sticky; bottom: 0; margin: auto -24px 0; padding: 12px 24px; border-top: 1px solid var(--border); background: var(--body-bg); }
.apply-bar ul { margin: 6px 0 0 18px; }
.apply-buttons { display: flex; gap: 10px; justify-content: flex-end; align-items: center; }
.apply-buttons .text-muted { flex: 1; }
</style>
