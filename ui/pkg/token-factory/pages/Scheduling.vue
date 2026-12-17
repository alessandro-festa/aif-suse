<script setup lang="ts">
// In-cluster scheduling (aif-tf PRD-02 TF-FL-016…018): GPU nodes, KAI queues with their weights, and every GPU
// workload with its queue, preemptibility, node and why it waits. Tier queues come from the tf-engine-dynamo
// Blueprint (read-only); queues created here and tenant queues (Capacity) are editable.
import {
  computed, getCurrentInstance, onBeforeUnmount, onMounted, reactive, ref, watch
} from 'vue';
import { Banner } from '@components/Banner';
import Loading from '@shell/components/Loading';
import DynamoSettings from '../components/DynamoSettings.vue';
import { clusterName, clusterIds, loadClusterNames } from '../services/clusters';
import { listFactories } from '../services/token-factory';
import {
  loadScheduling, applyQueue, deleteQueue, clampWeight, weightToQueue, TF_PARENT_QUEUE,
  type ClusterScheduling, type KaiQueue, type GpuWorkload,
} from '../services/scheduling';
import { BLANK_CLUSTER, PAGES, routeName } from '../config';

const vm = getCurrentInstance()!.proxy as any;
const store = vm.$store;
const loading = ref(true);
const error = ref('');
const notice = ref('');
const cluster = ref('');
const clusters = ref<string[]>([]);
const data = ref<ClusterScheduling | null>(null);
const edits = reactive<Record<string, number>>({});
const busy = ref('');
const newQueue = reactive({ open: false, name: '', weight: 50 });
const dynamoRef = ref<{ cluster: string; namespace: string; name: string } | null>(null);
const factoryByName = ref<Record<string, { namespace: string }>>({});
let timer: ReturnType<typeof setInterval> | null = null;

function errMsg(e: any, fallback: string): string {
  if ((e?._status || e?.status) === 403) return 'You do not have permission for this action on the cluster.';
  const d = e?.detail || e?.data?.message || e?.message;

  return (typeof d === 'string' && d) || fallback;
}

async function load(quiet = false) {
  if (!cluster.value) return;
  if (!quiet) loading.value = true;
  try {
    data.value = await loadScheduling(store, cluster.value);
    error.value = '';
  } catch (e: any) {
    if (!quiet) error.value = errMsg(e, `Cannot read ${ clusterName(cluster.value) }`);
  } finally {
    loading.value = false;
  }
}

onMounted(async() => {
  await loadClusterNames(store);
  const factories = await listFactories(store).catch(() => []);
  const withFactories = [...new Set(factories.map(f => f.cluster))];

  factoryByName.value = Object.fromEntries(factories.map(f => [f.name, { namespace: f.namespace }]));
  clusters.value = [...new Set([...withFactories, ...clusterIds().filter(id => id !== 'local')])];
  cluster.value = String(vm.$route?.query?.cluster || '') || withFactories[0] || clusters.value[0] || '';
  await load();
  timer = setInterval(() => { if (!document.hidden && !busy.value) load(true); }, 15000);
});
onBeforeUnmount(() => { if (timer) clearInterval(timer); });
watch(cluster, () => {
  data.value = null;
  Object.keys(edits).forEach(k => delete edits[k]);
  load();
});

// ---------- derived ----------

const queues = computed(() => data.value?.queues || []);
const queueByName = computed(() => Object.fromEntries(queues.value.map(q => [q.name, q])));
const tfQueues = computed(() => queues.value.filter(q => q.name === TF_PARENT_QUEUE || q.parent === TF_PARENT_QUEUE));
const otherQueues = computed(() => queues.value.filter(q => !tfQueues.value.includes(q)));
const workloads = computed(() => data.value?.workloads || []);
const usersOf = (q: string) => workloads.value.filter(w => w.queue === q);
const podsOn = (node: string) => workloads.value.filter(w => w.node === node);
const gpuNodes = computed(() => (data.value?.nodes || []).filter(n => n.gpus > 0));
const pending = computed(() => workloads.value.filter(w => w.pending));
const modelOf = (w: GpuWorkload) => (w.kind === 'dynamo' ? data.value?.models.find(m => m.spec.name === w.owner && m.spec.namespace === w.namespace) : undefined);

const childQueues = computed(() => tfQueues.value.filter(q => q.name !== TF_PARENT_QUEUE).sort((a, b) => weightView(b) - weightView(a) || a.name.localeCompare(b.name)));
const kindOf = (q: KaiQueue) => (q.tier ? 'tier' : q.tenant ? 'tenant' : q.uiOwned ? 'custom' : 'other');
const kindLabel = (q: KaiQueue) => ({
  tier: 'tier', tenant: 'tenant', custom: 'custom', other: 'blueprint'
})[kindOf(q)];

