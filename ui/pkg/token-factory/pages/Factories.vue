<script setup lang="ts">
// Platform admin view: every Token Factory (AIWorkload of the tf-factory Blueprint) with its
// status, endpoint, tenants and 30-day consumption.
import { computed, getCurrentInstance, onMounted, reactive, ref } from 'vue';
import { Banner } from '@components/Banner';
import Loading from '@shell/components/Loading';
import { listFactories, loadFactorySummary, type Factory, type Totals } from '../services/token-factory';
import { BadgeState } from '@components/BadgeState';
import {
  fmtInt, fmtMoney, fmtTokens, phaseColor, phaseIcon
} from '../utils/format';
import { BLANK_CLUSTER, PAGES, routeName } from '../config';

const vm = getCurrentInstance()!.proxy as any;
const store = vm.$store;

const loading = ref(true);
const error = ref('');
const factories = ref<Factory[]>([]);
const summaries = reactive<Record<string, { tenants: number; totals: Totals } | { error: string }>>({});

const key = (f: Factory) => `${ f.cluster }/${ f.namespace }/${ f.name }`;

async function load() {
  loading.value = true;
  error.value = '';
  try {
    factories.value = await listFactories(store);
  } catch (e: any) {
    error.value = e?.message || e?.data?.message || 'Cannot list AIWorkloads';
  } finally {
    loading.value = false;
  }
  await Promise.all(factories.value.map(async (f) => {
    try {
      summaries[key(f)] = await loadFactorySummary(store, f);
    } catch (e: any) {
      const status = e?._status || e?.status;

      summaries[key(f)] = { error: status === 403 ? 'No access to tf-credentials' : status === 503 || status === 502 ? 'Gateway not reachable' : 'Unavailable' };
    }
  }));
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

function open(f: Factory) {
  vm.$router.push({ name: routeName(PAGES.FACTORY), params: { cluster: BLANK_CLUSTER, namespace: f.namespace, name: f.name } });
}


onMounted(load);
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
      <button
        class="btn role-secondary"
        type="button"
        :disabled="loading"
        @click="load"
      >
        Refresh
      </button>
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
            at offering prices
          </div>
        </div>
      </div>

      <div
        v-if="!factories.length"
        class="box empty"
      >
        <h3>No factories yet</h3>
        <p class="text-muted">
          Deploy one from the <code>tf-factory</code> Blueprint (SUSE AI Factory → Blueprints, catalog “SUSE Token Factory”), or with
          <code>hack/deploy-factory.sh</code> from the aif-tf repo.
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
            <td>{{ f.cluster }}</td>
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
  </div>
</template>

<style scoped>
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
</style>
