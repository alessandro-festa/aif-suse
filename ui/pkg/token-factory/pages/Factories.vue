<script setup lang="ts">
// Platform admin view: every Token Factory (AIWorkload of the tf-factory Blueprint) with its
// status, endpoint, tenants and 30-day consumption.
import {
  computed, getCurrentInstance, onMounted, onUnmounted, reactive, ref, watch
} from 'vue';
import { Banner } from '@components/Banner';
import { LabeledInput } from '@components/Form/LabeledInput';
import LabeledSelect from '@shell/components/form/LabeledSelect';
import AppModal from '@shell/components/AppModal';
import Loading from '@shell/components/Loading';
import { clusterName, loadClusterNames, allClusterIds } from '../services/clusters';
import { installRouter } from '../services/router';
import StackedBars from '../components/StackedBars.vue';
import {
  listFactories, loadFactorySummary, loadLiveMinutes, createFactory, listClusters, FACTORY_NAME_RE, TF_FACTORY_VERSION,
  modelsOf, listPlatformCatalog, endpointReachableFrom, type Factory, type Totals, type Day, type ModelPoint, type ClusterOption, type CatalogEntry,
} from '../services/token-factory';
import { BadgeState } from '@components/BadgeState';
import {
  fmtInt, fmtMoney, fmtTokens, modelColors, phaseColor, phaseIcon
} from '../utils/format';
import type { BarSeries } from '../components/StackedBars.vue';
import { BLANK_CLUSTER, PAGES, routeName } from '../config';

const vm = getCurrentInstance()!.proxy as any;
const store = vm.$store;

loadClusterNames(store);

const loading = ref(true);
const error = ref('');
const factories = ref<Factory[]>([]);
const summaries = reactive<Record<string, { tenants: number; totals: Totals; daily: Day[] } | { error: string }>>({});

const key = (f: Factory) => `${ f.cluster }/${ f.namespace }/${ f.name }`;

async function load(quiet = false) {
  if (!quiet) loading.value = true;
  error.value = '';
  try {
    factories.value = await listFactories(store);
  } catch (e: any) {
    error.value = e?.message || e?.data?.message || 'Cannot list AIWorkloads';
  } finally {
    loading.value = false;
  }
  await Promise.all(factories.value.map(async (f) => {
    if (f.phase !== 'Running') {
      summaries[key(f)] = { error: 'Deploying…' };

      return;
    }
    try {
      summaries[key(f)] = await loadFactorySummary(store, f);
    } catch (e: any) {
      const status = e?._status || e?.status;

      summaries[key(f)] = { error: status === 403 ? 'No access to tf-credentials' : status === 503 || status === 502 ? 'Gateway not reachable' : 'Unavailable' };
    }
  }));
  if (chartOpen.value) await loadLive();
}

const ok = (f: Factory) => {
  const s = summaries[key(f)];

  return s && !('error' in s) ? s : null;
};

const kpis = computed(() => {
  let tenants = 0, tokens = 0, spend = 0, requests = 0;

  for (const f of factories.value) {
    const s = ok(f);

    if (s) { tenants += s.tenants; tokens += s.totals.totalTokens; spend += s.totals.spend; requests += s.totals.requests; }
  }

  return {
    factories: factories.value.length, running: factories.value.filter(f => f.phase === 'Running').length, tenants, tokens, spend, requests
  };
});

// Metering across every factory: per minute over the last hour (live), or per day over 30 days.
const view = ref<'live' | 'daily'>('live');
const live = reactive<Record<string, ModelPoint[]>>({});
// Live chart: input/output, or stacked by model (semantic-router traffic as its routed models).
const split = ref<'total' | 'model'>('total');
// Folded by default; the choice is remembered in this browser. Folded = no per-minute calls.
const CHART_KEY = 'tf.overview.chartOpen';
const chartOpen = ref(localStorage.getItem(CHART_KEY) === 'true');

watch(chartOpen, (open) => {
  localStorage.setItem(CHART_KEY, String(open));
  if (open) loadLive();
});

