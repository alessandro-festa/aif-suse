<script setup lang="ts">
// Every tenant across all factories: consumption, cap status and suspension at a glance.
// Management actions (tier, access code, suspension) live on the factory page (click a row).
import {
  computed, getCurrentInstance, onMounted, ref
} from 'vue';
import { Banner } from '@components/Banner';
import Loading from '@shell/components/Loading';
import CapMeter from '../components/CapMeter.vue';
import { loadAllTenants, type Factory, type TenantAcross } from '../services/token-factory';
import { fmtInt, fmtMoney, fmtTokens } from '../utils/format';
import { BLANK_CLUSTER, PAGES, routeName } from '../config';

const vm = getCurrentInstance()!.proxy as any;
const store = vm.$store;
const loading = ref(true);
const error = ref('');
const tenants = ref<TenantAcross[]>([]);
const failed = ref<Factory[]>([]);
const search = ref('');
const onlyAttention = ref(false);

const needsAttention = (t: TenantAcross) => t.blocked || (t.monthlyTokenCap > 0 && (t.monthToDate >= 0.8 * t.monthlyTokenCap || t.projected > t.monthlyTokenCap));

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const res = await loadAllTenants(store);

    tenants.value = res.tenants;
    failed.value = res.failed;
  } catch (e: any) {
    error.value = e?.message || 'Cannot load tenants';
  } finally {
    loading.value = false;
  }
}

const filtered = computed(() => {
  const q = search.value.trim().toLowerCase();

  return tenants.value.filter(t => (!onlyAttention.value || needsAttention(t)) &&
    (!q || [t.displayName, t.name, t.contact, t.factory.displayName].some(v => v.toLowerCase().includes(q))));
});
const totals = computed(() => ({
  tokens:    tenants.value.reduce((a, t) => a + t.window.totalTokens, 0),
  spend:     tenants.value.reduce((a, t) => a + t.window.spend, 0),
  attention: tenants.value.filter(needsAttention).length,
}));

function open(t: TenantAcross) {
  vm.$router.push({ name: routeName(PAGES.FACTORY), params: { cluster: BLANK_CLUSTER, namespace: t.factory.namespace, name: t.factory.name } });
}

onMounted(load);
</script>

<template>
  <div class="tf-page">
    <header class="page-header">
      <div>
        <h1>Tenants</h1>
        <p class="text-muted sub">
          All tenants of all factories. Open a tenant to change its tier, access code, keys or suspension in its factory.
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
    <Banner
      v-if="failed.length"
      color="warning"
    >
      Could not read {{ failed.map(f => f.displayName).join(', ') }} (no access to tf-credentials, or gateway down).
    </Banner>
    <Loading v-if="loading" />

    <template v-else>
      <div class="kpis">
        <div class="kpi">
          <div class="label">
            Tenants
          </div><div class="value">
            {{ tenants.length }}
          </div>
        </div>
        <div class="kpi">
          <div class="label">
            Tokens · 30 days
          </div><div class="value">
            {{ fmtTokens(totals.tokens) }}
          </div>
        </div>
        <div class="kpi">
          <div class="label">
            Showback · 30 days
          </div><div class="value">
            {{ fmtMoney(totals.spend) }}
          </div>
        </div>
        <div class="kpi">
          <div class="label">
            Need attention
          </div><div class="value">
            {{ totals.attention }}
          </div><div class="foot">
            suspended, near or projected over cap
          </div>
        </div>
      </div>

      <div class="toolbar">
        <input
          v-model="search"
          type="search"
          placeholder="Search tenants"
          aria-label="Search tenants"
          class="search"
        >
        <label class="check"><input
          v-model="onlyAttention"
          type="checkbox"
        > Only tenants that need attention</label>
      </div>

      <p
        v-if="!filtered.length"
        class="text-muted"
      >
        No tenants match.
      </p>
      <table
        v-else
        class="sortable-table tf-table"
      >
        <thead>
          <tr>
            <th>Tenant</th><th>Factory</th><th>Default tier</th><th class="num">
              Keys
            </th><th class="num">
              Tokens · 30d
            </th>
            <th class="num">
              Requests
            </th><th class="num">
              Showback
            </th><th>Month to date vs cap</th><th>Status</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="t in filtered"
            :key="t.factory.namespace + t.id"
            class="clickable"
            tabindex="0"
            @click="open(t)"
            @keydown.enter="open(t)"
          >
            <td>
              <span class="name">{{ t.displayName }}</span><div class="text-muted small">
                {{ t.name }}<template v-if="t.contact">
                  · {{ t.contact }}
                </template>
              </div>
            </td>
            <td>{{ t.factory.displayName }}</td>
            <td><span class="tier">{{ t.defaultTier }}</span></td>
            <td class="num">
              {{ t.keyCount }}
            </td>
            <td class="num">
              {{ fmtTokens(t.window.totalTokens) }}
            </td>
            <td class="num">
              {{ fmtInt(t.window.requests) }}
            </td>
            <td class="num">
              {{ fmtMoney(t.window.spend) }}
            </td>
            <td>
              <CapMeter
                :used="t.monthToDate"
                :cap="t.monthlyTokenCap"
                :projected="t.projected"
                compact
              />
            </td>
            <td>
              <span
                v-if="t.blocked"
                class="status-text critical"
              ><span aria-hidden="true">⏸</span> Suspended</span>
              <span
                v-else
                class="status-text good"
              ><span aria-hidden="true">●</span> Active</span>
            </td>
          </tr>
        </tbody>
      </table>
    </template>
  </div>
</template>

<style scoped>
.page-header { display: flex; justify-content: space-between; align-items: flex-start; gap: 20px; margin-bottom: 20px; }
.sub { margin-top: 4px; max-width: 760px; }
.kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 16px; margin-bottom: 18px; }
.kpi { border: 1px solid var(--border); border-radius: 6px; background: var(--box-bg); padding: 14px 16px; }
.kpi .label { color: var(--muted); font-size: 12px; }
.kpi .value { font-size: 26px; font-weight: 600; margin-top: 4px; font-variant-numeric: tabular-nums; }
.kpi .foot { color: var(--muted); font-size: 12px; }
.toolbar { display: flex; gap: 16px; align-items: center; margin-bottom: 12px; }
.search { max-width: 360px; height: 40px; }
.check { display: inline-flex; gap: 8px; align-items: center; white-space: nowrap; }
.check input { width: auto; }
.tf-table { width: 100%; }
.clickable { cursor: pointer; }
.clickable:hover > td { background: var(--body-bg); }
.name { font-weight: 600; color: var(--link); }
.small { font-size: 12px; }
.num { text-align: right; font-variant-numeric: tabular-nums; }
.tier { display: inline-block; font-size: 12px; padding: 1px 8px; border-radius: 10px; border: 1px solid var(--border); }
.status-text { font-size: 13px; white-space: nowrap; }
.status-text.good { color: var(--success); }
.status-text.critical { color: var(--error); }
</style>
