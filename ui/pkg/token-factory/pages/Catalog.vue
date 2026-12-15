<script setup lang="ts">
// Token Factory catalog, laid out like the SAIF Apps catalog: search and filter, cards, and
// a detail drawer. Entries are engine offerings registered by tf-engine-* Blueprints
// (ConfigMaps labelled token-factory.suse.com/catalog=platform); each card shows which
// factories publish it to tenants and at what price.
import {
  computed, getCurrentInstance, onMounted, onUnmounted, ref
} from 'vue';
import { Banner } from '@components/Banner';
import Loading from '@shell/components/Loading';
import { loadCatalog, type CatalogItem } from '../services/token-factory';
import { fmtPrice } from '../utils/format';
import { BLANK_CLUSTER, PAGES, routeName } from '../config';
import nvidiaLogo from '../assets/nvidia-logo.svg';
import nvidiaLogoDark from '../assets/nvidia-logo-light.svg';

const vm = getCurrentInstance()!.proxy as any;
const store = vm.$store;
const loading = ref(true);
const error = ref('');
const items = ref<CatalogItem[]>([]);
const search = ref('');
const engine = ref('');
const detail = ref<CatalogItem | null>(null);
const copied = ref(false);

async function load() {
  loading.value = true;
  error.value = '';
  try {
    items.value = (await loadCatalog(store)).items;
  } catch (e: any) {
    error.value = e?.message || 'Cannot read the Token Factory catalog';
  } finally {
    loading.value = false;
  }
}

const engines = computed(() => [...new Set(items.value.map(i => i.data.engine).filter(Boolean))].sort());
const filtered = computed(() => {
  const q = search.value.trim().toLowerCase();

  return items.value.filter(i => (!engine.value || i.data.engine === engine.value) &&
    (!q || [i.title, i.data.servedModel, i.data.name, i.vendor, i.description].some(v => (v || '').toLowerCase().includes(q))));
});

const engineLabel = (e: string) => ({ 'nim-pool': 'NIM pool', dynamo: 'Dynamo', vllm: 'vLLM' } as Record<string, string>)[e] || e || 'Engine';
const lowestPrice = (i: CatalogItem) => {
  const prices = i.offers.filter(o => o.inputPerM || o.outputPerM);

  if (!prices.length) return '';
  const min = prices.reduce((a, b) => (a.inputPerM + a.outputPerM <= b.inputPerM + b.outputPerM ? a : b));

  return `from ${ fmtPrice(min.inputPerM) } in · ${ fmtPrice(min.outputPerM) } out per 1M tokens`;
};

const snippet = computed(() => {
  const o = detail.value?.offers.find(x => x.factory.endpoint);

  if (!o) return '';

  return `curl ${ o.factory.endpoint }/chat/completions \\
  -H "Authorization: Bearer $TF_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model": "${ o.offeringId }", "messages": [{"role": "user", "content": "Hello"}]}'`;
});

async function copySnippet() {
  await navigator.clipboard.writeText(snippet.value);
  copied.value = true;
  setTimeout(() => (copied.value = false), 1500);
}

function openFactory(namespace: string, name: string) {
  vm.$router.push({ name: routeName(PAGES.FACTORY), params: { cluster: BLANK_CLUSTER, namespace, name } });
}

const onKey = (e: KeyboardEvent) => {
  if (e.key === 'Escape') detail.value = null;
};

onMounted(() => {
  load();
  window.addEventListener('keydown', onKey);
});
onUnmounted(() => window.removeEventListener('keydown', onKey));
</script>

