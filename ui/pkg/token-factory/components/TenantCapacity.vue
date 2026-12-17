<script setup lang="ts">
// A tenant's capacity (aif-tf PRD-02 TF-FL-016…018). Shared: the factory's models, priority by tier. Dedicated: the
// tenant's own model instance (NVIDIA Dynamo) in its own KAI queue, with a weight against other models, an optional
// node pin, preemptible or not, and an offering only this tenant can call (enforced by the gateway hook).
import {
  computed, getCurrentInstance, onMounted, reactive, ref
} from 'vue';
import { Banner } from '@components/Banner';
import Loading from '@shell/components/Loading';
import { clusterName, loadClusterNames } from '../services/clusters';
import type { Factory, Tenant } from '../services/token-factory';
import {
  detectPlatform, loadDeviceMemory, listDynamoModels, memoryEstimateGiB, type DynamoPlatform,
} from '../services/dynamo';
import {
  loadDedicated, applyDedicated, removeDedicated, listQueues, listGpuNodes, weightToQueue, clampWeight, dedicatedName, tenantQueueName,
  type DedicatedCapacity, type GpuNode, type KaiQueue, type CapacityStep,
} from '../services/scheduling';

const props = defineProps<{ factory: Factory; tenant: Pick<Tenant, 'id' | 'name' | 'displayName' | 'defaultTier'> }>();
const emit = defineEmits<{ close: []; changed: [] }>();
const store = (getCurrentInstance()!.proxy as any).$store;

const loading = ref(true);
const error = ref('');
const notice = ref('');
const busy = ref(false);
const steps = ref<CapacityStep[]>([]);
const current = ref<DedicatedCapacity>({
  queue: null, model: null, offering: '', weight: 0
});
const platform = ref<DynamoPlatform | null>(null);
const queues = ref<KaiQueue[]>([]);
const nodes = ref<GpuNode[]>([]);
const knownModels = ref<string[]>([]);
const device = ref<{ gib: number; unified: boolean }>({ gib: 0, unified: false });
const mode = ref<'shared' | 'dedicated'>('shared');
const form = reactive({
  model: 'Qwen/Qwen3.5-2B', weight: 80, preemptible: false, node: '', share: 0.06, claim: 'gpu-shared', inputPerM: 0.1, outputPerM: 0.3,
});

const cluster = computed(() => props.factory.cluster);
const hasDedicated = computed(() => !!current.value.model || !!current.value.queue);
const tierQueue = computed(() => queues.value.find(q => q.tier && q.name === `tf-${ props.tenant.defaultTier }`));
const instanceName = computed(() => current.value.model?.spec.name || dedicatedName(form.model, props.tenant.name));
const queueName = computed(() => tenantQueueName(props.factory.name, props.tenant.name));
const estimate = computed(() => (device.value.gib ? memoryEstimateGiB({ gpuMemoryUtilization: form.share, workerReplicas: 1 }, device.value.gib) : 0));
const kaiReady = computed(() => !!platform.value?.installed && !!platform.value?.queues.length);
/** KAI queue of the selected shared claim: the instance must run there, so the tenant gets no queue of its own. */
const claimQueue = computed(() => (form.claim ? platform.value?.claimQueues?.[form.claim] || '' : ''));
/** Queues heavier than this weight (they win room first). */
const heavier = computed(() => queues.value.filter(q => q.weight > clampWeight(form.weight) && q.name !== queueName.value && q.priority));

function errMsg(e: any, fallback: string): string {
  if ((e?._status || e?.status) === 403) return 'You do not have permission for this action.';
  const d = e?.detail || e?.data?.message || e?.message;

  return (typeof d === 'string' && d) || fallback;
}

async function refresh() {
  const [cur, p, q, n, models, d] = await Promise.all([
    loadDedicated(store, props.factory, props.tenant.name),
    detectPlatform(store, cluster.value).catch(() => null),
    listQueues(store, cluster.value).catch(() => null),
    listGpuNodes(store, cluster.value),
    listDynamoModels(store, cluster.value).catch(() => []),
    loadDeviceMemory(store, cluster.value),
  ]);

  current.value = cur;
  platform.value = p;
  queues.value = q || [];
  nodes.value = n.filter(x => x.gpus > 0);
  knownModels.value = [...new Set(models.map(m => m.spec.model).filter(Boolean))];
  device.value = d;
}

