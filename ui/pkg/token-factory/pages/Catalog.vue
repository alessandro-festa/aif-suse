<script setup lang="ts">
// Token Factory catalog, laid out like the SAIF Apps catalog (search, filters, cards, detail
// drawer). Two kinds of cards:
//   - Deployed: models served by a shared engine and registered in the catalog (labelled
//     ConfigMaps). They can be published to factories with a price, and unpublished.
//   - NGC: the NGC model NIM catalog (a snapshot, data/ngc-nim-models.json), shown as a
//     showcase of what can be deployed next. Nothing is deployed from these cards.
//   - AIM: the AMD Inference Microservices catalog (data/amd-aim-models.json), also a showcase.
// The vendor-pack settings (services/packs.ts) decide which catalogs are shown: one availability
// filter per enabled pack catalog. Without pack settings only NVIDIA is shown, as in the alpha.
import {
  computed, getCurrentInstance, onMounted, onUnmounted, reactive, ref, watch
} from 'vue';
import { Banner } from '@components/Banner';
import { LabeledInput } from '@components/Form/LabeledInput';
import LabeledSelect from '@shell/components/form/LabeledSelect';
import AppModal from '@shell/components/AppModal';
import Loading from '@shell/components/Loading';
import { clusterName, loadClusterNames, allClusterIds } from '../services/clusters';
import DynamoSettings from '../components/DynamoSettings.vue';
import { dgdRefFromEntry } from '../services/dynamo';
import {
  loadCatalog, publishOffering, unpublishOffering, discoverEngines, registerCatalogEntry, unregisterCatalogEntry,
  OFFERING_ID_RE, CATALOG_NAME_RE, ENGINE_LABELS, endpointReachableFrom, type CatalogItem, type CatalogOffer, type Factory, type EngineCandidate,
} from '../services/token-factory';
import { matchNgc, type NgcModel } from '../services/ngc';
import {
  matchAim, hfUrl, aimRunsOn, AIM_BUILD_URL, AIM_FAMILY_LABEL, type AimModel
} from '../services/aim';
import {
  loadPacks, resolvePacks, vendorBadge, type PackState, type VendorBadge
} from '../services/packs';
import { fmtPrice } from '../utils/format';
import { BLANK_CLUSTER, PAGES, routeName } from '../config';
import nvidiaLogo from '../assets/nvidia-logo.svg';
import nvidiaLogoDark from '../assets/nvidia-logo-light.svg';

type Card =
  | { type: 'deployed'; key: string; item: CatalogItem; ngc: NgcModel | null; aim: AimModel | null }
  | { type: 'ngc'; key: string; ngc: NgcModel; aim?: undefined }
  | { type: 'aim'; key: string; aim: AimModel; ngc?: undefined };
/** 'all', 'deployed', or a pack catalog id (ngc, aim). */
type Availability = string;

const PAGE = 48;
/** Catalog ids whose data this package ships. */
const SHIPPED_CATALOGS = ['ngc', 'aim'];

const vm = getCurrentInstance()!.proxy as any;
const store = vm.$store;

loadClusterNames(store);
const loading = ref(true);
const error = ref('');
const notice = ref('');
const items = ref<CatalogItem[]>([]);
const factories = ref<Factory[]>([]);
const ngc = ref<NgcModel[]>([]);
const ngcSnapshot = ref('');
const aim = ref<AimModel[]>([]);
const aimGenerated = ref('');
const packs = ref<PackState>(resolvePacks([], null));
const search = ref('');
const availability = ref<Availability>('all');
const kind = ref('');
const publisher = ref('');
const limit = ref(PAGE);
const detailKey = ref('');
const copied = ref(false);

// NVIDIA Dynamo: Deploy on Dynamo (create) and Engine settings of a deployed Dynamo model (TF-EN-011/015).
const dynamo = ref<{ create: boolean; clusters: string[]; ref: { cluster: string; namespace: string; name: string } | null } | null>(null);
const nvidiaOn = computed(() => !packs.value.fromCluster || packs.value.enabled.some(p => p.vendor === 'nvidia'));

async function openDeployDynamo() {
  dynamo.value = { create: true, clusters: await allClusterIds(store).catch(() => ['local']), ref: null };
}

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const [cat, p] = await Promise.all([loadCatalog(store), loadPacks(store)]);
    const on = (id: string) => p.enabled.some(x => x.catalog?.id === id);
    const [snap, aimSnap] = await Promise.all([
      on('ngc') && !ngc.value.length ? import('../data/ngc-nim-models.json') : null,
      on('aim') && !aim.value.length ? import('../data/amd-aim-models.json') : null,
    ]);

    items.value = cat.items;
    factories.value = cat.factories;
    packs.value = p;
    if (snap) {
      const d: any = (snap as any).default || snap;

      ngc.value = d.models || [];
      ngcSnapshot.value = d.snapshot || '';
    }
    if (aimSnap) {
      const d: any = (aimSnap as any).default || aimSnap;

      aim.value = d.models || [];
      aimGenerated.value = (d.generatedAt || '').slice(0, 10);
    }
  } catch (e: any) {
    error.value = e?.message || 'Cannot read the Token Factory catalog';
  } finally {
    loading.value = false;
  }
}

const catalogOn = (id: string) => packs.value.enabled.some(p => p.catalog?.id === id);
const AVAILABILITY = computed<[Availability, string][]>(() => [
  ['all', 'All'], ['deployed', 'Deployed'],
  ...packs.value.enabled.flatMap(p => (p.catalog && SHIPPED_CATALOGS.includes(p.catalog.id) ? [[p.catalog.id, p.catalog.label] as [Availability, string]] : [])),
]);

watch(AVAILABILITY, (a) => {
  if (!a.some(([v]) => v === availability.value)) availability.value = 'all';
});

