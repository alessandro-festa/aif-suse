<script>
import AsyncButton    from '@shell/components/AsyncButton';
import Loading        from '@shell/components/Loading';
import LabeledSelect  from '@shell/components/form/LabeledSelect';
import { Banner }     from '@components/Banner';
import { BadgeState } from '@components/BadgeState';
import { Checkbox }   from '@components/Form/Checkbox';
import { ToggleSwitch } from '@components/Form/ToggleSwitch';
import {
  parsePacks, parseSettingsConfigMap, normaliseSettings, setPackMode, setComponentSelected,
  componentActive, desiredManifests, planApply, packInUseMessage, buildSettingsJson,
  detectHardware, defaultTargetCluster,
} from '../utils/vendor-packs';
import {
  listPackConfigMaps, getSettingsConfigMap, writeSettingsConfigMap, listPackManaged,
  serverSideApply, deleteObject, listWorkloads, listClusters, listNodes, listResourceSlices,
} from '../services/vendor-packs-api';
import { requestErrorMessage } from '../utils/rancher-request';

const S = 'suseai.pages.settings.sections.vendorPacks';

export default {
  name: 'VendorPacks',

  components: {
    AsyncButton, Loading, LabeledSelect, Banner, BadgeState, Checkbox, ToggleSwitch,
  },

  data() {
    return {
      expanded:     true,
      loading:      true,
      loadError:    null,
      packErrors:   [],
      packs:        [],
      settings:     { version: 1, packs: {} },
      hasSaved:     false,
      clusters:     [],
      // `${ vendor }@${ cluster }` -> 'detected' | 'notDetected' | 'unknown' | 'checking'
      hardware:     {},
      applyError:   null,
      applyResult:  null,
    };
  },

  mounted() {
    this.load();
  },

  computed: {
    modeOptions() {
      return [
        { label: this.t(`${ S }.mode.catalogOnly`), value: 'CatalogOnly' },
        { label: this.t(`${ S }.mode.enabled`), value: 'Enabled' },
      ];
    },
  },

  methods: {
    async load() {
      this.loading   = true;
      this.loadError = null;
      try {
        const [cms, settingsCm, clusters] = await Promise.all([
          listPackConfigMaps(this.$store),
          getSettingsConfigMap(this.$store),
          listClusters(this.$store).catch(() => []),
        ]);
        const { packs, errors } = parsePacks(cms);
        const saved = parseSettingsConfigMap(settingsCm);

        this.clusters   = clusters;
        this.packs      = packs;
        this.packErrors = errors;
        this.hasSaved   = !!saved;
        this.settings   = normaliseSettings(saved, packs, defaultTargetCluster(clusters.map((c) => c.value)));
        this.refreshHardware();
      } catch (e) {
        this.loadError = requestErrorMessage(e);
      } finally {
        this.loading = false;
      }
    },

    selection(pack) {
      return this.settings.packs[pack.vendor] || { mode: 'Off', targetCluster: '', components: [] };
    },

    isOn(pack) {
      return this.selection(pack).mode !== 'Off';
    },

    togglePack(pack, on) {
      this.settings = setPackMode(this.settings, this.packs, pack.vendor, on ? 'Enabled' : 'Off');
      if (on) this.checkHardware(pack);
    },

    setMode(pack, mode) {
      this.settings = setPackMode(this.settings, this.packs, pack.vendor, mode);
    },

    setCluster(pack, cluster) {
      this.settings = {
        ...this.settings,
        packs: { ...this.settings.packs, [pack.vendor]: { ...this.selection(pack), targetCluster: cluster } },
      };
      this.checkHardware(pack);
    },

    isSelected(pack, comp) {
      return this.selection(pack).components.includes(comp.id);
    },

    toggleComponent(pack, comp, on) {
      this.settings = setComponentSelected(this.settings, this.packs, pack.vendor, comp.id, !!on);
    },

    componentDimmed(pack, comp) {
      return !componentActive(comp, this.selection(pack).mode);
    },

    statusColor(comp) {
      return { available: 'bg-success', preview: 'bg-warning', planned: 'bg-darker' }[comp.status] || 'bg-info';
    },

    hwKey(pack) {
      return `${ pack.vendor }@${ this.selection(pack).targetCluster }`;
    },

    hwState(pack) {
      return this.hardware[this.hwKey(pack)] || 'unknown';
    },

    hwLabel(pack) {
      const cluster = this.clusterLabel(this.selection(pack).targetCluster);
      const key = { detected: 'detected', notDetected: 'notDetected', checking: 'checking' }[this.hwState(pack)] || 'unknown';

      return this.t(`${ S }.hardware.${ key }`, { vendor: pack.displayName, cluster }, true);
    },

    hwClass(pack) {
      return { detected: 'bg-success', notDetected: 'bg-warning', checking: 'bg-info' }[this.hwState(pack)] || 'bg-darker';
    },

    clusterLabel(id) {
      return this.clusters.find((c) => c.value === id)?.label || id || '-';
    },

    refreshHardware() {
      for (const p of this.packs) {
        if (this.isOn(p)) this.checkHardware(p);
      }
    },

    async checkHardware(pack) {
      const cluster = this.selection(pack).targetCluster;
      const key = `${ pack.vendor }@${ cluster }`;

      if (!cluster) {
        this.hardware = { ...this.hardware, [key]: 'unknown' };

        return;
      }
      if (this.hardware[key] && this.hardware[key] !== 'unknown') return;
      this.hardware = { ...this.hardware, [key]: 'checking' };

      const [nodes, slices] = await Promise.all([
        listNodes(this.$store, cluster),
        pack.detect.draDrivers.length ? listResourceSlices(this.$store, cluster) : Promise.resolve([]),
      ]);

      this.hardware = { ...this.hardware, [key]: detectHardware(pack.detect, nodes, slices) };
    },

    async apply(cb) {
      this.applyError  = null;
      this.applyResult = null;
      try {
        const { manifests, errors } = desiredManifests(this.packs, this.settings);

        if (errors.length) throw new Error(errors.join('; '));

        const existing = await listPackManaged(this.$store);
        let plan = planApply(manifests, existing, []);

        if (plan.remove.some((r) => r.kind === 'Blueprint')) {
          const workloads = await listWorkloads(this.$store);

          plan = planApply(manifests, existing, workloads);
        }
        if (plan.inUse.length) {
          this.applyError = packInUseMessage(plan.inUse);
          cb(false);

          return;
        }

        for (const obj of plan.apply) await serverSideApply(this.$store, obj);
        for (const obj of plan.remove) await deleteObject(this.$store, obj);
        await writeSettingsConfigMap(this.$store, buildSettingsJson(this.settings, this.packs));

        this.applyResult = {
          registered: plan.apply.map((o) => `${ o.kind } ${ o.metadata.name }`),
          removed:    plan.remove.map((o) => `${ o.kind } ${ o.metadata.name }`),
        };
        cb(true);
        await this.load();
      } catch (e) {
        this.applyError = requestErrorMessage(e);
        cb(false);
      }
    },
  },
};
</script>