function ownerDetail(q: KaiQueue): string {
  if (q.tier) return `Tier ${ q.name.replace(/^tf-/, '') } · from the tf-engine-dynamo Blueprint`;
  if (q.tenant) return `Dedicated capacity of ${ q.tenant } (${ q.factory })`;

  return q.uiOwned ? 'Created here · pick it in a model\'s Engine settings' : 'Created by a Blueprint or Helm';
}

const weightView = (q: KaiQueue) => (edits[q.name] ?? q.weight);
/** Over-quota weight as it will be after unsaved edits. */
const oqwOf = (q: KaiQueue) => (edits[q.name] !== undefined ? weightToQueue(edits[q.name]).overQuotaWeight : q.overQuotaWeight);
const totalOqw = computed(() => childQueues.value.reduce((n, q) => n + oqwOf(q), 0) || 1);
function undoEdit(q: KaiQueue) {
  delete edits[q.name];
}
const shareOf = (q: KaiQueue) => Math.round((oqwOf(q) / totalOqw.value) * 100);
const dirtyQueue = (q: KaiQueue) => edits[q.name] !== undefined && clampWeight(edits[q.name]) !== q.weight;

// ---------- actions ----------

async function saveQueue(q: KaiQueue) {
  busy.value = q.name;
  notice.value = '';
  try {
    await applyQueue(store, cluster.value, {
      name: q.name, weight: edits[q.name], parent: q.parent || TF_PARENT_QUEUE, gpuQuota: q.gpuQuota, ...(q.tenant ? { tenant: { factory: q.factory, alias: q.tenant } } : {}),
    });
    delete edits[q.name];
    notice.value = `Queue ${ q.name }: weight ${ clampWeight(weightView(q)) } saved. KAI uses it at the next scheduling cycle; running pods move only if preempted.`;
    await load(true);
  } catch (e: any) {
    error.value = errMsg(e, 'Save failed');
  } finally {
    busy.value = '';
  }
}

async function removeQueue(q: KaiQueue) {
  if (!window.confirm(`Delete KAI queue ${ q.name }?`)) return;
  busy.value = q.name;
  try {
    await deleteQueue(store, cluster.value, q.name, workloads.value);
    await load(true);
  } catch (e: any) {
    error.value = errMsg(e, 'Delete failed');
  } finally {
    busy.value = '';
  }
}

async function createQueue() {
  busy.value = 'new';
  error.value = '';
  try {
    await applyQueue(store, cluster.value, { name: newQueue.name.trim(), weight: newQueue.weight });
    notice.value = `Queue ${ newQueue.name } created under ${ TF_PARENT_QUEUE }. Pick it in a model's Engine settings.`;
    Object.assign(newQueue, { open: false, name: '', weight: 50 });
    await load(true);
  } catch (e: any) {
    error.value = errMsg(e, 'Create failed');
  } finally {
    busy.value = '';
  }
}

function openTenant(w: GpuWorkload) {
  const f = factoryByName.value[w.factory];

  if (f) vm.$router.push({ name: routeName(PAGES.FACTORY), params: { cluster: BLANK_CLUSTER, namespace: f.namespace, name: w.factory } });
}
</script>