// A deployed model hides its NGC or AIM twin, so a model appears once.
const cards = computed<Card[]>(() => {
  const showNgc = catalogOn('ngc'), showAim = catalogOn('aim');
  const deployed = items.value.map(i => ({
    type:  'deployed' as const,
    key:   `d:${ i.cluster }/${ i.namespace }/${ i.name }`,
    item:  i,
    ngc:   i.vendor === 'nvidia' ? matchNgc(ngc.value, i.data) : null,
    aim:   i.vendor === 'amd' ? matchAim(aim.value, i.data) : null,
  }));
  const taken = new Set(deployed.flatMap(c => [c.ngc?.id, c.aim?.id]).filter(Boolean));

  return [
    ...deployed,
    ...(showNgc ? ngc.value.filter(m => !taken.has(m.id)).map(m => ({ type: 'ngc' as const, key: `n:${ m.id }`, ngc: m })) : []),
    ...(showAim ? aim.value.filter(m => !taken.has(m.id)).map(m => ({ type: 'aim' as const, key: `a:${ m.id }`, aim: m })) : []),
  ];
});
const detail = computed(() => cards.value.find(c => c.key === detailKey.value) || null);

const kinds = computed(() => [...new Set(cards.value.map(c => cardKind(c)))].sort());
const publishers = computed(() => {
  const n = new Map<string, number>();

  for (const c of cards.value) {
    const p = cardPublisher(c);

    if (p) n.set(p, (n.get(p) || 0) + 1);
  }

  return [...n.entries()].sort((a, b) => b[1] - a[1]).map(([p]) => p);
});

const modalityKind = (m: string) => (m === 'embedding' ? 'Embedding' : m === 'vision' ? 'Vision' : 'Language');
function cardKind(c: Card): string {
  if (c.type === 'ngc') return c.ngc.kind;
  if (c.type === 'aim') return c.aim.kind;
  if (c.item.data.engine === 'vllm-sr') return 'Router';

  return c.ngc?.kind || c.aim?.kind || modalityKind(c.item.data.modality);
}
function cardPublisher(c: Card): string {
  if (c.type === 'ngc') return c.ngc.publisher;
  if (c.type === 'aim') return c.aim.publisher;

  return c.item.publisher || c.ngc?.publisher || c.aim?.publisher || '';
}
const cardTitle = (c: Card) => (c.type === 'ngc' ? c.ngc.displayName : c.type === 'aim' ? c.aim.displayName : c.item.title);
const cardDescription = (c: Card) => (c.type === 'ngc' ? c.ngc.description || 'NVIDIA NIM microservice.' : c.type === 'aim' ? c.aim.description : c.item.description);
/** Accelerator vendor badge: pack colour, else NVIDIA green for NGC/NIM entries and AMD red for AIM. */
const cardBadge = (c: Card): VendorBadge | null => vendorBadge(c.type === 'ngc' ? 'nvidia' : c.type === 'aim' ? 'amd' : c.item.vendor, packs.value);
const isRouter = (c: Card) => c.type === 'deployed' && c.item.data.engine === 'vllm-sr';
const initial = (c: Card) => (cardPublisher(c) || cardTitle(c)).slice(0, 1).toUpperCase();

const filtered = computed(() => {
  const q = search.value.trim().toLowerCase();

  return cards.value.filter((c) => {
    if (availability.value !== 'all' && c.type !== availability.value) return false;
    if (kind.value && cardKind(c) !== kind.value) return false;
    if (publisher.value && cardPublisher(c) !== publisher.value) return false;
    if (!q) return true;
    const hay = c.type === 'ngc' ? [c.ngc.id, c.ngc.displayName, c.ngc.publisher, c.ngc.description] :
      c.type === 'aim' ? [c.aim.id, c.aim.model, c.aim.publisher, c.aim.description, ...c.aim.gpus] :
        [c.item.title, c.item.data.servedModel, c.item.publisher, c.item.description, cardBadge(c)?.label];

    return hay.some(v => (v || '').toLowerCase().includes(q));
  });
});
const shown = computed(() => filtered.value.slice(0, limit.value));
const deployedCount = computed(() => items.value.length);

watch([search, availability, kind, publisher], () => {
  limit.value = PAGE;
});

const engineLabel = (e: string) => ENGINE_LABELS[e] || e || 'Engine';
const gb = (b: number) => (b ? `${ (b / 1e9).toFixed(1) } GB` : '—');
const ngcUrl = (m: NgcModel) => `https://catalog.ngc.nvidia.com/orgs/nim/teams/${ m.publisherTeam }/containers/${ m.name }`;
const isNvidia = (c: Card) => c.type !== 'aim' && /nvidia/i.test(cardPublisher(c));
const isAmd = (c: Card) => c.type === 'aim' || (c.type === 'deployed' && /^amd$/i.test(cardPublisher(c)));
const amdColor = computed(() => vendorBadge('amd', packs.value)?.color || '#ED1C24');
const catalogLabel = (id: string) => packs.value.all.find(p => p.catalog?.id === id)?.catalog?.label || (id === 'aim' ? 'AMD AIM catalog' : 'NVIDIA NGC catalog');
const showcaseText = computed(() => {
  const parts = [
    catalogOn('ngc') ? `the ${ catalogLabel('ngc') } cards show NVIDIA NIM models` : '',
    catalogOn('aim') ? `the ${ catalogLabel('aim') } cards show AMD Inference Microservices` : '',
  ].filter(Boolean);

  if (!parts.length) return '';
  const s = `${ parts.join(' and ') } that can be deployed next.`;

  return s.charAt(0).toUpperCase() + s.slice(1);
});
const sourceLabel = (c: Card) => (c.type === 'deployed' ? 'Deployed' : catalogLabel(c.type));
const lowestPrice = (i: CatalogItem) => {
  const prices = i.offers.filter(o => o.inputPerM || o.outputPerM);

  if (!prices.length) return '';
  const min = prices.reduce((a, b) => (a.inputPerM + a.outputPerM <= b.inputPerM + b.outputPerM ? a : b));

  return `from ${ fmtPrice(min.inputPerM) } in · ${ fmtPrice(min.outputPerM) } out per 1M tokens`;
};
const offeredLabel = (i: CatalogItem) => (i.offers.length ? `Deployed · offered by ${ i.offers.length } ${ i.offers.length === 1 ? 'factory' : 'factories' }` : 'Deployed · not offered yet');