<template>
  <div
    id="vendorPacks"
    class="box mt-10"
    data-testid="section-vendorPacks"
  >
    <div
      class="accordion-header"
      role="button"
      tabindex="0"
      @click="expanded = !expanded"
      @keydown.space.enter.prevent="expanded = !expanded"
    >
      <i :class="expanded ? 'icon icon-chevron-down' : 'icon icon-chevron-right'" />
      <h2>{{ t('suseai.pages.settings.sections.vendorPacks.title') }}</h2>
    </div>

    <div
      v-if="expanded"
      class="mt-15"
    >
      <p class="text-muted mb-15">
        {{ t('suseai.pages.settings.sections.vendorPacks.summary') }}
      </p>

      <Loading
        v-if="loading"
        mode="relative"
      />

      <Banner
        v-else-if="loadError"
        color="error"
        :label="loadError"
      />

      <template v-else>
        <Banner
          v-for="(err, i) in packErrors"
          :key="`pack-err-${ i }`"
          color="warning"
          :label="err"
        />

        <Banner
          v-if="!packs.length"
          color="info"
          data-testid="vendorPacks-empty"
          :label="t('suseai.pages.settings.sections.vendorPacks.empty', {}, true)"
        />

        <template v-else>
          <Banner
            v-if="!hasSaved"
            color="info"
            :label="t('suseai.pages.settings.sections.vendorPacks.notSaved', {}, true)"
          />

          <div
            v-for="pack in packs"
            :key="pack.vendor"
            class="pack-card mb-10"
            :style="{ borderLeftColor: pack.color || 'var(--border)' }"
            :data-testid="`vendor-pack-${ pack.vendor }`"
          >
            <div class="pack-header">
              <span
                class="pack-badge"
                :style="{ backgroundColor: pack.color || 'var(--darker)' }"
              >{{ pack.displayName }}</span>
              <div class="pack-title">
                <h3>{{ pack.displayName }}</h3>
                <p class="text-muted">
                  {{ pack.description }}
                </p>
              </div>
              <BadgeState
                v-if="isOn(pack)"
                :color="hwClass(pack)"
                :label="hwLabel(pack)"
                :data-testid="`vendor-pack-hw-${ pack.vendor }`"
              />
              <ToggleSwitch
                :value="isOn(pack)"
                :on-label="t('suseai.pages.settings.sections.vendorPacks.on')"
                :off-label="t('suseai.pages.settings.sections.vendorPacks.off')"
                @update:value="togglePack(pack, $event)"
              />
            </div>

            <template v-if="isOn(pack)">
              <div class="row mt-15 mb-10">
                <div class="col span-4">
                  <LabeledSelect
                    :value="selection(pack).mode"
                    :label="t('suseai.pages.settings.sections.vendorPacks.mode.label')"
                    :options="modeOptions"
                    @update:value="setMode(pack, $event)"
                  />
                </div>
                <div class="col span-4">
                  <LabeledSelect
                    :value="selection(pack).targetCluster"
                    :label="t('suseai.pages.settings.sections.vendorPacks.targetCluster')"
                    :options="clusters"
                    @update:value="setCluster(pack, $event)"
                  />
                </div>
                <div
                  v-if="pack.catalog && pack.catalog.label"
                  class="col span-4 catalog-col"
                >
                  <span class="text-muted">
                    {{ t('suseai.pages.settings.sections.vendorPacks.catalog') }}: {{ pack.catalog.label }}
                  </span>
                </div>
              </div>

              <Banner
                v-if="selection(pack).mode === 'CatalogOnly'"
                color="info"
                :label="t('suseai.pages.settings.sections.vendorPacks.catalogOnlyNote')"
              />

              <ul class="pack-components">
                <li
                  v-for="comp in pack.components"
                  :key="comp.id"
                  :class="{ dimmed: componentDimmed(pack, comp) }"
                  :data-testid="`vendor-pack-${ pack.vendor }-${ comp.id }`"
                >
                  <div class="component-row">
                    <Checkbox
                      :value="isSelected(pack, comp)"
                      :label="comp.label"
                      :disabled="comp.status === 'planned'"
                      @update:value="toggleComponent(pack, comp, $event)"
                    />
                    <BadgeState
                      :color="comp.status === 'preview' ? hwClass(pack) : statusColor(comp)"
                      :label="comp.status === 'preview' ? hwLabel(pack) : t(`suseai.pages.settings.sections.vendorPacks.status.${ comp.status }`)"
                      :data-testid="`vendor-pack-status-${ pack.vendor }-${ comp.id }`"
                    />
                    <BadgeState
                      v-if="comp.shared"
                      color="bg-info"
                      :label="t('suseai.pages.settings.sections.vendorPacks.shared')"
                    />
                    <i
                      v-if="comp.requiresHardware && hwState(pack) !== 'detected'"
                      :title="t('suseai.pages.settings.sections.vendorPacks.requiresHardware', { vendor: pack.displayName }, true)"
                      class="icon icon-warning text-warning"
                      :aria-label="t('suseai.pages.settings.sections.vendorPacks.requiresHardware', { vendor: pack.displayName }, true)"
                    />
                    <a
                      v-if="comp.docs"
                      :href="comp.docs"
                      target="_blank"
                      rel="noopener noreferrer"
                    >{{ t('suseai.pages.settings.sections.learnMore') }} <i class="icon icon-external-link" /></a>
                  </div>
                  <p
                    v-if="comp.description"
                    class="text-muted component-description"
                  >
                    {{ comp.description }}
                  </p>
                </li>
              </ul>
            </template>
          </div>
        </template>

        <Banner
          v-if="applyError"
          color="error"
          data-testid="vendorPacks-apply-error"
          :label="applyError"
        />
        <Banner
          v-if="applyResult"
          color="success"
          data-testid="vendorPacks-apply-success"
        >
          <div>
            <strong>{{ t('suseai.pages.settings.sections.vendorPacks.applied') }}</strong>
            <div>
              {{ t('suseai.pages.settings.sections.vendorPacks.registered') }}:
              {{ applyResult.registered.length ? applyResult.registered.join(', ') : t('suseai.pages.settings.sections.vendorPacks.none') }}
            </div>
            <div>
              {{ t('suseai.pages.settings.sections.vendorPacks.removed') }}:
              {{ applyResult.removed.length ? applyResult.removed.join(', ') : t('suseai.pages.settings.sections.vendorPacks.none') }}
            </div>
          </div>
        </Banner>

        <div
          v-if="packs.length"
          class="footer-bar"
        >
          <AsyncButton
            data-testid="vendorPacks-apply"
            :action-label="t('suseai.pages.settings.sections.vendorPacks.apply')"
            @click="apply"
          />
        </div>
      </template>
    </div>
  </div>