<template>
  <main class="tf-page">
    <header class="page-header">
      <div>
        <h1>Catalog</h1>
        <p class="text-muted sub">
          Models served by the shared engines (NIM pool, Dynamo, vLLM). Factories publish them to their tenants as priced, token-metered offerings.
        </p>
      </div>
    </header>

    <div class="toolbar">
      <div class="search-box">
        <label
          for="tf-search"
          class="sr-only"
        >Search the catalog</label>
        <input
          id="tf-search"
          v-model="search"
          type="search"
          placeholder="Search models"
        >
      </div>
      <select
        v-model="engine"
        aria-label="Filter by engine"
        class="filter"
      >
        <option value="">
          All engines
        </option>
        <option
          v-for="e in engines"
          :key="e"
          :value="e"
        >
          {{ engineLabel(e) }}
        </option>
      </select>
      <button
        class="btn role-secondary"
        type="button"
        :disabled="loading"
        @click="load"
      >
        Refresh
      </button>
    </div>

    <Banner
      v-if="error"
      color="error"
    >
      {{ error }}
    </Banner>
    <Loading v-if="loading" />

    <template v-else>
      <div
        class="results-text"
        aria-live="polite"
      >
        Showing {{ filtered.length }} of {{ items.length }} models
      </div>

      <div
        v-if="!items.length"
        class="empty"
      >
        <h3>No engines registered</h3>
        <p class="text-muted">
          Deploy the <code>tf-engine-nim-pool</code> Blueprint to register the NIMs already running in the cluster.
        </p>
      </div>

      <div
        v-else
        class="tiles-grid"
        role="grid"
        aria-label="Token Factory catalog"
      >
        <div
          v-for="i in filtered"
          :key="`${ i.cluster }/${ i.namespace }/${ i.name }`"
          class="tf-tile"
          :class="{ active: detail === i }"
          role="button"
          tabindex="0"
          :aria-label="`${ i.title }, ${ engineLabel(i.data.engine) }, offered by ${ i.offers.length } factories`"
          @click="detail = i"
          @keydown.enter="detail = i"
          @keydown.space.prevent="detail = i"
        >
          <div class="tile-header">
            <template v-if="i.vendor === 'NVIDIA'">
              <img
                :src="nvidiaLogo"
                alt=""
                class="tile-logo nvidia-logo--light"
              >
              <img
                :src="nvidiaLogoDark"
                alt=""
                class="tile-logo nvidia-logo--dark"
              >
            </template>
            <div
              v-else
              class="tile-logo placeholder"
            >
              {{ i.title.slice(0, 1) }}
            </div>
            <div class="tile-info">
              <h3 class="tile-title">
                {{ i.title }}
              </h3>
              <div class="tile-meta">
                <span class="tile-meta-item">{{ engineLabel(i.data.engine) }}</span>
                <span
                  v-if="i.data.modality"
                  class="tile-meta-item"
                >{{ i.data.modality }}</span>
                <span
                  v-if="i.data.maxModelLen"
                  class="tile-meta-item"
                >{{ Math.round(Number(i.data.maxModelLen) / 1024) }}K context</span>
              </div>
            </div>
          </div>
          <div class="tile-content">
            <p class="tile-description">
              {{ i.description }}
            </p>
            <p
              v-if="lowestPrice(i)"
              class="tile-price"
            >
              {{ lowestPrice(i) }}
            </p>
          </div>
          <div class="tile-footer">
            <span
              class="offered"
              :class="{ none: !i.offers.length }"
            >
              <i
                class="icon"
                :class="i.offers.length ? 'icon-checkmark' : 'icon-info'"
                aria-hidden="true"
              />
              {{ i.offers.length ? `Offered by ${ i.offers.length } ${ i.offers.length === 1 ? 'factory' : 'factories' }` : 'Not offered by any factory' }}
            </span>
            <button
              class="btn role-secondary btn-sm"
              type="button"
              @click.stop="detail = i"
            >
              Details
            </button>
          </div>
        </div>
        <div
          v-for="n in 3"
          :key="`filler-${ n }`"
          class="tf-tile filler"
        />
      </div>
    </template>

    <transition name="tf-drawer">
      <aside
        v-if="detail"
        class="tf-drawer"
        role="dialog"
        :aria-label="detail.title"
      >
        <div class="drawer-header">
          <template v-if="detail.vendor === 'NVIDIA'">
            <img
              :src="nvidiaLogo"
              alt=""
              class="tile-logo nvidia-logo--light"
            >
            <img
              :src="nvidiaLogoDark"
              alt=""
              class="tile-logo nvidia-logo--dark"
            >
          </template>
          <div class="drawer-title">
            <h3>{{ detail.title }}</h3>
            <div class="tile-meta">
              <span class="tile-meta-item">{{ engineLabel(detail.data.engine) }}</span>
              <span
                v-if="detail.vendor"
                class="tile-meta-item"
              >{{ detail.vendor }}</span>
            </div>
          </div>
          <button
            class="drawer-close"
            type="button"
            aria-label="Close"
            @click="detail = null"
          >
            <i class="icon icon-close" />
          </button>
        </div>
        <hr>

        <section>
          <h4>Overview</h4>
          <p>{{ detail.description }}</p>
        </section>

        <section>
          <h4>Details</h4>
          <dl>
            <dt>Served model</dt><dd><code>{{ detail.data.servedModel || detail.data.name }}</code></dd>
            <dt>Modality</dt><dd>{{ detail.data.modality || '—' }}</dd>
            <dt>Context</dt><dd>{{ detail.data.maxModelLen ? `${ Number(detail.data.maxModelLen).toLocaleString('en') } tokens` : '—' }}</dd>
            <dt>Engine</dt><dd>{{ engineLabel(detail.data.engine) }}</dd>
            <dt>Runs on</dt><dd>{{ detail.cluster }} · namespace {{ detail.namespace }}</dd>
            <dt>Engine endpoint</dt><dd><code class="small">{{ detail.data.apiBase || '—' }}</code></dd>
          </dl>
          <p class="text-muted small">
            The engine endpoint is cluster-internal: NetworkPolicy lets only factory gateways reach it.
          </p>
        </section>

        <section>
          <h4>Offered by factories</h4>
          <p
            v-if="!detail.offers.length"
            class="text-muted"
          >
            No factory offers this model yet. Add it to a factory's model list (tf-factory Blueprint, litellm values); a one-click “Publish to factory” comes with the TokenFactory resource (M3).
          </p>
          <table
            v-else
            class="sortable-table offers"
          >
            <thead>
              <tr>
                <th>Factory</th><th>Offering id</th><th class="num">
                  Input / 1M
                </th><th class="num">
                  Output / 1M
                </th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="o in detail.offers"
                :key="o.factory.namespace + o.offeringId"
              >
                <td>
                  <a
                    href="#"
                    @click.prevent="openFactory(o.factory.namespace, o.factory.name)"
                  >{{ o.factory.displayName }}</a>
                </td>
                <td><code class="small">{{ o.offeringId }}</code></td>
                <td class="num">
                  {{ fmtPrice(o.inputPerM) }}
                </td>
                <td class="num">
                  {{ fmtPrice(o.outputPerM) }}
                </td>
              </tr>
            </tbody>
          </table>
          <p
            v-if="detail.unknown"
            class="text-muted small"
          >
            {{ detail.unknown }} factory(ies) could not be checked (no access to tf-credentials, or gateway down).
          </p>
        </section>

        <section v-if="snippet">
          <h4>Consume it</h4>
          <p class="text-muted small">
            Tenants call it on their factory's OpenAI-compatible endpoint with one of their API keys.
          </p>
          <div class="snippet">
            <pre>{{ snippet }}</pre>
            <button
              class="btn btn-sm role-secondary"
              type="button"
              @click="copySnippet"
            >
              {{ copied ? 'Copied' : 'Copy' }}
            </button>
          </div>
        </section>
      </aside>
    </transition>
  </main>
