<template>
  <main class="main-layout">
    <div class="outlet">
      <header class="fixed-header">
        <div class="header-row">
          <div>
            <h1>Token Factory</h1>
            <p class="page-subtitle">
              Expose models across multiple clusters and nodes as governed, group-scoped
              endpoints — built on AIBrix.
            </p>
          </div>
          <button class="btn role-primary" type="button" @click="createNew">
            <i class="icon icon-plus" aria-hidden="true" /> Create Token Factory
          </button>
        </div>
      </header>

      <div v-if="error" class="banner bg-error"><span>{{ error }}</span></div>

      <div v-if="loading" class="loading-state">
        <i class="icon icon-spinner icon-spin" aria-hidden="true" /> Loading…
      </div>

      <div v-else-if="!setups.length" class="empty-state-content">
        <i class="icon icon-folder-open icon-4x text-muted" aria-hidden="true" />
        <h3>No Token Factory setups yet</h3>
        <p class="text-muted">Create one to expose models multi-node, across clusters, with group access rules.</p>
        <button class="btn role-primary" type="button" @click="createNew">Create Token Factory</button>
      </div>

      <table v-else class="table">
        <thead>
          <tr>
            <th>Name</th>
            <th>Models</th>
            <th>Clusters</th>
            <th>Groups</th>
            <th>Guardrail</th>
            <th>Status</th>
            <th class="text-right">Actions</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="s in setups" :key="s.name">
            <td class="col-name">{{ s.name }}</td>
            <td>{{ s.modelIds.length }} model(s)</td>
            <td>{{ s.targetClusters.join(', ') || '—' }}</td>
            <td>{{ s.groupNames.join(', ') || '—' }}</td>
            <td>{{ s.guardrailName || '—' }}</td>
            <td>
              <span :class="['badge', phaseBadgeClass(s.phase)]">
                <i :class="['icon', phaseBadgeIcon(s.phase)]" aria-hidden="true" /> {{ s.phase }}
              </span>
            </td>
            <td class="text-right">
              <button class="btn btn-sm role-secondary" type="button" @click="edit(s.name)">Edit</button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </main>
</template>

<script lang="ts">
import { defineComponent, getCurrentInstance, onMounted, ref } from 'vue';
import { listTokenFactorySetups, type TokenFactorySetupSummary } from '../services/token-factory-setup';

export default defineComponent({
  name: 'SuseAITokenFactory',

  setup() {
    const vm = getCurrentInstance();
    const $router = (vm as any)?.proxy?.$router;
    const route = (vm as any)?.proxy?.$route;
    const currentClusterId = (route?.params?.cluster as string) || 'local';

    const loading = ref(true);
    const error = ref<string | null>(null);
    const setups = ref<TokenFactorySetupSummary[]>([]);

    const load = async () => {
      loading.value = true;
      error.value = null;
      try {
        setups.value = await listTokenFactorySetups();
      } catch (err: any) {
        console.error('Failed to load Token Factory setups:', err);
        error.value = err?.message || 'Failed to load Token Factory setups';
      } finally {
        loading.value = false;
      }
    };

    const createNew = () => {
      $router?.push({ name: 'c-cluster-suseai-token-factory-wizard', params: { cluster: currentClusterId } }).catch(() => {});
    };
    const edit = (name: string) => {
      $router?.push({
        name:   'c-cluster-suseai-token-factory-wizard',
        params: { cluster: currentClusterId },
        query:  { setup: name },
      }).catch(() => {});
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

    return { loading, error, setups, createNew, edit, phaseBadgeClass, phaseBadgeIcon };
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
  }
  tr:last-child td { border-bottom: none; }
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
