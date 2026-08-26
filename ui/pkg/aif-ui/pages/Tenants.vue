<template>
  <main class="main-layout">
    <div class="outlet">
      <header class="fixed-header">
        <div class="header-row">
          <div>
            <h1>Model Tenants</h1>
            <p class="page-subtitle">
              Each tenant is a customer — an application or group of applications — with its own
              models, access rules, quota and a single OpenAI-compatible endpoint.
            </p>
          </div>
          <button class="btn role-primary" type="button" @click="createNew">
            <i class="icon icon-plus" aria-hidden="true" /> Create Tenant
          </button>
        </div>
      </header>

      <div v-if="error" class="banner bg-error"><span>{{ error }}</span></div>

      <div v-if="loading" class="loading-state">
        <i class="icon icon-spinner icon-spin" aria-hidden="true" /> Loading…
      </div>

      <div v-else-if="!tenants.length" class="empty-state-content">
        <i class="icon icon-folder-open icon-4x text-muted" aria-hidden="true" />
        <h3>No tenants yet</h3>
        <p class="text-muted">Create one to expose models multi-node, across clusters, behind a single governed endpoint.</p>
        <button class="btn role-primary" type="button" @click="createNew">Create Tenant</button>
      </div>

      <table v-else class="table">
        <thead>
          <tr>
            <th>Name</th>
            <th>Endpoint</th>
            <th>Models</th>
            <th>Clusters</th>
            <th>Groups</th>
            <th>Quota used</th>
            <th>Status</th>
            <th class="text-right">Actions</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="t in tenants" :key="t.name">
            <td class="col-name">
              {{ t.displayName }}
              <div v-if="t.displayName !== t.name" class="col-sub">{{ t.name }}</div>
            </td>
            <td class="col-endpoint">{{ t.endpointUrl || '—' }}</td>
            <td>{{ t.modelIds.length }} model(s)</td>
            <td>{{ t.targetClusters.join(', ') || '—' }}</td>
            <td>{{ t.groupNames.join(', ') || '—' }}</td>
            <td>
              <ConsumptionGauge
                v-if="t.usagePercent !== undefined"
                :capacity="100"
                :used="t.usagePercent"
                :color-stops="QUOTA_COLOR_STOPS"
                units="%"
              />
              <span v-else class="text-muted">—</span>
            </td>
            <td>
              <span :class="['badge', phaseBadgeClass(t.phase)]">
                <i :class="['icon', phaseBadgeIcon(t.phase)]" aria-hidden="true" /> {{ t.phase }}
              </span>
            </td>
            <td class="text-right">
              <button class="btn btn-sm role-secondary" type="button" @click="test(t.name)">Test</button>
              <button class="btn btn-sm role-secondary" type="button" @click="edit(t.name)">Edit</button>
              <button class="btn btn-sm role-secondary" type="button" @click="remove(t.name)">Delete</button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </main>
</template>

<script lang="ts">
import { defineComponent, getCurrentInstance, onMounted, ref } from 'vue';
import ConsumptionGauge from '@shell/components/ConsumptionGauge';
import { listTenants, type TenantSummary } from '../services/tenant';
import { deleteAITenant } from '../utils/operator-api';

// The stops are the quota controller's own escalation thresholds (see
// tokenquotapolicy/window.go phaseFor): 95% elevated, 98% critical, 100%
// blocked. 100 is deliberately not a stop — PercentageBar sorts the keys as
// strings, so "100" would sort before "95" and mis-colour every bar.
const QUOTA_COLOR_STOPS = { 0: '--success', 95: '--warning', 98: '--error' };