</template>

<style lang="scss" scoped>
.accordion-header {
  display: flex;
  align-items: center;
  gap: 10px;
  cursor: pointer;
  width: fit-content;

  h2 {
    margin: 0;
  }

  &:focus-visible {
    outline: var(--outline-width) solid var(--outline);
  }
}

.box {
  border-radius: var(--border-radius);
  border: 1px solid var(--border);
  padding: 15px;
}

.pack-card {
  border: 1px solid var(--border);
  border-left-width: 6px;
  border-radius: var(--border-radius);
  padding: 15px;
}

.pack-header {
  display: flex;
  align-items: center;
  gap: 12px;

  .pack-title {
    flex: 1;

    h3 {
      margin: 0;
    }

    p {
      margin: 2px 0 0;
    }
  }
}

.pack-badge {
  color: #fff;
  font-weight: 600;
  font-size: 12px;
  padding: 4px 8px;
  border-radius: var(--border-radius);
  white-space: nowrap;
}

.catalog-col {
  display: flex;
  align-items: center;
}

.pack-components {
  list-style: none;
  margin: 10px 0 0;
  padding: 0;

  li {
    padding: 6px 0;
    border-top: 1px solid var(--border);

    &.dimmed {
      opacity: 0.5;
    }
  }

  .component-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .component-description {
    margin: 2px 0 0 26px;
  }
}

.footer-bar {
  display: flex;
  justify-content: flex-end;
  margin-top: 15px;
}
</style>