async function loadLive() {
  await Promise.all(factories.value.filter(f => f.phase === 'Running').map(async (f) => {
    try {
      live[key(f)] = await loadLiveMinutes(store, f);
    } catch {
      delete live[key(f)];
    }
  }));
}

const minuteLabel = (d: string) => new Date(`${ d }:00Z`).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

const emptyT = (): Totals => ({
  promptTokens: 0, completionTokens: 0, totalTokens: 0, requests: 0, failedRequests: 0, spend: 0
});

function addT(p: Totals, d: Totals) {
  p.promptTokens += d.promptTokens;
  p.completionTokens += d.completionTokens;
  p.totalTokens += d.totalTokens;
  p.requests += d.requests;
  p.failedRequests += d.failedRequests;
  p.spend += d.spend;
}

const daily = computed<ModelPoint[]>(() => {
  const by = new Map<string, ModelPoint>();

  for (const f of factories.value) {
    for (const d of ((view.value === 'live' ? live[key(f)] : ok(f)?.daily) || []) as (Day & { byModel?: Record<string, Totals> })[]) {
      const p = by.get(d.date) || { date: d.date, ...emptyT(), byModel: {} };

      addT(p, d);
      for (const [m, t] of Object.entries(d.byModel || {})) {
        if (!p.byModel[m]) p.byModel[m] = emptyT();
        addT(p.byModel[m], t);
      }
      by.set(d.date, p);
    }
  }

  return [...by.values()].sort((a, b) => a.date.localeCompare(b.date));
});

const byModel = computed(() => view.value === 'live' && split.value === 'model');
const modelSeries = computed<BarSeries[] | null>(() => {
  if (!byModel.value) return null;
  const models = modelsOf(daily.value);
  const colors = modelColors(models);

  return models.map(m => ({ key: m, label: m, color: colors[m] }));
});

// Poll while a factory is deploying, so its status turns Running without a manual refresh.
let timer: ReturnType<typeof setInterval> | undefined;

onMounted(() => {
  let n = 0;

  timer = setInterval(() => {
    n++;
    if (create.show) return;
    if (factories.value.some(f => f.phase !== 'Running')) load(true);
    else if (n % 3 === 0) {
      load(true);
    }
  }, 5000);
});
onUnmounted(() => clearInterval(timer));

// ---------- create factory ----------
const clusters = ref<ClusterOption[]>([]);
const create = reactive({
  show: false, busy: false, error: '', warning: '', form: { name: '', displayName: '', cluster: '', version: TF_FACTORY_VERSION }, router: false, routerModel: '',
});
/** Catalog entries for the router's starter model: every cluster, without routers, reachable from the chosen cluster. */
const catalog = ref<CatalogEntry[]>([]);
const entryKey = (e: CatalogEntry) => `${ e.cluster }/${ e.namespace }/${ e.name }`;
const routerModels = computed(() => catalog.value
  .filter(e => e.data.engine !== 'vllm-sr' && endpointReachableFrom(e, create.form.cluster))
  .map(e => ({ label: `${ e.data.displayName || e.data.name } · on ${ clusterName(e.cluster) }`, value: entryKey(e) })));

watch(() => [create.form.cluster, create.router, routerModels.value.length], () => {
  if (create.router && !routerModels.value.some(o => o.value === create.routerModel)) create.routerModel = routerModels.value[0]?.value || '';
});
const nameOk = computed(() => FACTORY_NAME_RE.test(create.form.name));

async function openCreate() {
  Object.assign(create, {
    show: true, busy: false, error: '', warning: '', router: false, routerModel: ''
  });
  allClusterIds(store).then(cs => listPlatformCatalog(store, cs)).then((e) => {
    catalog.value = e;
  }).catch(() => null);
  Object.assign(create.form, {
    name: '', displayName: '', cluster: create.form.cluster, version: TF_FACTORY_VERSION
  });
  if (!clusters.value.length) {
    try {
      clusters.value = await listClusters(store);
    } catch (e: any) {
      create.error = e?.message || 'Cannot list clusters';
    }
  }
  if (!create.form.cluster) create.form.cluster = factories.value[0]?.cluster || clusters.value[0]?.id || '';
}