</template>

<style scoped>
.page-header { margin-bottom: 16px; }
.sub { margin-top: 4px; max-width: 760px; }
.toolbar { display: flex; gap: 12px; align-items: center; margin-bottom: 12px; }
.search-box { flex: 1; max-width: 480px; }
.search-box input { width: 100%; height: 40px; }
.filter { width: auto; min-width: 160px; height: 40px; }
.results-text { color: var(--muted); font-size: 13px; margin: 6px 0 14px; }
.empty { padding: 40px; text-align: center; border: 1px dashed var(--border); border-radius: 14px; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }

/* Same tile anatomy as the SAIF Apps catalog. */
.tiles-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); gap: 20px; align-items: stretch; }
.tf-tile {
  display: flex; flex-direction: column; gap: 16px; min-height: 220px; padding: 20px;
  border: 1px solid var(--border); border-radius: 14px; background: transparent; cursor: pointer;
  transition: border-color .2s ease;
}
.tf-tile:hover, .tf-tile.active { border-color: var(--primary); }
.tf-tile:focus { outline: 2px solid var(--primary); outline-offset: 2px; }
.tf-tile.filler { visibility: hidden; min-height: 0; padding: 0; border: 0; }
.tile-header { display: flex; align-items: flex-start; gap: 16px; }
.tile-logo {
  width: 52px; height: 52px; object-fit: contain; border-radius: 12px; flex-shrink: 0; padding: 8px;
  background: var(--accent-btn); border: 1px solid var(--border); box-shadow: 0 2px 4px rgba(15, 23, 42, .08);
}
.tile-logo.placeholder { display: flex; align-items: center; justify-content: center; font-weight: 600; font-size: 20px; color: var(--primary); }
.tile-info { flex: 1; min-width: 0; }
.tile-title { margin: 0; font-size: 14px; font-weight: 600; line-height: 1.4; color: var(--body-text); }
.tile-meta { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 6px; color: var(--muted); font-size: 12px; }
.tile-meta-item { font-weight: 500; }
.tile-meta-item + .tile-meta-item { position: relative; padding-left: 12px; }
.tile-meta-item + .tile-meta-item::before { content: '•'; position: absolute; left: 2px; }
.tile-content { flex: 1; display: flex; flex-direction: column; gap: 10px; }
.tile-description { margin: 0; line-height: 1.5; color: var(--body-text); display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.tile-price { margin: 0; font-size: 12px; color: var(--muted); }
.tile-footer { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding-top: 12px; border-top: 1px solid var(--border); }
.offered { font-size: 13px; color: var(--success); display: inline-flex; gap: 6px; align-items: center; }
.offered.none { color: var(--muted); }

/* Detail drawer, as in the Apps catalog. */
.tf-drawer {
  position: fixed; top: 55px; right: 0; width: 580px; height: calc(100vh - 55px); z-index: 900; overflow-y: auto;
  background: var(--body-bg); border-left: 1px solid var(--border); padding: 24px; box-shadow: -8px 0 24px rgba(0, 0, 0, .08);
}
.drawer-header { display: flex; gap: 16px; align-items: flex-start; }
.drawer-title { flex: 1; }
.drawer-title h3 { margin: 0; font-size: 18px; }
.drawer-close { background: none; border: 0; color: var(--muted); cursor: pointer; font-size: 18px; }
.tf-drawer hr { border: 0; border-top: 1px solid var(--border); margin: 20px -24px; }
.tf-drawer section { margin-bottom: 22px; }
.tf-drawer h4 { font-size: 14px; font-weight: 600; margin-bottom: 8px; }
dl { display: grid; grid-template-columns: 130px 1fr; gap: 8px 12px; margin: 0 0 8px; font-size: 13px; }
dt { color: var(--muted); }
dd { margin: 0; word-break: break-all; }
.small { font-size: 12px; }
.offers { width: 100%; }
.num { text-align: right; font-variant-numeric: tabular-nums; }
.snippet { position: relative; }
.snippet pre { margin: 0; padding: 12px 84px 12px 14px; border-radius: 6px; background: #0f1a17; color: #e6efe9; font-size: 12px; white-space: pre-wrap; word-break: break-all; }
.snippet button { position: absolute; top: 8px; right: 8px; }
.tf-drawer-enter-active, .tf-drawer-leave-active { transition: transform .3s ease; }
.tf-drawer-enter-from, .tf-drawer-leave-to { transform: translateX(100%); }
</style>