onMounted(async() => {
  try {
    await loadClusterNames(store);
    await refresh();
    const m = current.value.model?.spec;

    if (hasDedicated.value) mode.value = 'dedicated';
    if (m) {
      Object.assign(form, {
        model: m.model, preemptible: m.preemptible, node: m.node, share: m.gpuMemoryUtilization, claim: m.gpu.kind === 'claim' ? m.gpu.claimName : '',
      });
    }
    if (current.value.weight) form.weight = current.value.weight;
    if (!m && platform.value?.claims.length && !platform.value.claims.includes(form.claim)) form.claim = platform.value.claims[0];
  } catch (e: any) {
    error.value = errMsg(e, 'Cannot read the cluster');
  } finally {
    loading.value = false;
  }
});

async function apply() {
  busy.value = true;
  error.value = '';
  notice.value = '';
  try {
    const spec = await applyDedicated(store, {
      factory:              props.factory,
      tenant:               { id: props.tenant.id, alias: props.tenant.name, displayName: props.tenant.displayName },
      model:                form.model.trim(),
      weight:               form.weight,
      preemptible:          form.preemptible,
      node:                 form.node,
      gpuMemoryUtilization: Number(form.share),
      gpuClaim:             form.claim,
      inputPerM:            Number(form.inputPerM) || 0,
      outputPerM:           Number(form.outputPerM) || 0,
      accelerator:          device.value.unified ? 'nvidia-gb10' : 'nvidia-gpu',
      base:                 current.value.model?.spec,
      claimQueue:           claimQueue.value,
    }, s => (steps.value = s));

    notice.value = hasDedicated.value ?
      `Updated. Weight ${ clampWeight(form.weight) } applies at KAI's next cycle; node or GPU changes roll the worker (the old one serves until the new one is ready).` :
      `Deploying ${ spec.servedModel }. The first start downloads the weights; the tenant calls it as "${ spec.servedModel }" once the worker is ready.`;
    await refresh();
    emit('changed');
  } catch (e: any) {
    error.value = errMsg(e, 'Apply failed');
  } finally {
    busy.value = false;
  }
}