export default defineComponent({
  name: 'SuseAITenants',

  components: { ConsumptionGauge },

  setup() {
    const vm = getCurrentInstance();
    const $router = (vm as any)?.proxy?.$router;
    const route = (vm as any)?.proxy?.$route;
    const currentClusterId = (route?.params?.cluster as string) || 'local';

    const loading = ref(true);
    const error = ref<string | null>(null);
    const tenants = ref<TenantSummary[]>([]);

    const load = async () => {
      loading.value = true;
      error.value = null;
      try {
        tenants.value = await listTenants();
      } catch (err: any) {
        console.error('Failed to load tenants:', err);
        error.value = err?.message || 'Failed to load tenants';
      } finally {
        loading.value = false;
      }
    };

    const createNew = () => {
      $router?.push({ name: 'c-cluster-suseai-tenant-wizard', params: { cluster: currentClusterId } }).catch(() => {});
    };
    const edit = (name: string) => {
      $router?.push({
        name:   'c-cluster-suseai-tenant-wizard',
        params: { cluster: currentClusterId },
        query:  { tenant: name },
      }).catch(() => {});
    };
    // Same page, opened straight at the endpoint step, where the key can be
    // issued and the endpoint tried without stepping through the whole wizard.
    const test = (name: string) => {
      $router?.push({
        name:   'c-cluster-suseai-tenant-wizard',
        params: { cluster: currentClusterId },
        query:  { tenant: name, step: 'endpoint' },
      }).catch(() => {});
    };

    // Deleting the tenant garbage-collects its deployments and access rules;
    // its groups and quota policies are shared and deliberately survive.
    const remove = async (name: string) => {
      if (!window.confirm(`Delete tenant "${ name }"? Its models and access rules are deleted with it.`)) return;
      try {
        await deleteAITenant(name);
        await load();
      } catch (err: any) {
        console.error('Failed to delete tenant:', err);
        error.value = err?.message || 'Failed to delete tenant';
      }
    };

    const phaseBadgeClass = (phase: string): string => {
      switch (phase) {
      case 'Running':  return 'badge-success';
      case 'Degraded': return 'badge-warning';
      case 'Failed':   return 'badge-error';
      default:         return 'badge-info';
      }
    };
    const phaseBadgeIcon = (phase: string): string => {
      switch (phase) {
      case 'Running':  return 'icon-checkmark';
      case 'Degraded': return 'icon-warning';
      case 'Failed':   return 'icon-x';
      default:         return 'icon-info';
      }
    };

    onMounted(load);

    return { QUOTA_COLOR_STOPS, loading, error, tenants, createNew, edit, test, remove, phaseBadgeClass, phaseBadgeIcon };
  }
});
</script>

<style lang="scss" scoped>
@keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }

.fixed-header { margin-bottom: 24px; }
.header-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
.page-subtitle { margin: 6px 0 0; color: var(--muted); font-size: 14px; max-width: 640px; }

.loading-state { display: flex; align-items: center; gap: 8px; color: var(--muted); padding: 12px 0; .icon-spinner { animation: spin 1s linear infinite; } }

.banner {
  margin-bottom: 20px; padding: 12px 16px; border-radius: 4px;
  &.bg-error { background-color: var(--error-banner-bg); border: 1px solid var(--error); color: var(--error); }
}

.empty-state-content {
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  text-align: center; padding: 60px 20px; max-width: 420px; margin: 40px auto;
  gap: 10px;
  .icon-4x { font-size: 64px; margin-bottom: 10px; opacity: 0.5; }
  h3 { margin: 0; color: var(--body-text); font-size: 20px; font-weight: 600; }
  p { margin: 0; color: var(--muted); line-height: 1.5; }
}

.table {
  width: 100%; border-collapse: collapse; background: var(--body-bg);
  border: 1px solid var(--border); border-radius: 8px; overflow: hidden;
  th {
    background: var(--sortable-table-header-bg); color: var(--body-text); padding: 12px;
    text-align: left; font-weight: 600; font-size: 13px; border-bottom: 1px solid var(--border);
    &.text-right { text-align: right; }
  }
  td {
    padding: 12px; border-bottom: 1px solid var(--border); vertical-align: middle; font-size: 13px;
    &.text-right { text-align: right; }
    &.col-name { font-weight: 600; color: var(--body-text); }
    &.col-endpoint { font-family: monospace; font-size: 12px; word-break: break-all; }
    .col-sub { font-weight: 400; font-size: 11px; color: var(--muted); }
  }
  tr:last-child td { border-bottom: none; }
  .text-right .btn + .btn { margin-left: 6px; }
}

.badge {
  display: inline-flex; align-items: center; gap: 4px; padding: 2px 9px; border-radius: 6px;
  font-size: 11px; font-weight: 700; .icon { font-size: 11px; }
  &.badge-success { background: rgba(52, 168, 83, 0.14); color: #227a3b; border: 1px solid rgba(52,168,83,0.5); }
  &.badge-warning { background: rgba(240, 173, 78, 0.16); color: #a5701a; border: 1px solid rgba(240,173,78,0.55); }
  &.badge-error   { background: rgba(217, 83, 79, 0.14); color: #b23b37; border: 1px solid rgba(217,83,79,0.5); }
  &.badge-info    { background: rgba(0, 120, 212, 0.12); color: #0a63b0; border: 1px solid rgba(0,120,212,0.45); }
}

.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 0 14px;
  height: 32px; border-radius: 6px; font-weight: 500; font-size: 13px; cursor: pointer;
  border: 1px solid; text-decoration: none;
  &.btn-sm { height: 28px; padding: 0 12px; font-size: 12px; }
  &.role-primary { background: var(--primary); border-color: var(--primary); color: var(--primary-text); &:hover { filter: brightness(0.9); } }
  &.role-secondary { background: var(--body-bg); border-color: var(--border); color: var(--body-text); &:hover { background: var(--hover-bg); } }
  .icon { font-size: 14px; }
}
</style>