async function submitCreate() {
  if (!nameOk.value || !create.form.cluster) return;
  create.busy = true;
  create.error = '';
  try {
    const f = await createFactory(store, { ...create.form, displayName: create.form.displayName.trim() });
    const entry = create.router ? catalog.value.find(e => entryKey(e) === create.routerModel) : null;

    if (entry) {
      try {
        await installRouter(store, { ...f, cluster: create.form.cluster }, entry);
      } catch (e: any) {
        create.warning = `The factory was created, but the router could not be installed: ${ e?.message || e?.data?.message || 'unknown error' }. Add it from the factory's Offerings tab.`;
        await load(true);

        return;
      }
    }
    create.show = false;
    await load(true);
  } catch (e: any) {
    create.error = e?.message || e?.data?.message || 'Cannot create the factory';
  } finally {
    create.busy = false;
  }
}

function open(f: Factory) {
  vm.$router.push({ name: routeName(PAGES.FACTORY), params: { cluster: BLANK_CLUSTER, namespace: f.namespace, name: f.name } });
}


onMounted(() => load());
</script>

<template>
  <div class="tf-page">
    <header class="page-header">
      <div>
        <h1>Token Factories</h1>
        <p class="text-muted sub">
          Isolated, token-metered inference services. Each factory is a namespace with its own gateway, tenants, keys and usage.
        </p>
      </div>
      <div class="actions">
        <button
          class="btn role-secondary"
          type="button"
          :disabled="loading"
          @click="load()"
        >
          Refresh
        </button>
        <button
          class="btn role-primary"
          type="button"
          @click="openCreate"
        >
          Create factory
        </button>
      </div>
    </header>

    <Banner
      v-if="error"
      color="error"
    >
      {{ error }}
    </Banner>
    <Loading v-if="loading" />

    <template v-else>
      <div class="kpis">
        <div class="kpi">
          <div class="label">
            Factories
          </div><div class="value">
            {{ kpis.factories }}
          </div><div class="foot">
            {{ kpis.running }} running
          </div>
        </div>
        <div class="kpi">
          <div class="label">
            Tenants
          </div><div class="value">
            {{ kpis.tenants }}
          </div><div class="foot">
            across all factories
          </div>
        </div>
        <div class="kpi">
          <div class="label">
            Tokens · 30 days
          </div><div class="value">
            {{ fmtTokens(kpis.tokens) }}
          </div><div class="foot">
            {{ fmtInt(kpis.requests) }} requests
          </div>
        </div>
        <div class="kpi">
          <div class="label">
            Showback · 30 days
          </div><div class="value">
            {{ fmtMoney(kpis.spend) }}
          </div><div class="foot">
            at tenant rates
          </div>
        </div>
      </div>

      <div
        v-if="factories.some(f => ok(f))"
        class="box chart"
      >
        <div class="chart-head">
          <button
            type="button"
            class="fold"
            :aria-expanded="chartOpen"
            aria-controls="tf-overview-chart"
            @click="chartOpen = !chartOpen"
          >
            <i
              class="icon"
              :class="chartOpen ? 'icon-chevron-down' : 'icon-chevron-right'"
              aria-hidden="true"
            />
            <h3>{{ view === 'live' ? 'Tokens per minute, last hour' : 'Tokens per day, last 30 days' }} · all factories</h3>
          </button>
          <div
            v-if="chartOpen"
            class="seg"
            role="radiogroup"
            aria-label="Chart window"
          >
            <button
              type="button"
              role="radio"
              :aria-checked="view === 'live'"
              :class="{ on: view === 'live' }"
              @click="view = 'live'"
            >
              Last hour
            </button>
            <button
              type="button"
              role="radio"
              :aria-checked="view === 'daily'"
              :class="{ on: view === 'daily' }"
              @click="view = 'daily'"
            >
              30 days
            </button>
          </div>
          <div
            v-if="chartOpen && view === 'live'"
            class="seg"
            role="radiogroup"
            aria-label="Split"
          >
            <button
              type="button"
              role="radio"
              :aria-checked="split === 'total'"
              :class="{ on: split === 'total' }"
              @click="split = 'total'"
            >
              Total
            </button>
            <button
              type="button"
              role="radio"
              :aria-checked="split === 'model'"
              :class="{ on: split === 'model' }"
              title="Stack tokens by model; semantic-router (auto) traffic shows as the model it was routed to"
              @click="split = 'model'"
            >
              By model
            </button>
          </div>
        </div>
        <StackedBars
          v-if="chartOpen"
          id="tf-overview-chart"
          :days="daily"
          :label="view === 'live' ? minuteLabel : undefined"
          :series="modelSeries"
          :title="byModel ? 'Tokens per minute by model' : view === 'live' ? 'Input and output tokens per minute' : 'Daily input and output tokens'"
        />
      </div>

      <div
        v-if="!factories.length"
        class="box empty"
      >
        <h3>No factories yet</h3>
        <p class="text-muted">
          Create one with <b>Create factory</b>, or deploy the <code>tf-factory</code> Blueprint (SUSE AI Factory → Blueprints).
        </p>
      </div>

      <table
        v-else
        class="sortable-table tf-table"
      >
        <thead>
          <tr>
            <th>Factory</th><th>Status</th><th>Cluster</th><th>Endpoint</th>
            <th class="num">
              Tenants
            </th><th class="num">
              Tokens · 30d
            </th><th class="num">
              Requests
            </th><th class="num">
              Showback
            </th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="f in factories"
            :key="key(f)"
            class="clickable"
            tabindex="0"
            @click="open(f)"
            @keydown.enter="open(f)"
          >
            <td>
              <a
                class="name"
                @click.prevent
              >{{ f.displayName }}</a>
              <div class="text-muted small">
                {{ f.namespace }} · tf-factory {{ f.version }}
              </div>
            </td>
            <td>
              <BadgeState
                :color="phaseColor(f.phase)"
                :icon="phaseIcon(f.phase)"
                :label="f.phase"
              />
            </td>
            <td>{{ clusterName(f.cluster) }}</td>
            <td>
              <code
                v-if="f.endpoint"
                class="small"
              >{{ f.endpoint }}</code><span
                v-else
                class="text-muted"
              >cluster-internal</span>
            </td>
            <template v-if="ok(f)">
              <td class="num">
                {{ ok(f)!.tenants }}
              </td>
              <td class="num">
                {{ fmtTokens(ok(f)!.totals.totalTokens) }}
              </td>
              <td class="num">
                {{ fmtInt(ok(f)!.totals.requests) }}
              </td>
              <td class="num">
                {{ fmtMoney(ok(f)!.totals.spend) }}
              </td>
            </template>
            <td
              v-else-if="summaries[key(f)]"
              colspan="4"
              class="text-muted num"
            >
              {{ (summaries[key(f)] as any).error }}
            </td>
            <td
              v-else
              colspan="4"
              class="text-muted num"
            >
              loading…
            </td>
          </tr>
        </tbody>
      </table>
    </template>

    <AppModal
      v-if="create.show"
      :click-to-close="!create.busy"
      :width="560"
      @close="create.show = false"
    >
      <div class="modal-body">
        <h3>Create factory</h3>
        <p class="text-muted">
          Deploys the <code>tf-factory</code> Blueprint into its own namespace: a token-metered gateway (LiteLLM) with its
          database. It offers no models until you publish them from the Catalog. Credentials are generated and stored in the namespace.
        </p>
        <Banner
          v-if="create.error"
          color="error"
        >
          {{ create.error }}
        </Banner>
        <div class="form">
          <LabeledInput
            v-model:value="create.form.name"
            label="Name"
            placeholder="acme-retail"
            required
            :sub-label="create.form.name && !nameOk ? 'Lowercase letters, digits and -, up to 20 characters' : `Namespace tf-${ create.form.name || '<name>' }`"
          />
          <LabeledInput
            v-model:value="create.form.displayName"
            label="Display name"
            placeholder="ACME Retail"
          />
          <LabeledSelect
            v-model:value="create.form.cluster"
            label="Cluster"
            sub-label="Where the gateway runs. Models on any cluster can be published to it, if their endpoint is reachable from here."
            :options="clusters.map(c => ({ label: c.name, value: c.id }))"
          />
          <label class="router-check">
            <input
              v-model="create.router"
              type="checkbox"
            >
            Include the semantic router (offering <code>auto</code>)
          </label>
          <template v-if="create.router">
            <LabeledSelect
              v-model:value="create.routerModel"
              label="Router default model"
              sub-label="The router starts with this model; add more models and rules in Router settings. Needs 1 CPU and 2 GiB on the cluster."
              :options="routerModels"
            />
            <p
              v-if="!routerModels.length"
              class="text-muted small"
            >
              No deployed model is reachable from this cluster yet.
            </p>
          </template>
        </div>
        <Banner
          v-if="create.warning"
          color="warning"
        >
          {{ create.warning }}
        </Banner>
        <div class="modal-buttons">
          <button
            class="btn role-secondary"
            type="button"
            :disabled="create.busy"
            @click="create.show = false"
          >
            {{ create.warning ? 'Close' : 'Cancel' }}
          </button>
          <button
            class="btn role-primary"
            type="button"
            :disabled="create.busy || !nameOk || !create.form.cluster || (create.router && !create.routerModel) || !!create.warning"
            @click="submitCreate"
          >
            {{ create.busy ? 'Creating…' : 'Create' }}
          </button>
        </div>
      </div>
    </AppModal>
  </div>