const detailItem = computed(() => (detail.value?.type === 'deployed' ? detail.value.item : null));
const detailNgc = computed(() => detail.value?.ngc || null);
const detailAim = computed(() => detail.value?.aim || null);
const aimEngines = (m: AimModel) => [m.engines.join(', ') || '—', m.tensorParallel.length ? `TP ${ m.tensorParallel.join(', ') }` : ''].filter(Boolean).join(' · ');

function open(c: Card) {
  detailKey.value = c.key;
}

function close() {
  detailKey.value = '';
}

const snippet = computed(() => {
  const o = detailItem.value?.offers.find(x => x.factory.endpoint);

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

// ---------- publish ----------

/** The chosen factory's cluster cannot call the entry's endpoint (a Service of another cluster). */
const pubUnreachable = computed(() => {
  const i = detailItem.value;
  const f = factories.value.find(x => x.namespace === pub.factory);

  return !!(i && f && !endpointReachableFrom(i, f.cluster));
});
const pub = reactive({
  show: false, busy: false, error: '', factory: '', id: '', displayName: '', input: '0.20', output: '0.60',
});
const factoryOptions = computed(() => factories.value.map(f => ({ label: `${ f.displayName } (${ f.namespace }) · ${ clusterName(f.cluster) }`, value: f.namespace })));

function openPublish() {
  const i = detailItem.value;

  if (!i) return;
  const free = factories.value.find(f => !i.offers.some(o => o.factory.namespace === f.namespace));

  Object.assign(pub, {
    show: true, busy: false, error: '', factory: (free || factories.value[0])?.namespace || '',
    id: i.data.name || i.name, displayName: i.data.displayName || i.title, input: '0.20', output: '0.60',
  });
}

async function submitPublish() {
  const i = detailItem.value;
  const f = factories.value.find(x => x.namespace === pub.factory);

  if (!i || !f) return;
  pub.busy = true;
  pub.error = '';
  try {
    await publishOffering(store, f, {
      id:          pub.id.trim(),
      displayName: pub.displayName.trim(),
      engine:      i.data.engine || '',
      apiBase:     i.data.apiBase || '',
      servedModel: i.data.servedModel || '',
      inputPerM:   Number(pub.input),
      outputPerM:  Number(pub.output),
      catalogRef:  i.data.name || i.name,
    });
    pub.show = false;
    notice.value = `Published ${ pub.id } in ${ f.displayName }. Tenants without an offering allowlist can call it now.`;
    await load();
  } catch (e: any) {
    pub.error = e?.message || 'Publish failed';
  } finally {
    pub.busy = false;
  }
}

async function unpublish(o: CatalogOffer) {
  error.value = '';
  try {
    await unpublishOffering(store, o.factory, o.offering);
    notice.value = `Unpublished ${ o.offeringId } from ${ o.factory.displayName }.`;
    await load();
  } catch (e: any) {
    error.value = e?.message || 'Unpublish failed';
  }
}

async function unregister() {
  const i = detailItem.value;

  if (!i) return;
  error.value = '';
  try {
    await unregisterCatalogEntry(store, i);
    close();
    notice.value = `Removed ${ i.title } from the catalog. Factory offerings that use it are unchanged.`;
    await load();
  } catch (e: any) {
    error.value = e?.message || 'Unregister failed';
  }
}

// ---------- register ----------

const emptyForm = () => ({
  name: '', displayName: '', engine: 'nim-pool', modality: 'chat', servedModel: '', apiBase: '', maxModelLen: '', vendor: '', description: '', ngcResource: '',
});
const reg = reactive({
  show: false, busy: false, discovering: false, error: '', cluster: '', namespace: 'ns-models', candidates: [] as EngineCandidate[], pick: '', form: emptyForm(),
});
const clusterOptions = computed(() => [...new Set([...factories.value.map(f => f.cluster), ...items.value.map(i => i.cluster)])]);
const engineOptions = computed(() => {
  const amdOn = packs.value.enabled.some(p => p.vendor === 'amd');
  const nv = ['nim-pool', 'vllm', 'dynamo'];
  const amd = amdOn ? ['aim-pool', 'aim', 'vllm-rocm', 'sglang-rocm', 'ollama-rocm'] : [];

  return [...nv, ...amd, 'vllm-sr', 'other'].map(v => ({ label: v === 'other' ? 'Other' : engineLabel(v), value: v }));
});

function openRegister() {
  Object.assign(reg, {
    show: true, busy: false, error: '', cluster: clusterOptions.value[0] || 'local', namespace: 'ns-models', candidates: [], pick: '', form: emptyForm(),
  });
  discover();
}

async function discover() {
  reg.discovering = true;
  reg.error = '';
  reg.pick = '';
  try {
    reg.candidates = await discoverEngines(store, reg.cluster, reg.namespace.trim(), items.value);
  } catch (e: any) {
    reg.error = e?.message || 'Cannot list services in that namespace';
    reg.candidates = [];
  } finally {
    reg.discovering = false;
  }
}

function pickCandidate(c: EngineCandidate) {
  reg.pick = c.service;
  const model = c.servedModel.split('/').pop() || c.service;
  const engine = /aim/i.test(c.service) ? 'aim' : /rocm/i.test(c.service) ? 'vllm-rocm' : /semantic|vllm-sr|router/i.test(c.service) ? 'vllm-sr' :
    /nim/i.test(c.service) ? 'nim-pool' : /dynamo|frontend/i.test(c.service) ? 'dynamo' : /vllm/i.test(c.service) ? 'vllm' : 'other';
  const amdEngine = ['aim', 'vllm-rocm'].includes(engine);
  const match = amdEngine ? null : matchNgc(ngc.value, { servedModel: c.servedModel });
  const aimMatch = amdEngine ? matchAim(aim.value, { servedModel: c.servedModel }) : null;

  reg.form = {
    ...emptyForm(),
    name:        model.toLowerCase().replace(/[^a-z0-9.-]/g, '-'),
    displayName: match?.displayName || aimMatch?.displayName || model,
    servedModel: c.servedModel,
    apiBase:     c.apiBase,
    maxModelLen: c.maxModelLen ? String(c.maxModelLen) : '',
    vendor:      match?.publisher || aimMatch?.publisher || '',
    description: match?.description || aimMatch?.description || '',
    ngcResource: match?.id || '',
    modality:    /embed/i.test(c.servedModel) ? 'embedding' : 'chat',
    engine,
  };
}

async function submitRegister() {
  reg.busy = true;
  reg.error = '';
  try {
    await registerCatalogEntry(store, {
      ...reg.form, cluster: reg.cluster, namespace: reg.namespace.trim(), maxModelLen: Number(reg.form.maxModelLen) || 0,
    });
    reg.show = false;
    notice.value = `Registered ${ reg.form.displayName || reg.form.name }. Open its card to publish it to a factory.`;
    await load();
  } catch (e: any) {
    reg.error = e?.message || 'Register failed';
  } finally {
    reg.busy = false;
  }
}

const onKey = (e: KeyboardEvent) => {
  if (e.key === 'Escape' && !pub.show && !reg.show) close();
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
          Models for Token Factories. <b>Deployed</b> models run on the shared engines and can be published to factories as priced offerings.
          <template v-if="showcaseText">
            {{ showcaseText }}
          </template>
        </p>
      </div>
      <div class="header-actions">
        <button
          v-if="nvidiaOn"
          class="btn role-secondary"
          type="button"
          @click="openDeployDynamo"
        >
          Deploy on Dynamo
        </button>
        <button
          class="btn role-primary"
          type="button"
          @click="openRegister"
        >
          Register model
        </button>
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
          placeholder="Search models, publishers"
        >
      </div>
      <div
        class="seg"
        role="radiogroup"
        aria-label="Availability"
      >
        <button
          v-for="[val, label] in AVAILABILITY"
          :key="val"
          type="button"
          role="radio"
          :aria-checked="availability === val"
          :class="{ on: availability === val }"
          @click="availability = val"
        >
          {{ label }}
        </button>
      </div>
      <select
        v-model="kind"
        aria-label="Filter by type"
        class="filter"
      >
        <option value="">
          All types
        </option>
        <option
          v-for="k in kinds"
          :key="k"
          :value="k"
        >
          {{ k }}
        </option>
      </select>
      <select
        v-model="publisher"
        aria-label="Filter by publisher"
        class="filter"
      >
        <option value="">
          All publishers
        </option>
        <option
          v-for="p in publishers"
          :key="p"
          :value="p"
        >
          {{ p }}
        </option>
      </select>
    </div>

    <Banner
      v-if="error"
      color="error"
      closable
      @close="error = ''"
    >
      {{ error }}
    </Banner>
    <Banner
      v-if="notice"
      color="success"
      closable
      @close="notice = ''"
    >
      {{ notice }}
    </Banner>
    <Loading v-if="loading && !cards.length" />

    <template v-else>
      <div
        class="results-text"
        aria-live="polite"
      >
        Showing {{ shown.length }} of {{ filtered.length }} models · {{ deployedCount }} deployed<template v-if="catalogOn('ngc')">
          · {{ ngc.length }} NIM models on NGC<template v-if="ngcSnapshot">
            (snapshot {{ ngcSnapshot }})
          </template>
        </template><template v-if="catalogOn('aim')">
          · {{ aim.length }} AMD AIMs<template v-if="aimGenerated">
            (generated {{ aimGenerated }})
          </template>
        </template>
      </div>

      <div
        class="tiles-grid"
        role="list"
        aria-label="Token Factory catalog"
      >
        <div
          v-for="c in shown"
          :key="c.key"
          class="tf-tile"
          :class="{ active: detailKey === c.key, deployed: c.type === 'deployed' }"
          role="button"
          tabindex="0"
          :aria-label="`${ cardTitle(c) }, ${ sourceLabel(c) }`"
          @click="open(c)"
          @keydown.enter="open(c)"
          @keydown.space.prevent="open(c)"
        >
          <div class="tile-header">
            <template v-if="isNvidia(c)">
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
              v-else-if="isAmd(c)"
              class="tile-logo placeholder amd"
              :style="{ color: amdColor }"
              aria-hidden="true"
            >
              AMD
            </div>
            <div
              v-else
              class="tile-logo placeholder"
              aria-hidden="true"
            >
              {{ initial(c) }}
            </div>
            <div class="tile-info">
              <h3 class="tile-title">
                {{ cardTitle(c) }}
              </h3>
              <div class="tile-badges">
                <span
                  v-if="cardBadge(c)"
                  class="vendor-badge"
                  :class="{ off: cardBadge(c)?.off }"
                  :style="{ '--vendor': cardBadge(c)?.color }"
                  :title="cardBadge(c)?.off ? `${ cardBadge(c)?.label } pack is off` : `${ cardBadge(c)?.label } accelerators`"
                >{{ cardBadge(c)?.label }}<template v-if="cardBadge(c)?.off"> · pack off</template></span>
                <span
                  v-if="isRouter(c)"
                  class="router-badge"
                >Router</span>
                <span
                  v-if="c.type === 'aim' && c.aim.preview"
                  class="router-badge"
                >Preview</span>
              </div>
              <div class="tile-meta">
                <span class="tile-meta-item">{{ cardKind(c) }}</span>
                <span
                  v-if="cardPublisher(c)"
                  class="tile-meta-item"
                >{{ cardPublisher(c) }}</span>
                <template v-if="c.type === 'deployed'">
                  <span class="tile-meta-item">{{ engineLabel(c.item.data.engine) }}</span>
                  <span
                    v-if="c.item.data.maxModelLen"
                    class="tile-meta-item"
                  >{{ Math.round(Number(c.item.data.maxModelLen) / 1024) }}K context</span>
                </template>
                <template v-else-if="c.type === 'aim'">
                  <span class="tile-meta-item">{{ AIM_FAMILY_LABEL[c.aim.family] }}</span>
                  <span
                    v-if="c.aim.gpus.length"
                    class="tile-meta-item"
                  >{{ c.aim.gpus.slice(0, 3).join(', ') }}<template v-if="c.aim.gpus.length > 3"> +{{ c.aim.gpus.length - 3 }}</template></span>
                </template>
                <span
                  v-else-if="c.ngc.multiarch"
                  class="tile-meta-item"
                >arm64</span>
              </div>
            </div>
          </div>
          <div class="tile-content">
            <p class="tile-description">
              {{ cardDescription(c) }}
            </p>
            <p
              v-if="c.type === 'deployed' && lowestPrice(c.item)"
              class="tile-price"
            >
              {{ lowestPrice(c.item) }}
            </p>
          </div>
          <div class="tile-footer">
            <span
              v-if="c.type === 'deployed'"
              class="state"
              :class="c.item.offers.length ? 'live' : 'idle'"
            >
              <i
                class="icon"
                :class="c.item.offers.length ? 'icon-checkmark' : 'icon-info'"
                aria-hidden="true"
              />
              {{ offeredLabel(c.item) }}
            </span>
            <span
              v-else-if="c.type === 'aim'"
              class="state ngc"
            ><i
              class="icon icon-download"
              aria-hidden="true"
            /> AMD AIM · showcase</span>
            <span
              v-else
              class="state ngc"
            ><i
              class="icon icon-download"
              aria-hidden="true"
            /> Available on NGC · showcase</span>
            <button
              class="btn role-secondary btn-sm"
              type="button"
              @click.stop="open(c)"
            >
              Details
            </button>
          </div>
        </div>
        <div
          v-for="n in 3"
          :key="`filler-${ n }`"
          class="tf-tile filler"
          aria-hidden="true"
        />
      </div>
      <div
        v-if="filtered.length > shown.length"
        class="more"
      >
        <button
          class="btn role-secondary"
          type="button"
          @click="limit += PAGE"
        >
          Show more ({{ filtered.length - shown.length }} left)
        </button>
      </div>
      <p
        v-if="!filtered.length"
        class="text-muted empty-filter"
      >
        No models match these filters.
      </p>
    </template>

    <!-- Detail drawer -->
    <transition name="tf-drawer">
      <aside
        v-if="detail"
        class="tf-drawer"
        role="dialog"
        :aria-label="cardTitle(detail)"
      >
        <div class="drawer-header">
          <template v-if="isNvidia(detail)">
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
            v-else-if="isAmd(detail)"
            class="tile-logo placeholder amd"
            :style="{ color: amdColor }"
            aria-hidden="true"
          >
            AMD
          </div>
          <div
            v-else
            class="tile-logo placeholder"
            aria-hidden="true"
          >
            {{ initial(detail) }}
          </div>
          <div class="drawer-title">
            <h3>{{ cardTitle(detail) }}</h3>
            <div class="tile-meta">
              <span class="tile-meta-item">{{ cardKind(detail) }}</span>
              <span
                v-if="cardPublisher(detail)"
                class="tile-meta-item"
              >{{ cardPublisher(detail) }}</span>
              <span class="tile-meta-item">{{ sourceLabel(detail) }}</span>
            </div>
            <div class="tile-badges">
              <span
                v-if="cardBadge(detail)"
                class="vendor-badge"
                :class="{ off: cardBadge(detail)?.off }"
                :style="{ '--vendor': cardBadge(detail)?.color }"
              >{{ cardBadge(detail)?.label }}<template v-if="cardBadge(detail)?.off"> · pack off</template></span>
              <span
                v-if="isRouter(detail)"
                class="router-badge"
              >Router</span>
            </div>
          </div>
          <button
            class="drawer-close"
            type="button"
            aria-label="Close"
            @click="close"
          >
            <i class="icon icon-close" />
          </button>
        </div>
        <hr>

        <section>
          <h4>Overview</h4>
          <p>{{ cardDescription(detail) }}</p>
        </section>

        <!-- Deployed model -->
        <template v-if="detailItem">
          <section>
            <h4>Details</h4>
            <dl>
              <dt>Served model</dt><dd><code>{{ detailItem.data.servedModel || detailItem.data.name }}</code></dd>
              <dt>Modality</dt><dd>{{ detailItem.data.modality || '—' }}</dd>
              <dt>Context</dt><dd>{{ detailItem.data.maxModelLen ? `${ Number(detailItem.data.maxModelLen).toLocaleString('en') } tokens` : '—' }}</dd>
              <dt>Engine</dt><dd>{{ engineLabel(detailItem.data.engine) }}</dd>
              <dt>Runs on</dt><dd>{{ clusterName(detailItem.cluster) }} · namespace {{ detailItem.namespace }}</dd>
              <dt>Engine endpoint</dt><dd><code class="small">{{ detailItem.data.apiBase || '—' }}</code></dd>
              <template v-if="detailAim">
                <dt>AMD AIM</dt>
                <dd><code class="small">{{ detailAim.image }}</code></dd>
              </template>
              <template v-if="detailNgc">
                <dt>NGC NIM</dt>
                <dd>
                  <a
                    :href="ngcUrl(detailNgc)"
                    target="_blank"
                    rel="noopener noreferrer"
                  >{{ detailNgc.id }} <i class="icon icon-external-link" /></a>
                </dd>
              </template>
            </dl>
            <p class="text-muted small">
              The engine endpoint is cluster-internal: NetworkPolicy lets only factory gateways reach it.
            </p>
          </section>

          <section>
            <div class="section-head">
              <h4>Offered by factories</h4>
              <button
                class="btn btn-sm role-primary"
                type="button"
                :disabled="!factories.length"
                @click="openPublish"
              >
                Publish to factory
              </button>
            </div>
            <p
              v-if="!detailItem.offers.length"
              class="text-muted"
            >
              No factory offers this model yet. Publish it to make it callable by that factory's tenants, at the price you set.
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
                  </th><th />
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="o in detailItem.offers"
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
                  <td class="num">
                    <button
                      v-if="o.offering.dbModel"
                      class="btn btn-sm role-link danger"
                      type="button"
                      @click="unpublish(o)"
                    >
                      Unpublish
                    </button>
                    <span
                      v-else
                      class="text-muted small"
                      title="Defined in the factory Blueprint values. Unpublish it from the factory’s Offerings tab."
                    >Blueprint</span>
                  </td>
                </tr>
              </tbody>
            </table>
            <p class="text-muted small">
              List prices. Per-tenant rates are set on each tenant (Factory → Tenants → Offerings &amp; rates).
            </p>
            <p
              v-if="detailItem.unknown"
              class="text-muted small"
            >
              {{ detailItem.unknown }} factory(ies) could not be checked (no access to tf-credentials, or gateway down).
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

          <section class="danger-zone">
            <button
              v-if="dgdRefFromEntry(detailItem)"
              class="btn btn-sm role-secondary"
              type="button"
              @click="dynamo = { create: false, clusters: [], ref: dgdRefFromEntry(detailItem) }"
            >
              Engine settings
            </button>
            <button
              v-if="!detailItem.managed && !dgdRefFromEntry(detailItem)"
              class="btn btn-sm role-secondary"
              type="button"
              @click="unregister"
            >
              Remove from catalog
            </button>
            <span
              v-else-if="detailItem.managed"
              class="text-muted small"
            >Registered by a Blueprint ({{ detailItem.namespace }}/{{ detailItem.name }}).</span>
          </section>
        </template>

        <!-- AIM showcase -->
        <template v-else-if="detailAim">
          <section>
            <h4>Details</h4>
            <dl>
              <dt>Image</dt><dd><code class="small">{{ detailAim.image }}</code></dd>
              <dt>Hugging Face id</dt>
              <dd>
                <a
                  :href="hfUrl(detailAim)"
                  target="_blank"
                  rel="noopener noreferrer"
                >{{ detailAim.model }} <i class="icon icon-external-link" /></a>
              </dd>
              <dt>Family</dt><dd>{{ AIM_FAMILY_LABEL[detailAim.family] }}</dd>
              <dt>Type</dt><dd>{{ detailAim.kind }}</dd>
              <dt>{{ detailAim.family === 'epyc' ? 'CPUs' : 'GPUs' }}</dt><dd>{{ detailAim.gpus.join(', ') || '—' }}</dd>
              <dt>Precisions</dt><dd>{{ detailAim.precisions.join(', ') || '—' }}</dd>
              <dt>Engines</dt><dd>{{ aimEngines(detailAim) }}</dd>
              <dt>HF token</dt><dd>{{ detailAim.hfTokenRequired ? 'Required (gated model)' : 'Not required' }}</dd>
              <dt>Tag</dt><dd>{{ detailAim.latestTag }}{{ detailAim.preview ? ' (preview)' : '' }}</dd>
            </dl>
          </section>
          <section>
            <h4>Deploy</h4>
            <Banner color="info">
              <span>{{ aimRunsOn(detailAim) }}. Showcase only: this model is not deployed here. Deploy the AIM through SUSE AI Factory
                (the AMD pack Blueprints), then use <b>Register model</b> to add it to this catalog and publish it to factories.</span>
            </Banner>
            <div class="deploy-row">
              <button
                class="btn role-primary"
                type="button"
                disabled
                title="Showcase only"
              >
                Deploy AIM
              </button>
              <a
                class="btn role-secondary"
                :href="hfUrl(detailAim)"
                target="_blank"
                rel="noopener noreferrer"
              >Hugging Face <i class="icon icon-external-link" /></a>
              <a
                class="btn role-secondary"
                :href="AIM_BUILD_URL"
                target="_blank"
                rel="noopener noreferrer"
              >aim-build <i class="icon icon-external-link" /></a>
            </div>
          </section>
        </template>

        <!-- NGC showcase -->
        <template v-else-if="detailNgc">
          <section>
            <h4>Details</h4>
            <dl>
              <dt>NGC resource</dt><dd><code class="small">{{ detailNgc.id }}</code></dd>
              <dt>Type</dt><dd>{{ detailNgc.kind }}</dd>
              <dt>Publisher</dt><dd>{{ detailNgc.publisher }}</dd>
              <dt>Latest tag</dt><dd>{{ detailNgc.latestTag || '—' }}</dd>
              <dt>Image size</dt><dd>{{ gb(detailNgc.sizeBytes) }}</dd>
              <dt>Architectures</dt><dd>{{ detailNgc.multiarch ? 'amd64 and arm64' : 'amd64' }}</dd>
              <dt>Support</dt><dd>{{ detailNgc.nvaie ? 'NVIDIA AI Enterprise' : 'Not listed under NVIDIA AI Enterprise' }}</dd>
            </dl>
          </section>
          <section>
            <h4>Deploy</h4>
            <Banner color="info">
              <span>Showcase only: this model is not deployed here. Deploy the NIM through SUSE AI Factory (Apps or a Blueprint),
                then use <b>Register model</b> to add it to this catalog and publish it to factories.</span>
            </Banner>
            <div class="deploy-row">
              <button
                class="btn role-primary"
                type="button"
                disabled
                title="Showcase only"
              >
                Deploy NIM
              </button>
              <a
                class="btn role-secondary"
                :href="ngcUrl(detailNgc)"
                target="_blank"
                rel="noopener noreferrer"
              >View on NGC <i class="icon icon-external-link" /></a>
            </div>
          </section>
        </template>
      </aside>
    </transition>

    <!-- Publish -->
    <AppModal
      v-if="pub.show"
      :click-to-close="!pub.busy"
      :width="560"
      @close="pub.show = false"
    >
      <div class="modal-body">
        <h3>Publish {{ detailItem?.title }}</h3>
        <p class="text-muted">
          Adds an offering to the factory gateway right away, without a redeploy. Tenants with an offering allowlist need it added to their list.
        </p>
        <Banner
          v-if="pub.error"
          color="error"
        >
          {{ pub.error }}
        </Banner>
        <div class="form">
          <LabeledSelect
            v-model:value="pub.factory"
            label="Factory"
            :options="factoryOptions"
          />
          <Banner
            v-if="pubUnreachable && detailItem"
            color="warning"
          >
            This model runs on {{ clusterName(detailItem.cluster) }} at a cluster-internal address (<code>{{ detailItem.data.apiBase }}</code>), which the factory on
            {{ clusterName(factories.find(x => x.namespace === pub.factory)?.cluster) }} cannot reach. Requests would fail. Publish it to a factory on
            {{ clusterName(detailItem.cluster) }}, or register the model with an external endpoint (NodePort, LoadBalancer or Ingress).
          </Banner>
          <LabeledInput
            v-model:value="pub.id"
            label="Offering id"
            required
            :sub-label="pub.id && !OFFERING_ID_RE.test(pub.id) ? 'Lowercase letters, digits, . _ -' : 'The model name tenants send'"
          />
          <LabeledInput
            v-model:value="pub.displayName"
            label="Display name"
          />
          <div class="row2">
            <LabeledInput
              v-model:value="pub.input"
              label="Input price (USD / 1M tokens)"
            />
            <LabeledInput
              v-model:value="pub.output"
              label="Output price (USD / 1M tokens)"
            />
          </div>
        </div>
        <div class="modal-buttons">
          <button
            class="btn role-secondary"
            type="button"
            :disabled="pub.busy"
            @click="pub.show = false"
          >
            Cancel
          </button>
          <button
            class="btn role-primary"
            type="button"
            :disabled="pub.busy || !pub.factory || !OFFERING_ID_RE.test(pub.id) || pubUnreachable"
            @click="submitPublish"
          >
            {{ pub.busy ? 'Publishing…' : 'Publish' }}
          </button>
        </div>
      </div>
    </AppModal>

    <!-- Register -->
    <AppModal
      v-if="reg.show"
      :click-to-close="!reg.busy"
      :width="680"
      @close="reg.show = false"
    >
      <div class="modal-body">
        <h3>Register model</h3>
        <p class="text-muted">
          Add a model that already runs on an engine (a NIM, vLLM or a Dynamo frontend) to the Token Factory catalog.
        </p>
        <Banner
          v-if="reg.error"
          color="error"
        >
          {{ reg.error }}
        </Banner>
        <div class="row3">
          <LabeledSelect
            v-model:value="reg.cluster"
            label="Cluster"
            :options="clusterOptions"
          />
          <LabeledInput
            v-model:value="reg.namespace"
            label="Namespace"
          />
          <button
            class="btn role-secondary"
            type="button"
            :disabled="reg.discovering || !reg.namespace.trim()"
            @click="discover"
          >
            Find engines
          </button>
        </div>
        <h4 class="mt-20">
          Engines in {{ reg.namespace }}
        </h4>
        <p
          v-if="reg.discovering"
          class="text-muted"
        >
          Looking for OpenAI-compatible services…
        </p>
        <p
          v-else-if="!reg.candidates.length"
          class="text-muted"
        >
          No service on port 8000 in this namespace.
        </p>
        <div
          v-else
          class="candidates"
          role="radiogroup"
          aria-label="Engines"
        >
          <label
            v-for="c in reg.candidates"
            :key="c.service"
            class="candidate"
            :class="{ disabled: !c.running || c.registered, on: reg.pick === c.service }"
          >
            <input
              type="radio"
              name="tf-engine"
              :value="c.service"
              :checked="reg.pick === c.service"
              :disabled="!c.running || c.registered"
              @change="pickCandidate(c)"
            >
            <span class="c-main"><b>{{ c.servedModel || c.service }}</b><span class="text-muted small">{{ c.service }}</span></span>
            <span
              class="c-state small"
              :class="c.registered ? 'reg' : c.running ? 'run' : 'off'"
            >{{ c.registered ? 'In catalog' : c.running ? 'Running' : 'Not running' }}</span>
          </label>
        </div>
        <div
          v-if="reg.pick"
          class="form mt-20"
        >
          <div class="row2">
            <LabeledInput
              v-model:value="reg.form.name"
              label="Catalog name"
              required
              :sub-label="reg.form.name && !CATALOG_NAME_RE.test(reg.form.name) ? 'Lowercase letters, digits, - and .' : 'Default offering id when published'"
            />
            <LabeledInput
              v-model:value="reg.form.displayName"
              label="Display name"
            />
          </div>
          <div class="row2">
            <LabeledSelect
              v-model:value="reg.form.engine"
              label="Engine"
              :options="engineOptions"
            />
            <LabeledSelect
              v-model:value="reg.form.modality"
              label="Modality"
              :options="['chat', 'embedding', 'vision']"
            />
          </div>
          <div class="row2">
            <LabeledInput
              v-model:value="reg.form.vendor"
              label="Publisher"
            />
            <LabeledInput
              v-model:value="reg.form.maxModelLen"
              label="Context (tokens)"
            />
          </div>
          <LabeledInput
            v-model:value="reg.form.description"
            label="Description"
            type="multiline"
          />
          <p class="text-muted small">
            Endpoint <code>{{ reg.form.apiBase }}</code><template v-if="reg.form.ngcResource">
              · NGC <code>{{ reg.form.ngcResource }}</code>
            </template>
          </p>
          <p
            v-if="reg.namespace.trim() !== 'ns-models'"
            class="text-muted small"
          >
            Factory gateways must be allowed to reach {{ reg.namespace }}: the NIM pool NetworkPolicy only covers ns-models.
          </p>
        </div>
        <div class="modal-buttons">
          <button
            class="btn role-secondary"
            type="button"
            :disabled="reg.busy"
            @click="reg.show = false"
          >
            Cancel
          </button>
          <button
            class="btn role-primary"
            type="button"
            :disabled="reg.busy || !reg.pick || !CATALOG_NAME_RE.test(reg.form.name)"
            @click="submitRegister"
          >
            {{ reg.busy ? 'Registering…' : 'Register' }}
          </button>
        </div>
      </div>
    </AppModal>

    <transition name="tf-drawer">
      <DynamoSettings
        v-if="dynamo"
        :cluster="dynamo.ref?.cluster"
        :namespace="dynamo.ref?.namespace"
        :name="dynamo.ref?.name"
        :clusters="dynamo.clusters"
        @close="dynamo = null"
        @applied="load()"
      />
    </transition>
  </main>
</template>

<style scoped>
.header-actions { display: flex; gap: 10px; }
.page-header { display: flex; justify-content: space-between; align-items: flex-start; gap: 20px; margin-bottom: 16px; }
.sub { margin-top: 4px; max-width: 820px; }
.toolbar { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; margin-bottom: 12px; }
.search-box { flex: 1; min-width: 260px; max-width: 420px; }
.search-box input { width: 100%; height: 40px; }
.filter { width: auto; min-width: 160px; height: 40px; }
.seg { display: inline-flex; border: 1px solid var(--border); border-radius: 6px; overflow: hidden; }
.seg button { background: none; border: 0; padding: 9px 14px; cursor: pointer; color: var(--body-text); }
.seg button + button { border-left: 1px solid var(--border); }
.seg button.on { background: var(--primary); color: var(--primary-text, #fff); }
.results-text { color: var(--muted); font-size: 13px; margin: 6px 0 14px; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
.more { text-align: center; margin: 22px 0; }
.empty-filter { margin-top: 20px; }

/* Same tile anatomy as the SAIF Apps catalog. */
.tiles-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap: 20px; align-items: stretch; }
.tf-tile {
  display: flex; flex-direction: column; gap: 16px; min-height: 220px; padding: 20px;
  border: 1px solid var(--border); border-radius: 14px; background: transparent; cursor: pointer; transition: border-color .2s ease;
}
.tf-tile.deployed { border-color: color-mix(in srgb, var(--success) 55%, var(--border)); }
.tf-tile:hover, .tf-tile.active { border-color: var(--primary); }
.tf-tile:focus { outline: 2px solid var(--primary); outline-offset: 2px; }
.tf-tile.filler { visibility: hidden; min-height: 0; padding: 0; border: 0; }
.tile-header { display: flex; align-items: flex-start; gap: 16px; }
.tile-logo {
  width: 52px; height: 52px; object-fit: contain; border-radius: 12px; flex-shrink: 0; padding: 8px;
  background: var(--accent-btn); border: 1px solid var(--border); box-shadow: 0 2px 4px rgba(15, 23, 42, .08);
}
.tile-logo.placeholder.amd { font-size: 14px; font-weight: 800; letter-spacing: .5px; }
.tile-badges { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
.tile-badges:empty { display: none; }
.vendor-badge, .router-badge { display: inline-flex; align-items: center; font-size: 11px; font-weight: 600; line-height: 16px; padding: 1px 8px; border-radius: 10px; }
.vendor-badge { --vendor: #6c757d; color: var(--vendor); border: 1px solid var(--vendor); background: color-mix(in srgb, var(--vendor) 12%, transparent); }
.vendor-badge.off { opacity: .7; border-style: dashed; }
.router-badge { color: var(--primary); border: 1px solid var(--primary); }
.tile-logo.placeholder { display: flex; align-items: center; justify-content: center; font-weight: 600; font-size: 20px; color: var(--primary); }
.tile-info { flex: 1; min-width: 0; }
.tile-title { margin: 0; font-size: 14px; font-weight: 600; line-height: 1.4; color: var(--body-text); word-break: break-word; }
.tile-meta { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 6px; color: var(--muted); font-size: 12px; }
.tile-meta-item { font-weight: 500; }
.tile-meta-item + .tile-meta-item { position: relative; padding-left: 12px; }
.tile-meta-item + .tile-meta-item::before { content: '•'; position: absolute; left: 2px; }
.tile-content { flex: 1; display: flex; flex-direction: column; gap: 10px; }
.tile-description { margin: 0; line-height: 1.5; color: var(--body-text); display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.tile-price { margin: 0; font-size: 12px; color: var(--muted); }
.tile-footer { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding-top: 12px; border-top: 1px solid var(--border); }
.state { font-size: 13px; display: inline-flex; gap: 6px; align-items: center; }
.state.live { color: var(--success); }
.state.idle, .state.ngc { color: var(--muted); }

/* Detail drawer, as in the Apps catalog. */
.tf-drawer {
  position: fixed; top: 55px; right: 0; width: 600px; max-width: 100vw; height: calc(100vh - 55px); z-index: 50; /* below the modal overlay (53) */ overflow-y: auto;
  background: var(--body-bg); border-left: 1px solid var(--border); padding: 24px; box-shadow: -8px 0 24px rgba(0, 0, 0, .08);
}
.drawer-header { display: flex; gap: 16px; align-items: flex-start; }
.drawer-title { flex: 1; }
.drawer-title h3 { margin: 0; font-size: 18px; }
.drawer-close { background: none; border: 0; color: var(--muted); cursor: pointer; font-size: 18px; }
.tf-drawer hr { border: 0; border-top: 1px solid var(--border); margin: 20px -24px; }
.tf-drawer section { margin-bottom: 22px; }
.tf-drawer h4 { font-size: 14px; font-weight: 600; margin-bottom: 8px; }
.section-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
.section-head h4 { margin: 0; }
dl { display: grid; grid-template-columns: 130px 1fr; gap: 8px 12px; margin: 0 0 8px; font-size: 13px; }
dt { color: var(--muted); }
dd { margin: 0; word-break: break-all; }
.small { font-size: 12px; }
.offers { width: 100%; }
.num { text-align: right; font-variant-numeric: tabular-nums; }
.danger { color: var(--error) !important; }
.snippet { position: relative; }
.snippet pre { margin: 0; padding: 12px 84px 12px 14px; border-radius: 6px; background: #0f1a17; color: #e6efe9; font-size: 12px; white-space: pre-wrap; word-break: break-all; }
.snippet button { position: absolute; top: 8px; right: 8px; }
.deploy-row { display: flex; gap: 10px; margin-top: 12px; }
.danger-zone { border-top: 1px solid var(--border); padding-top: 14px; }
.tf-drawer-enter-active, .tf-drawer-leave-active { transition: transform .3s ease; }
.tf-drawer-enter-from, .tf-drawer-leave-to { transform: translateX(100%); }

.modal-body { padding: 20px 24px; }
.modal-body h3 { margin-bottom: 8px; }
.form { display: flex; flex-direction: column; gap: 26px; margin: 14px 0 6px; }
.row2 { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.row3 { display: grid; grid-template-columns: 1fr 1fr auto; gap: 12px; align-items: center; margin-top: 14px; }
.modal-buttons { display: flex; justify-content: flex-end; gap: 10px; margin-top: 32px; }
.candidates { display: flex; flex-direction: column; gap: 6px; max-height: 220px; overflow-y: auto; }
.candidate { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border: 1px solid var(--border); border-radius: 6px; cursor: pointer; }
.candidate.on { border-color: var(--primary); }
.candidate.disabled { opacity: .6; cursor: default; }
.candidate input { width: auto; }
.c-main { flex: 1; display: flex; flex-direction: column; }
.c-state.run { color: var(--success); }
.c-state.reg, .c-state.off { color: var(--muted); }
</style>