<template>
  <div class="tf-page">
    <header class="page-header">
      <div>
        <h1>Scheduling</h1>
        <p class="text-muted sub">
          Where models run on a cluster and who gets room first. KAI Scheduler places GPU workloads by <b>queue weight</b>
          (1–100) and may <b>preempt</b> preemptible ones for heavier queues. Tenants with dedicated capacity get their
          own queue (factory → tenant → Capacity).
        </p>
      </div>
      <div class="head-actions">
        <select
          v-model="cluster"
          class="cluster-select"
          aria-label="Cluster"
        >
          <option
            v-for="c in clusters"
            :key="c"
            :value="c"
          >
            {{ clusterName(c) }}
          </option>
        </select>
        <button
          class="btn role-secondary"
          type="button"
          :disabled="loading"
          @click="load()"
        >
          Refresh
        </button>
      </div>
    </header>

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
    <Loading v-if="loading && !data" />
    <template v-else-if="data">
      <Banner
        v-if="!data.kai"
        color="warning"
      >
        KAI Scheduler is not installed on {{ clusterName(cluster) }}: GPU workloads use the default scheduler (no
        queues, weights or preemption). Deploy the <code>tf-engine-dynamo</code> Blueprint on this cluster.
      </Banner>

      <!-- Nodes -->
      <h3>GPU nodes</h3>
      <p
        v-if="!gpuNodes.length"
        class="text-muted"
      >
        No GPU nodes on {{ clusterName(cluster) }}.
      </p>
      <div class="nodes">
        <div
          v-for="n in gpuNodes"
          :key="n.name"
          class="node"
        >
          <div class="node-head">
            <span :class="['dot', n.ready && !n.unschedulable ? 'ok' : 'warn']" />
            <b>{{ n.name }}</b>
            <span
              v-if="n.unschedulable"
              class="tag"
            >cordoned</span>
          </div>
          <div class="text-muted small">
            {{ n.gpus }} × {{ n.product || 'GPU' }}<template v-if="n.memoryGiB">
              · {{ n.memoryGiB }} GiB{{ n.unified ? ' unified' : '' }}
            </template>
            · {{ n.dra ? 'DRA claims' : 'device plugin' }}
          </div>
          <ul class="node-pods">
            <li
              v-for="w in podsOn(n.name)"
              :key="w.pod"
            >
              <span class="mono">{{ w.owner }}</span>
              <span class="text-muted small">
                {{ w.queue || 'default scheduler' }}<template v-if="w.tenant"> · {{ w.tenant }}</template>
              </span>
            </li>
            <li
              v-if="!podsOn(n.name).length"
              class="text-muted small"
            >
              No GPU workloads
            </li>
          </ul>
        </div>
      </div>

      <!-- Queues -->
      <div
        v-if="data.kai"
        class="section-head"
      >
        <h3>Queues and weights</h3>
        <button
          class="btn btn-sm role-secondary"
          type="button"
          @click="newQueue.open = !newQueue.open"
        >
          New queue
        </button>
      </div>
      <form
        v-if="data.kai && newQueue.open"
        class="new-queue"
        @submit.prevent="createQueue"
      >
        <label>Name <input
          v-model="newQueue.name"
          placeholder="tf-premium"
          required
        ></label>
        <label>Weight {{ newQueue.weight }}
          <input
            v-model.number="newQueue.weight"
            type="range"
            min="1"
            max="100"
          >
        </label>
        <span class="text-muted small">priority {{ weightToQueue(newQueue.weight).priority }}, over-quota share {{ weightToQueue(newQueue.weight).overQuotaWeight }}</span>
        <button
          class="btn btn-sm role-primary"
          type="submit"
          :disabled="busy === 'new' || !newQueue.name.trim()"
        >
          Create
        </button>
      </form>
      <div
        v-if="data.kai"
        class="queue-panel"
      >
        <div class="queue-parent">
          <span class="mono parent-name">{{ TF_PARENT_QUEUE }}</span>
          <span class="text-muted small">
            Parent of the Token Factory queues · {{ childQueues.length }} queues share the free GPUs by over-quota weight
          </span>
        </div>
        <div class="queue-grid queue-legend">
          <span>Queue</span><span>Weight</span><span>Share of free GPUs</span><span>Running</span><span />
        </div>
        <div
          v-for="q in childQueues"
          :key="q.name"
          :class="['queue-grid', 'queue-row', { dirty: dirtyQueue(q) }]"
        >
          <div class="q-name">
            <div>
              <span class="mono">{{ q.name }}</span>
              <span :class="['badge', kindOf(q)]">{{ kindLabel(q) }}</span>
            </div>
            <div class="text-muted small">
              {{ ownerDetail(q) }}
            </div>
          </div>
          <div class="q-weight">
            <div class="weight-line">
              <input
                v-if="q.uiOwned"
                :value="weightView(q)"
                type="range"
                min="1"
                max="100"
                :class="['slider', kindOf(q)]"
                :aria-label="`Weight of ${q.name}`"
                @input="edits[q.name] = Number(($event.target as HTMLInputElement).value)"
              >
              <div
                v-else
                class="bar"
                :title="'Set by the Blueprint'"
              >
                <div
                  :class="['fill', kindOf(q)]"
                  :style="{ width: `${weightView(q)}%` }"
                />
              </div>
              <span class="wv">{{ weightView(q) || '–' }}</span>
            </div>
            <div class="text-muted small">
              priority {{ q.uiOwned ? weightToQueue(weightView(q)).priority : (q.priority ?? '–') }}<template v-if="!q.uiOwned">
                · read-only
              </template>
            </div>
          </div>
          <div class="q-share">
            <span class="share">{{ shareOf(q) }}%</span>
            <div class="text-muted small">
              {{ oqwOf(q) }} of {{ totalOqw }}<template v-if="q.gpuQuota >= 0">
                · quota {{ q.gpuQuota }} GPU
              </template>
            </div>
          </div>
          <div class="q-users">
            <span
              v-for="w in usersOf(q.name)"
              :key="w.pod"
              class="chip"
            >{{ w.owner }}</span>
            <span
              v-if="!usersOf(q.name).length"
              class="text-muted small"
            >idle</span>
          </div>
          <div class="actions">
            <button
              v-if="q.uiOwned && dirtyQueue(q)"
              class="btn btn-sm role-primary"
              type="button"
              :disabled="busy === q.name"
              @click="saveQueue(q)"
            >
              Save
            </button>
            <button
              v-if="q.uiOwned && dirtyQueue(q)"
              class="btn btn-sm role-link"
              type="button"
              @click="undoEdit(q)"
            >
              Undo
            </button>
            <button
              v-if="q.uiOwned && !dirtyQueue(q) && !q.tenant && !usersOf(q.name).length"
              class="btn btn-sm role-link danger"
              type="button"
              :disabled="busy === q.name"
              @click="removeQueue(q)"
            >
              Delete
            </button>
          </div>
        </div>
        <p
          v-if="!childQueues.length"
          class="text-muted small"
        >
          No Token Factory queues yet.
        </p>
      </div>
      <details
        v-if="otherQueues.length"
        class="other"
      >
        <summary class="text-muted small">
          {{ otherQueues.length }} other queues on this cluster (not Token Factory)
        </summary>
        <span
          v-for="q in otherQueues"
          :key="q.name"
          class="chip mono"
        >{{ q.name }}</span>
      </details>

      <!-- Workloads -->
      <h3>GPU workloads</h3>
      <Banner
        v-if="pending.length"
        color="warning"
      >
        {{ pending.length }} waiting for room: {{ pending.map(w => `${w.owner} (${w.pending})`).join('; ') }}
      </Banner>
      <table class="tf-table">
        <thead>
          <tr>
            <th>Model</th><th>Queue · weight</th><th>Preemptible</th><th>Node</th><th>GPU</th><th>Status</th><th>Tenant</th><th />
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="w in workloads"
            :key="w.namespace + w.pod"
          >
            <td>
              <span class="mono">{{ w.owner }}</span>
              <div class="text-muted small">
                {{ w.namespace }} · {{ w.kind === 'dynamo' ? 'NVIDIA Dynamo' : w.kind }}
              </div>
            </td>
            <td>
              <template v-if="w.queue">
                {{ w.queue }} · {{ queueByName[w.queue]?.weight || '–' }}
              </template>
              <span
                v-else
                class="text-muted"
              >default scheduler</span>
            </td>
            <td>
              {{ w.preemptible === null ? '–' : w.preemptible ? 'yes' : 'no' }}
              <div
                v-if="w.priorityClass"
                class="text-muted small"
              >
                {{ w.priorityClass }}
              </div>
            </td>
            <td>{{ w.node || '–' }}</td>
            <td class="small">
              {{ w.gpu || '–' }}
            </td>
            <td>
              <span :class="['status-text', w.pending ? 'warn' : w.phase === 'Running' ? 'good' : '']">{{ w.pending ? 'Waiting' : w.phase }}</span>
              <div
                v-if="w.pending"
                class="text-muted small"
              >
                {{ w.pending }}
              </div>
            </td>
            <td>
              <a
                v-if="w.tenant"
                href="#"
                @click.prevent="openTenant(w)"
              >{{ w.tenant }}</a>
              <span
                v-else
                class="text-muted"
              >shared</span>
            </td>
            <td class="actions">
              <button
                v-if="modelOf(w)"
                class="btn btn-sm role-secondary"
                type="button"
                @click="dynamoRef = { cluster, namespace: w.namespace, name: w.owner }"
              >
                Engine settings
              </button>
            </td>
          </tr>
          <tr v-if="!workloads.length">
            <td
              colspan="8"
              class="text-muted"
            >
              No GPU workloads on {{ clusterName(cluster) }}.
            </td>
          </tr>
        </tbody>
      </table>
      <p class="text-muted small foot">
        Weight 1–100 sets the queue priority (3 × weight) and its share of free GPUs (weight / 33). Tier queues:
        interactive 100, standard 67, batch 33. Pods in KAI without a priority class are preemptible (<code>train</code>);
        Token Factory models use <code>inference</code> unless marked preemptible. Workloads outside KAI (NIM, vLLM)
        keep the default scheduler.
      </p>
    </template>

    <DynamoSettings
      v-if="dynamoRef"
      :cluster="dynamoRef.cluster"
      :namespace="dynamoRef.namespace"
      :name="dynamoRef.name"
      @close="dynamoRef = null"
      @applied="load(true)"
    />
  </div>
