<script lang="ts" setup>
// Instance and workspace selectors shared by the NeMo Helix capability pages.
// It also guards them: the page body renders only once a Helix API is found.
import { onMounted, getCurrentInstance } from 'vue';
import { Banner } from '@components/Banner';
import Loading    from '@shell/components/Loading';
import { PRODUCT, PAGE_TYPES } from '../../config/suseai';
import { helixInstanceKey } from '../../services/helix/helix-client';
import { useHelixInstance } from '../../composables/useHelixInstance';
import { useHelixWorkspace } from '../../composables/useHelixWorkspace';

const vm      = getCurrentInstance()!.proxy as any;
const cluster = (vm.$route?.params?.cluster as string) || '_';

const { instances, selected, selectedKey, loaded, error, select, refresh } = useHelixInstance(vm.$store);
const { workspaces, workspace, select: selectWorkspace } = useHelixWorkspace(selected);

const overviewRoute = { name: `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_OVERVIEW }`, params: { cluster } };

onMounted(() => {
  if (!loaded.value) void refresh();
});
</script>

<template>
  <div>
    <Loading v-if="!loaded" />
    <Banner
      v-else-if="error"
      color="error"
    >
      {{ error }}
    </Banner>
    <Banner
      v-else-if="!selected"
      color="info"
    >
      The Agentic Platform is not enabled, or its API is not up yet.
      <router-link :to="overviewRoute">
        Go to the Overview
      </router-link>
      to enable it.
    </Banner>
    <template v-else>
      <div class="context-bar mb-20">
        <label>
          Instance
          <select
            v-if="instances.length > 1"
            :value="selectedKey || helixInstanceKey(selected)"
            @change="select(($event.target as HTMLSelectElement).value)"
          >
            <option
              v-for="i in instances"
              :key="helixInstanceKey(i)"
              :value="helixInstanceKey(i)"
            >
              {{ i.displayName }} ({{ i.clusterId }})
            </option>
          </select>
          <span v-else>{{ selected.displayName }} <span class="text-muted">({{ selected.clusterId }})</span></span>
        </label>
        <label>
          Workspace
          <select
            :value="workspace"
            @change="selectWorkspace(($event.target as HTMLSelectElement).value)"
          >
            <option
              v-for="w in (workspaces.length ? workspaces : [{ name: workspace }])"
              :key="w.name"
              :value="w.name"
            >
              {{ w.name }}
            </option>
          </select>
        </label>
      </div>
      <slot
        :instance="selected"
        :workspace="workspace"
      />
    </template>
  </div>
</template>

<style lang="scss" scoped>
.context-bar {
  display: flex;
  gap: 24px;
  align-items: center;

  label {
    display: flex;
    align-items: center;
    gap: 8px;
    color: var(--muted);
    margin: 0;

    span, select { color: var(--body-text); }
  }

  select { width: auto; min-width: 140px; }
}
</style>