async function remove() {
  if (!window.confirm(`Remove the dedicated capacity of ${ props.tenant.displayName }? The offering ${ current.value.offering || instanceName.value } stops working; the weight cache is kept.`)) return;
  busy.value = true;
  error.value = '';
  try {
    await removeDedicated(store, props.factory, { id: props.tenant.id, alias: props.tenant.name }, s => (steps.value = s));
    notice.value = 'Dedicated capacity removed. The tenant uses the shared offerings.';
    mode.value = 'shared';
    await refresh();
    emit('changed');
  } catch (e: any) {
    error.value = errMsg(e, 'Remove failed');
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <aside
    class="tf-drawer"
    role="dialog"
    aria-label="Tenant capacity"
  >
    <div class="drawer-header">
      <div class="drawer-title">
        <h3>Capacity · {{ tenant.displayName || tenant.name }}</h3>
        <span class="text-muted small">{{ factory.displayName }} · {{ clusterName(cluster) }}</span>
      </div>
      <button
        class="drawer-close"
        type="button"
        aria-label="Close"
        @click="emit('close')"
      >
        ✕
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

      <div class="modes">
        <label :class="['mode', { on: mode === 'shared' }]">
          <input
            v-model="mode"
            type="radio"
            value="shared"
            :disabled="hasDedicated"
          >
          <b>Shared</b>
          <span class="text-muted small">The factory's offerings. Priority comes from the tier
            <b>{{ tenant.defaultTier }}</b><template v-if="tierQueue"> (KAI queue {{ tierQueue.name }}, weight {{ tierQueue.weight }})</template>
            and its request limits.</span>
        </label>
        <label :class="['mode', { on: mode === 'dedicated' }]">
          <input
            v-model="mode"
            type="radio"
            value="dedicated"
          >
          <b>Dedicated</b>
          <span class="text-muted small">Its own model instance in its own KAI queue: a weight against other models, a node,
            preemptible or not. Only this tenant can call it.</span>
        </label>
      </div>

      <template v-if="mode === 'dedicated'">
        <Banner
          v-if="!kaiReady"
          color="warning"
        >
          NVIDIA Dynamo with KAI Scheduler is not installed on {{ clusterName(cluster) }} (Blueprint
          <code>tf-engine-dynamo</code>). Dedicated capacity needs both.
        </Banner>

        <section
          v-if="hasDedicated"
          class="status"
        >
          <h4>Now</h4>
          <div class="facts">
            <div>
              <span class="text-muted">Instance</span> <span class="mono">{{ current.model?.spec.name || '–' }}</span>
              <span :class="['state', current.model?.ready ? 'good' : 'warn']">{{ current.model ? (current.model.ready ? 'Ready' : current.model.message || 'Starting') : 'missing' }}</span>
            </div>
            <div>
              <span class="text-muted">Queue</span> <span class="mono">{{ current.model?.spec.queue || current.queue?.name || '–' }}</span>
              · weight {{ current.weight || '–' }}<template v-if="current.model && !current.queue">
                (kept; the instance shares a claim)
              </template>
            </div>
            <div><span class="text-muted">Offering</span> <span class="mono">{{ current.offering || 'not published' }}</span></div>
          </div>
        </section>

        <h4 class="sub">
          Placement rule
        </h4>
        <fieldset
          class="grid"
          :disabled="busy"
        >
          <label>Model
            <input
              v-model.trim="form.model"
              list="tf-cap-models"
              :disabled="!!current.model"
              placeholder="Qwen/Qwen3.5-2B"
            >
            <datalist id="tf-cap-models">
              <option
                v-for="m in knownModels"
                :key="m"
                :value="m"
              />
            </datalist>
            <span class="hint">Hugging Face id, served as <code>{{ instanceName }}</code>.</span>
          </label>
          <label>Weight {{ clampWeight(form.weight) }}
            <input
              v-model.number="form.weight"
              type="range"
              min="1"
              max="100"
            >
            <span
              v-if="claimQueue"
              class="hint warn"
            >Kept, not active here: the shared claim <code>{{ form.claim }}</code> runs all its pods in KAI queue
              <code>{{ claimQueue }}</code>, so the tenant gets no queue of its own while it shares this GPU.</span>
            <span
              v-else
              class="hint"
            >Queue <code>{{ queueName }}</code>, priority {{ weightToQueue(form.weight).priority }}.
              <template v-if="heavier.length">Gets room after: {{ heavier.map(q => `${q.name} (${q.weight})`).join(', ') }}.</template>
              <template v-else>Heaviest Token Factory queue on this cluster.</template>
            </span>
          </label>
          <label>Node
            <select
              v-model="form.node"
              class="rs-select"
            >
              <option value="">Any GPU node</option>
              <option
                v-for="n in nodes"
                :key="n.name"
                :value="n.name"
              >{{ n.name }} · {{ n.gpus }} × {{ n.product || 'GPU' }}</option>
            </select>
            <span class="hint">{{ nodes.length > 1 ? 'Pin to one node, or let KAI pick.' : 'One GPU node on this cluster today.' }}</span>
          </label>
          <label>GPU
            <select
              v-model="form.claim"
              class="rs-select"
            >
              <option
                v-for="c in platform?.claims || []"
                :key="c"
                :value="c"
              >Shared claim {{ c }} (DRA)</option>
              <option value="">Whole GPU</option>
            </select>
            <span
              v-if="claimQueue"
              class="hint"
            >Shared with other models (KAI queue {{ claimQueue }}). Weight and preemption between tenants need a whole GPU or a GPU partition.</span>
          </label>
          <label>GPU memory share {{ Math.round(form.share * 100) }}%
            <input
              v-model.number="form.share"
              type="range"
              min="0.03"
              max="0.6"
              step="0.01"
            >
            <span class="hint">≈ {{ estimate }} GiB{{ device.unified ? ' of unified memory' : '' }}.</span>
          </label>
          <label class="check">
            <input
              v-model="form.preemptible"
              type="checkbox"
            >
            Preemptible: KAI may stop it when a heavier queue needs room
          </label>
          <label>Price in / out (USD per 1M tokens)
            <span class="prices">
              <input
                v-model.number="form.inputPerM"
                type="number"
                min="0"
                step="0.01"
                :disabled="!!current.offering"
              >
              <input
                v-model.number="form.outputPerM"
                type="number"
                min="0"
                step="0.01"
                :disabled="!!current.offering"
              >
            </span>
            <span class="hint">Showback price of the dedicated offering.</span>
          </label>
        </fieldset>

        <ol
          v-if="steps.length"
          class="steps"
        >
          <li
            v-for="s in steps"
            :key="s.id"
            :class="s.state"
          >
            <span class="st">{{ s.state === 'done' ? '✓' : s.state === 'error' ? '✕' : s.state === 'running' ? '…' : '○' }}</span>
            {{ s.label }}<span
              v-if="s.detail"
              class="text-muted small"
            > · {{ s.detail }}</span>
          </li>
        </ol>
        <p class="text-muted small">
          Migration to another node or cluster is designed (make before break), not built: with one GPU there is nowhere to
          move to yet.
        </p>
      </template>

      <div class="apply-bar">
        <div class="apply-buttons">
          <button
            v-if="hasDedicated"
            class="btn role-secondary danger"
            type="button"
            :disabled="busy"
            @click="remove"
          >
            Remove dedicated capacity
          </button>
          <span />
          <button
            class="btn role-secondary"
            type="button"
            @click="emit('close')"
          >
            Close
          </button>
          <button
            v-if="mode === 'dedicated'"
            class="btn role-primary"
            type="button"
            :disabled="busy || !kaiReady || !form.model"
            @click="apply"
          >
            {{ busy ? 'Applying…' : hasDedicated ? 'Apply' : 'Deploy dedicated capacity' }}
          </button>
        </div>
      </div>
    </template>
  </aside>
</template>

<style scoped>
.tf-drawer {
  position: fixed; top: 55px; right: 0; width: 680px; max-width: 100vw; height: calc(100vh - 55px); z-index: 50; overflow-y: auto;
  background: var(--body-bg); border-left: 1px solid var(--border); padding: 24px 24px 0; box-shadow: -8px 0 24px rgba(0, 0, 0, .08);
  display: flex; flex-direction: column;
}
.drawer-header { display: flex; gap: 16px; align-items: flex-start; margin-bottom: 14px; }
.drawer-title { flex: 1; }
.drawer-title h3 { margin: 0 0 4px; font-size: 18px; }
.drawer-close { background: none; border: 0; color: var(--muted); cursor: pointer; font-size: 18px; }
.tf-drawer h4 { font-size: 14px; font-weight: 600; margin-bottom: 8px; }
.tf-drawer h4.sub { margin-top: 18px; }
.modes { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-bottom: 8px; }
.mode { display: flex; flex-direction: column; gap: 4px; border: 1px solid var(--border); border-radius: 6px; padding: 10px 12px; cursor: pointer; }
.mode.on { border-color: var(--primary); }
.mode input { width: auto; align-self: flex-start; }
.status .facts { display: flex; flex-direction: column; gap: 4px; font-size: 13px; }
.state { margin-left: 8px; font-size: 12px; }
.state.good { color: var(--success); }
.state.warn { color: var(--warning); }
fieldset.grid { border: 0; padding: 0; margin: 0; display: grid; grid-template-columns: 1fr 1fr; gap: 12px 18px; }
fieldset.grid label { display: flex; flex-direction: column; gap: 4px; font-size: 13px; font-weight: 600; }
fieldset.grid label.check { flex-direction: row; align-items: center; gap: 8px; font-weight: 400; }
.hint { font-weight: 400; font-size: 12px; color: var(--muted); }
.hint.warn { color: var(--warning); }
.tf-drawer input:not([type=checkbox]):not([type=radio]):not([type=range]), .rs-select { height: 30px; padding: 3px 8px; font-size: 13px; }
.prices { display: flex; gap: 8px; }
.prices input { width: 50%; }
.steps { list-style: none; padding: 0; margin: 14px 0 0; font-size: 13px; }
.steps li { margin: 3px 0; }
.steps .st { display: inline-block; width: 18px; }
.steps li.done .st { color: var(--success); }
.steps li.error { color: var(--error); }
.mono { font-family: monospace; font-size: 12px; }
.small { font-size: 12px; }
.danger { color: var(--error) !important; }
.apply-bar { position: sticky; bottom: 0; margin: auto -24px 0; padding: 12px 24px; border-top: 1px solid var(--border); background: var(--body-bg); }
.apply-buttons { display: flex; gap: 10px; justify-content: flex-end; align-items: center; }
.apply-buttons > span { flex: 1; }
</style>