</template>

<style scoped>
.router-check { display: flex; align-items: center; gap: 8px; margin-top: 4px; }
.page-header { display: flex; justify-content: space-between; align-items: flex-start; gap: 20px; margin-bottom: 20px; }
.sub { margin-top: 4px; max-width: 720px; }
.kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 16px; margin-bottom: 20px; }
.kpi { border: 1px solid var(--border); border-radius: 6px; background: var(--box-bg); padding: 14px 16px; }
.kpi .label { color: var(--muted); font-size: 12px; }
.kpi .value { font-size: 26px; font-weight: 600; margin: 4px 0 2px; font-variant-numeric: tabular-nums; }
.kpi .foot { color: var(--muted); font-size: 12px; }
.tf-table { width: 100%; }
.tf-table td { vertical-align: middle; padding-top: 10px; padding-bottom: 10px; }
.clickable { cursor: pointer; }
.clickable:hover { background: var(--sortable-table-hover-bg, var(--body-bg)); }
.name { font-weight: 600; }
.small { font-size: 12px; }
.num { text-align: right; font-variant-numeric: tabular-nums; }
.empty { padding: 30px; text-align: center; }
.actions { display: flex; gap: 10px; }
.chart { margin-bottom: 20px; }
.chart-head { display: flex; justify-content: space-between; align-items: center; gap: 10px; min-height: 32px; }
.chart-head .fold { margin-right: auto; }
.chart-head + * { margin-top: 8px; }
.fold { display: inline-flex; align-items: center; gap: 8px; background: none; border: 0; padding: 0; cursor: pointer; color: var(--body-text); }
.fold .icon { font-size: 16px; color: var(--muted); }
.chart-head h3 { margin: 0; }
.seg { display: inline-flex; border: 1px solid var(--border); border-radius: 6px; overflow: hidden; }
.seg button { background: none; border: 0; padding: 6px 12px; cursor: pointer; color: var(--body-text); font-size: 13px; }
.seg button + button { border-left: 1px solid var(--border); }
.seg button.on { background: var(--primary); color: var(--primary-text, #fff); }
.modal-body { padding: 20px 24px; }
.form { display: flex; flex-direction: column; gap: 26px; margin: 14px 0 6px; }
.modal-buttons { display: flex; justify-content: flex-end; gap: 10px; margin-top: 32px; }
</style>