</template>

<style scoped>
.page-header { display: flex; justify-content: space-between; align-items: flex-start; gap: 20px; margin-bottom: 20px; }
.sub { margin-top: 4px; max-width: 820px; }
.head-actions { display: flex; gap: 10px; align-items: center; }
.cluster-select { height: 40px; min-width: 200px; }
h3 { margin: 22px 0 10px; font-size: 16px; }
.section-head { display: flex; justify-content: space-between; align-items: center; }
.nodes { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 14px; }
.node { border: 1px solid var(--border); border-radius: 6px; background: var(--box-bg); padding: 12px 14px; }
.node-head { display: flex; gap: 8px; align-items: center; }
.node-pods { list-style: none; padding: 0; margin: 8px 0 0; display: flex; flex-direction: column; gap: 4px; }
.node-pods li { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 10px; align-items: baseline; }
.node-pods li .mono { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dot { width: 9px; height: 9px; border-radius: 50%; display: inline-block; }
.dot.ok { background: var(--success); }
.dot.warn { background: var(--warning); }
.tag { font-size: 11px; border: 1px solid var(--warning); color: var(--warning); border-radius: 8px; padding: 0 6px; }
.new-queue { display: flex; gap: 14px; align-items: flex-end; margin-bottom: 12px; padding: 10px 12px; border: 1px dashed var(--border); border-radius: 6px; }
.new-queue label { display: flex; flex-direction: column; gap: 4px; font-size: 13px; font-weight: 600; }
.new-queue input:not([type=range]) { height: 30px; }
.tf-table { width: 100%; }
.tf-table th { text-align: left; }
.tf-table th.num { text-align: right; }
.queue-panel { border: 1px solid var(--border); border-radius: 6px; background: var(--box-bg); overflow: hidden; }
.queue-parent { display: flex; gap: 12px; align-items: baseline; padding: 10px 16px; border-bottom: 1px solid var(--border); background: var(--body-bg); }
.parent-name { font-weight: 600; font-size: 13px; }
.queue-grid { display: grid; grid-template-columns: minmax(220px, 1.4fr) minmax(220px, 1.3fr) 150px minmax(140px, 1fr) 150px; gap: 16px; align-items: center; padding: 10px 16px; }
.queue-legend { padding-top: 8px; padding-bottom: 4px; font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: .03em; }
.queue-row { border-top: 1px solid var(--border); border-left: 3px solid transparent; }
.queue-row.dirty { border-left-color: var(--primary); background: var(--body-bg); }
.q-name .mono { font-size: 13px; font-weight: 600; }
.badge { display: inline-block; margin-left: 8px; font-size: 11px; line-height: 16px; padding: 0 7px; border-radius: 10px; border: 1px solid var(--border); color: var(--muted); vertical-align: 1px; }
.badge.tier { border-color: var(--primary); color: var(--primary); }
.badge.tenant { border-color: #76b900; color: #4f7c00; }
.badge.custom { border-color: var(--info, var(--primary)); color: var(--info, var(--primary)); }
.weight-line { display: flex; align-items: center; gap: 10px; }
.bar { flex: 1; height: 8px; border-radius: 4px; background: var(--border); overflow: hidden; }
.fill { height: 100%; border-radius: 4px; background: var(--primary); }
.fill.tenant { background: #76b900; }
.fill.custom { background: var(--info, var(--primary)); }
.fill.other { background: var(--muted); }
.slider { flex: 1; accent-color: var(--primary); }
.slider.tenant { accent-color: #76b900; }
.wv { width: 30px; text-align: right; font-weight: 600; font-variant-numeric: tabular-nums; }
.share { font-size: 16px; font-weight: 600; font-variant-numeric: tabular-nums; }
.q-users { display: flex; flex-wrap: wrap; gap: 4px; }
.danger { color: var(--error) !important; }
.num { text-align: right; font-variant-numeric: tabular-nums; }
.chip { display: inline-block; font-size: 12px; padding: 0 7px; margin: 1px 3px 1px 0; border-radius: 10px; border: 1px solid var(--border); }
.actions { text-align: right; white-space: nowrap; }
.actions .btn + .btn { margin-left: 6px; }
.mono { font-family: monospace; font-size: 12px; }
.small { font-size: 12px; }
.status-text.good { color: var(--success); }
.status-text.warn { color: var(--warning); }
.other { margin-top: 8px; }
.foot { margin-top: 12px; max-width: 900px; }
</style>
