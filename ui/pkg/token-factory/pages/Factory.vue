<script setup lang="ts">
// One factory, as its Factory Admin sees it: tenants (create, access codes, tier changes, suspend,
// delete, cap tracking), usage (daily tokens, by tenant / model / key), keys, tiers and offerings.
import { computed, getCurrentInstance, onMounted, reactive, ref, watch } from 'vue';
import { Banner } from '@components/Banner';
import { BadgeState } from '@components/BadgeState';
import { LabeledInput } from '@components/Form/LabeledInput';
import LabeledSelect from '@shell/components/form/LabeledSelect';
import AppModal from '@shell/components/AppModal';
import Loading from '@shell/components/Loading';
import { allClusterIds, clusterName, loadClusterNames } from '../services/clusters';
import StackedBars from '../components/StackedBars.vue';
import CapMeter from '../components/CapMeter.vue';
import SecretOnce from '../components/SecretOnce.vue';
import RouterSettings from '../components/RouterSettings.vue';
import DynamoSettings from '../components/DynamoSettings.vue';
import TenantCapacity from '../components/TenantCapacity.vue';
import { dgdRefFromEntry } from '../services/dynamo';
import { isRouterOffering as routerOffering, hasRouter as routerDeployed, installRouter } from '../services/router';
import {
  TENANT_NAME_RE, TIER_NAME_RE, listFactories, loadFactoryData, createTenant, rotateAccessCode, setTenantBlocked,
  deleteTenant, revokeKey, setTenantOfferings, unpublishOffering, removeBlueprintOffering, loadTiers, saveTiers, sortTiers, changeTenantTier,
  listPlatformCatalog, catalogEntryFor, publishOffering, endpointReachableFrom, deleteFactory, deleteSteps, type DeleteStep, loadLiveMinutes, loadRouterUsage, modelsOf, ROUTER_MODEL_GROUP, ROUTER_MAX_PAGES,
  type ModelPoint, type RouterUsage, type Totals, type Factory, type FactoryData, type Tenant, type TenantRow, type ApiKey, type Slice, type Offering, type Rate, type Tier, type CatalogEntry,
} from '../services/token-factory';
import {
  loadPacks, resolvePacks, vendorBadge, type PackState, type VendorBadge
} from '../services/packs';
import {
  fmtAgo, fmtDate, fmtInt, fmtMoney, fmtPrice, fmtTokens, modelColors, phaseColor, phaseIcon, UNRECORDED_MODEL
} from '../utils/format';
import type { BarSeries } from '../components/StackedBars.vue';
import { BLANK_CLUSTER, PAGES, routeName } from '../config';

const vm = getCurrentInstance()!.proxy as any;
const store = vm.$store;

loadClusterNames(store);

type TabId = 'tenants' | 'usage' | 'keys' | 'tiers' | 'models';
const TABS: { id: TabId; label: string }[] = [
  { id: 'tenants', label: 'Tenants' }, { id: 'usage', label: 'Usage' }, { id: 'keys', label: 'API keys' }, { id: 'tiers', label: 'Tiers' },
  { id: 'models', label: 'Offerings' },
];

const factory = ref<Factory | null>(null);
const data = ref<FactoryData | null>(null);
const tiers = ref<Tier[]>([]);
const loading = ref(true);
const refreshing = ref(false);
const error = ref('');
const notice = ref('');
const tab = ref<TabId>('tenants');
const days = ref(30);
const selected = ref<string | null>(null);

function errMsg(e: any, fallback: string): string {
  const status = e?._status || e?.status;

  if (status === 403) return 'You need read access to Secret tf-credentials in this factory namespace.';
  if (status === 502 || status === 503) return 'The factory gateway is not reachable (is LiteLLM running?).';
  const d = e?.detail || e?.data?.detail || e?.error || e?.data?.error;

  return (typeof d === 'string' && d) || d?.error || d?.message || e?.message || fallback;
}

async function load(initial = false) {
  initial ? (loading.value = true) : (refreshing.value = true);
  error.value = '';
  try {
    if (!factory.value) {
      const { namespace, name } = vm.$route.params;
      const all = await listFactories(store);

      factory.value = all.find(f => f.namespace === namespace && f.name === name) || null;
      if (!factory.value) throw new Error(`Factory ${ namespace }/${ name } not found`);
    }
    const [d, t] = await Promise.all([loadFactoryData(store, factory.value, days.value), loadTiers(store, factory.value)]);

    data.value = d;
    tiers.value = t;
  } catch (e: any) {
    error.value = errMsg(e, 'Cannot load factory data');
  } finally {
    loading.value = false;
    refreshing.value = false;
  }
}

// Vendor badges on offerings: the catalog entry behind each offering and the vendor-pack modes.
// Best effort; offerings render without badges when either cannot be read.
const catalogEntries = ref<CatalogEntry[]>([]);
const packState = ref<PackState>(resolvePacks([], null));

async function loadVendorInfo() {
  const f = factory.value;

  if (!f) return;
  const [entries, p] = await Promise.all([allClusterIds(store, [f.cluster]).then(cs => listPlatformCatalog(store, cs)).catch(() => []), loadPacks(store)]);

  catalogEntries.value = entries;
  packState.value = p;
}

const offeringBadge = (o: Offering): VendorBadge | null => {
  const e = catalogEntryFor(o, catalogEntries.value);

  return e ? vendorBadge(e.vendor, packState.value) : null;
};
const isRouterOffering = (o: Offering) => routerOffering(o, catalogEntryFor(o, catalogEntries.value));
/** Offering whose Router settings drawer is open. */
const routerFor = ref<string | null>(null);
const routerOfferingOpen = computed(() => (routerFor.value ? data.value?.offerings.find(o => o.id === routerFor.value) || null : null));
/** The NVIDIA Dynamo model behind an offering (Engine settings), null for other engines. */
const dynamoRef = (o: Offering) => dgdRefFromEntry(catalogEntryFor(o, catalogEntries.value));
const engineFor = ref<{ cluster: string; namespace: string; name: string } | null>(null);

// ---------- delete the factory (cascade) ----------
const del = reactive<{ show: boolean; confirm: string; running: boolean; finished: boolean; error: string; steps: DeleteStep[] }>({
  show: false, confirm: '', running: false, finished: false, error: '', steps: [],
});

function openDelete() {
  const f = factory.value;

  if (!f) return;
  Object.assign(del, {
    show: true, confirm: '', running: false, finished: false, error: '', steps: deleteSteps(f),
  });
}

async function runDelete() {
  const f = factory.value;

  if (!f || del.confirm !== f.name) return;
  del.running = true;
  del.error = '';
  try {
    await deleteFactory(store, f, (s) => {
      del.steps = s;
    });
    del.finished = true;
  } catch (e: any) {
    del.error = errMsg(e, 'The factory could not be deleted completely');
  } finally {
    del.running = false;
  }
}

function closeDelete() {
  if (del.running) return;
  del.show = false;
  if (del.finished) vm.$router.push({ name: routeName(PAGES.OVERVIEW), params: { cluster: BLANK_CLUSTER } });
}

// ---------- semantic router of this factory (TF-SR-030) ----------
/** 'offered': `auto` is an offering; 'installed': router deployed, `auto` not published yet; 'none': no router. */
const routerInstalled = ref<boolean | null>(null);
const routerState = computed<'offered' | 'installed' | 'none' | null>(() => {
  if (data.value?.offerings.some(o => isRouterOffering(o))) return 'offered';
  if (routerInstalled.value === null) return null;

  return routerInstalled.value ? 'installed' : 'none';
});
/** The router's own catalog entry (tf-catalog-auto in the factory namespace), registered once the router is deployed. */
const routerEntry = computed(() => {
  const f = factory.value;

  return f ? catalogEntries.value.find(e => e.data.engine === 'vllm-sr' && e.namespace === f.namespace && e.cluster === f.cluster) || null : null;
});
const routerStarterModels = computed(() => {
  const f = factory.value;

  return f ? catalogEntries.value.filter(e => e.data.engine !== 'vllm-sr' && endpointReachableFrom(e, f.cluster)) : [];
});
const addRouter = reactive({
  show: false, busy: false, error: '', model: '', publish: false, input: '0.50', output: '1.50',
});

async function checkRouter() {
  const f = factory.value;

  if (!f) return;
  routerInstalled.value = await routerDeployed(store, f).catch(() => null);
}

function openAddRouter(publish: boolean) {
  Object.assign(addRouter, {
    show: true, busy: false, error: '', publish, model: routerStarterModels.value[0] ? entryKey(routerStarterModels.value[0]) : '',
  });
}
const entryKey = (e: CatalogEntry) => `${ e.cluster }/${ e.namespace }/${ e.name }`;

async function submitAddRouter() {
  const f = factory.value;

  if (!f) return;
  addRouter.busy = true;
  addRouter.error = '';
  try {
    if (addRouter.publish) {
      const e = routerEntry.value;

      if (!e) throw new Error('The router has not registered its catalog entry yet; wait until it is running');
      await publishOffering(store, f, {
        id:          'auto',
        displayName: e.data.displayName || 'Auto (vLLM-SR semantic router)',
        engine:      'vllm-sr',
        apiBase:     e.data.apiBase,
        servedModel: e.data.servedModel || 'auto',
        inputPerM:   Number(addRouter.input),
        outputPerM:  Number(addRouter.output),
        catalogRef:  e.data.name || e.name,
      });
      await load();
    } else {
      const e = routerStarterModels.value.find(x => entryKey(x) === addRouter.model);

      if (!e) throw new Error('Choose the router\'s default model');
      await installRouter(store, f, e);
      routerInstalled.value = true;
    }
    addRouter.show = false;
  } catch (e: any) {
    addRouter.error = errMsg(e, addRouter.publish ? 'Cannot publish auto' : 'Cannot install the router');
  } finally {
    addRouter.busy = false;
  }
}

watch(days, () => load());
onMounted(async() => {
  await load(true);
  loadVendorInfo();
  checkRouter();
});

// ---------- usage by model: live minutes and the semantic router ----------
// The daily activity API only knows the offering "auto"; the request log (spend logs) carries the
// model the router picked (tf-factory >= 0.2.0), so these views read it on demand in the Usage tab.
const live = ref<ModelPoint[]>([]);
const liveError = ref('');
const liveSplit = ref<'total' | 'model'>('total');
const router = ref<RouterUsage | null>(null);
const routerError = ref('');
const routerLoading = ref(false);
const autoRowOpen = ref(true);
const hasRouter = computed(() => (data.value?.offerings || []).some(o => o.id === ROUTER_MODEL_GROUP));

async function loadUsageExtras() {
  const f = factory.value;

  if (!f || !data.value || tab.value !== 'usage') return;
  liveError.value = '';
  const liveP = loadLiveMinutes(store, f).then((p) => {
    live.value = p;
  }, (e) => {
    liveError.value = errMsg(e, 'Cannot read the request log');
  });

  if (hasRouter.value) {
    routerLoading.value = true;
    routerError.value = '';
    const routerP = loadRouterUsage(store, f, days.value, new Date(), data.value.tenants).then((u) => {
      router.value = u;
    }, (e) => {
      routerError.value = errMsg(e, 'Cannot read the semantic router usage');
    }).finally(() => {
      routerLoading.value = false;
    });

    await Promise.all([liveP, routerP]);
  } else {
    router.value = null;
    await liveP;
  }
}

// Reload when the Usage tab opens and after every data load (refresh, window change, actions).
watch([tab, data], () => loadUsageExtras());

const minuteLabel = (d: string) => new Date(`${ d }:00Z`).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const liveModels = computed(() => modelsOf(live.value));
/** One colour per model across every chart of the page (assigned by name, not by rank). */
const colors = computed(() => modelColors([
  ...(data.value?.offerings || []).map(o => o.id).filter(id => id !== ROUTER_MODEL_GROUP),
  ...(router.value?.models || []), ...liveModels.value,
]));
const colorOf = (m: string) => colors.value[m] || 'var(--tf-other)';
const seriesOf = (models: string[]): BarSeries[] => models.map(m => ({ key: m, label: m, color: colorOf(m) }));
const liveSeries = computed(() => (liveSplit.value === 'model' ? seriesOf(liveModels.value) : null));
const liveTotal = computed(() => live.value.reduce((a, p) => a + p.totalTokens, 0));
const pct = (v: number) => `${ Math.round(v * 100) }%`;
const routerRecorded = computed(() => (router.value?.byModel || []).filter(m => m.recorded));
/** "qwen3-4b 62% · nemotron-3.5-lightning 38%" (share of the recorded routed requests). */
const routedShares = computed(() => {
  const rec = routerRecorded.value;
  const n = rec.reduce((a, m) => a + m.requests, 0);

  return rec.map(m => ({ ...m, share: n ? m.requests / n : 0 }));
});
const maxOf = (xs: number[]) => Math.max(1, ...xs);
const tenantCell = (byModel: Record<string, Totals>, m: string) => byModel[m] || null;


const tenantById = computed(() => new Map((data.value?.tenants || []).map(t => [t.id, t])));
const selectedTenant = computed(() => (selected.value ? tenantById.value.get(selected.value) || null : null));
const keysOf = (teamId: string) => (data.value?.keys || []).filter(k => k.teamId === teamId);
const maxSlice = (s: Slice[]) => Math.max(1, ...s.map(x => x.totalTokens));
const priceOk = (v: string) => v.trim() === '' || (Number.isFinite(Number(v)) && Number(v) >= 0);
const tierOf = (name: string) => tiers.value.find(t => t.name === name);
const capLabel = (cap: number) => (cap > 0 ? `${ fmtTokens(cap) } tokens/month` : 'no cap');
const tenantsOnTier = (name: string) => (data.value?.tenants || []).filter(t => t.defaultTier === name).length;
/** A tenant whose cap differs from its tier's has a custom cap. */
const customCap = (t: TenantRow) => { const tier = tierOf(t.defaultTier);

  return !!tier && tier.monthlyTokenCap !== t.monthlyTokenCap; };

// ---------- create tenant ----------
const create = reactive({
  show: false, busy: false, error: '', code: '', portalName: '', tenant: null as Tenant | null,
  form: {
    name: '', displayName: '', contact: '', defaultTier: 'standard', cap: '0', budget: '', dedicated: false
  },
});
// Capacity drawer (shared / dedicated model instance with KAI queue and weight)
const capacityFor = ref<Pick<Tenant, 'id' | 'name' | 'displayName' | 'defaultTier'> | null>(null);
const dedicatedOf = (t: Pick<Tenant, 'id'>) => (data.value?.offerings || []).find(o => o.dedicatedTo === t.id)?.id || '';
const tierOptions = computed(() => tiers.value.map(t => ({ label: `${ t.name } · ${ capLabel(t.monthlyTokenCap) } · ${ t.rpm } req/min`, value: t.name })));
const nameValid = computed(() => TENANT_NAME_RE.test(create.form.name));

function tierDefaults(name: string) {
  const t = tierOf(name);

  return { cap: String(t?.monthlyTokenCap ?? 0), budget: t?.monthlyBudget ? String(t.monthlyBudget) : '' };
}

watch(() => create.form.defaultTier, (name) => {
  if (create.show) Object.assign(create.form, tierDefaults(name));
});

function openCreate() {
  const first = tierOf('standard')?.name || tiers.value[0]?.name || 'standard';

  Object.assign(create, {
    show: true, busy: false, error: '', code: '', portalName: '', tenant: null
  });
  Object.assign(create.form, {
    name: '', displayName: '', contact: '', defaultTier: first, dedicated: false, ...tierDefaults(first)
  });
}

// ---------- change a tenant's tier ----------
const move = reactive<{ tenant: TenantRow | null; busy: boolean; error: string; form: { tier: string; cap: string; budget: string; applyKeys: boolean } }>({
  tenant: null, busy: false, error: '', form: { tier: '', cap: '', budget: '', applyKeys: true },
});

function openMove(t: TenantRow) {
  const next = tiers.value.find(x => x.monthlyTokenCap === 0 || x.monthlyTokenCap > t.monthlyTokenCap) || tierOf(t.defaultTier) || tiers.value[0];

  Object.assign(move, { tenant: t, busy: false, error: '' });
  Object.assign(move.form, { tier: next?.name || '', ...tierDefaults(next?.name || ''), applyKeys: true });
}

function pickTier(name: string) {
  Object.assign(move.form, { tier: name, ...tierDefaults(name) });
}

const moveValid = computed(() => !!tierOf(move.form.tier) && /^\d+$/.test(move.form.cap.trim()) && priceOk(move.form.budget));

async function submitMove() {
  const f = factory.value, t = move.tenant, tier = tierOf(move.form.tier);

  if (!f || !t || !tier || !moveValid.value) return;
  move.busy = true;
  move.error = '';
  try {
    const n = await changeTenantTier(store, f, t.id, {
      tier, monthlyTokenCap: Number(move.form.cap), monthlyBudget: Number(move.form.budget) || null, applyToKeys: move.form.applyKeys,
    });

    notice.value = `${ t.displayName } is now on tier ${ tier.name } (${ capLabel(Number(move.form.cap)) })${ move.form.applyKeys ? `; ${ n } key(s) updated` : '' }.`;
    move.tenant = null;
    await load();
  } catch (e: any) {
    move.error = errMsg(e, 'Cannot change the tier');
  } finally {
    move.busy = false;
  }
}

// ---------- tiers (create / edit / delete) ----------
// fromMove: opened from the Change tier dialog; the new tier comes back selected there.
const tierEdit = reactive<{ show: boolean; isNew: boolean; fromMove: boolean; busy: boolean; error: string; form: { name: string; rpm: string; tpm: string; cap: string; budget: string } }>({
  show: false, isNew: true, fromMove: false, busy: false, error: '', form: { name: '', rpm: '', tpm: '', cap: '', budget: '' },
});

function openTier(t?: Tier, fromMove = false) {
  Object.assign(tierEdit, { show: true, isNew: !t, fromMove, busy: false, error: '' });
  Object.assign(tierEdit.form, t ? { name: t.name, rpm: String(t.rpm), tpm: String(t.tpm), cap: String(t.monthlyTokenCap), budget: t.monthlyBudget ? String(t.monthlyBudget) : '' } : { name: '', rpm: '120', tpm: '200000', cap: '500000000', budget: '' });
}

const intOk = (v: string, min = 1) => /^\d+$/.test(v.trim()) && Number(v) >= min;
const tierFormValid = computed(() => TIER_NAME_RE.test(tierEdit.form.name) && intOk(tierEdit.form.rpm) && intOk(tierEdit.form.tpm) &&
  intOk(tierEdit.form.cap, 0) && priceOk(tierEdit.form.budget) && (!tierEdit.isNew || !tierOf(tierEdit.form.name)));

async function submitTier() {
  const f = factory.value;

  if (!f || !tierFormValid.value) return;
  const prev = tierOf(tierEdit.form.name);
  const t: Tier = {
    name: tierEdit.form.name, rpm: Number(tierEdit.form.rpm), tpm: Number(tierEdit.form.tpm), monthlyTokenCap: Number(tierEdit.form.cap),
    monthlyBudget: Number(tierEdit.form.budget) || null, priorityClass: prev?.priorityClass || (Number(tierEdit.form.rpm) >= 60 ? 'tf-interactive' : 'tf-standard'),
  };

  tierEdit.busy = true;
  tierEdit.error = '';
  try {
    await saveTiers(store, f, sortTiers([...tiers.value.filter(x => x.name !== t.name), t]));
    notice.value = `Tier ${ t.name } ${ tierEdit.isNew ? 'created' : 'saved' }. Existing tenants keep their limits until you change their tier.`;
    tierEdit.show = false;
    tiers.value = await loadTiers(store, f);
    if (tierEdit.fromMove && move.tenant) pickTier(t.name);
  } catch (e: any) {
    tierEdit.error = errMsg(e, 'Cannot save the tier');
  } finally {
    tierEdit.busy = false;
  }
}

async function submitCreate() {
  if (!factory.value || !nameValid.value) return;
  create.busy = true;
  create.error = '';
  try {
    const res = await createTenant(store, factory.value, {
      name:            create.form.name,
      displayName:     create.form.displayName.trim(),
      contact:         create.form.contact.trim(),
      defaultTier:     create.form.defaultTier,
      monthlyTokenCap: Number(create.form.cap) || 0,
      monthlyBudget:   Number(create.form.budget) || null,
    });

    create.code = res.accessCode;
    create.portalName = res.tenant.name;
    create.tenant = res.tenant;
    await load();
  } catch (e: any) {
    create.error = errMsg(e, 'Cannot create tenant');
  } finally {
    create.busy = false;
  }
}

// ---------- offerings & rates (per tenant) ----------
// Allowlist = LiteLLM team `models` (enforced by the gateway). Rates = showback prices kept in
// the tenant metadata; LiteLLM keeps metering at list price.
type RateDraft = { allowed: boolean; input: string; output: string };
const rates = reactive<{ tenantId: string; all: boolean; rows: Record<string, RateDraft>; busy: boolean; error: string; saved: boolean }>({
  tenantId: '', all: true, rows: {}, busy: false, error: '', saved: false,
});

function initRates(t: TenantRow | null) {
  if (!t || !data.value) return;
  const rows: Record<string, RateDraft> = {};

  for (const o of data.value.offerings) {
    const r = t.rates[o.id];

    rows[o.id] = { allowed: !t.allowedModels.length || t.allowedModels.includes(o.id), input: r ? String(r.inputPerM) : '', output: r ? String(r.outputPerM) : '' };
  }
  Object.assign(rates, { tenantId: t.id, all: !t.allowedModels.length, rows, busy: false, error: '', saved: false });
}

watch([selectedTenant, () => data.value?.offerings], ([t]) => {
  if (t && !rates.busy) initRates(t as TenantRow);
}, { immediate: true });

const ratesValid = computed(() => Object.values(rates.rows).every(r => priceOk(r.input) && priceOk(r.output)) &&
  (rates.all || Object.values(rates.rows).some(r => r.allowed)));

function effective(o: Offering, t: TenantRow): Rate {
  return t.rates[o.id] || { inputPerM: o.inputPerM, outputPerM: o.outputPerM };
}

async function saveRates() {
  const f = factory.value;

  if (!f || !rates.tenantId || !ratesValid.value) return;
  const card: Record<string, Rate> = {};

  for (const [id, r] of Object.entries(rates.rows)) {
    if (r.input.trim() === '' && r.output.trim() === '') continue;
    const o = data.value?.offerings.find(x => x.id === id);

    card[id] = {
      inputPerM:  r.input.trim() === '' ? o?.inputPerM || 0 : Number(r.input),
      outputPerM: r.output.trim() === '' ? o?.outputPerM || 0 : Number(r.output),
    };
  }
  const allowed = rates.all ? null : Object.entries(rates.rows).filter(([, r]) => r.allowed).map(([id]) => id);

  rates.busy = true;
  rates.error = '';
  try {
    await setTenantOfferings(store, f, rates.tenantId, allowed, card);
    await load();
    rates.busy = false;
    initRates(selectedTenant.value);
    rates.saved = true;
  } catch (e: any) {
    rates.error = errMsg(e, 'Cannot save offerings and rates');
  } finally {
    rates.busy = false;
  }
}

// ---------- confirm-type actions ----------
type Action = { kind: 'rotate' | 'suspend' | 'resume' | 'delete' | 'revoke' | 'unpublish' | 'removeBlueprint' | 'deleteTier'; tenant?: TenantRow; key?: ApiKey; offering?: Offering; tier?: Tier };
const confirm = reactive<{ action: Action | null; busy: boolean; error: string; code: string }>({ action: null, busy: false, error: '', code: '' });

const confirmText = computed(() => {
  const a = confirm.action;

  if (!a) return { title: '', body: '', button: '', danger: false };
  const t = a.tenant?.displayName;

  switch (a.kind) {
  case 'rotate': return { title: 'Issue a new access code', body: `The current access code of ${ t } stops working immediately. Existing portal sessions end when they expire (12 h).`, button: 'Issue new code', danger: false };
  case 'suspend': return { title: 'Suspend tenant', body: `All API keys of ${ t } are rejected until the tenant is resumed. Usage history is kept.`, button: 'Suspend', danger: true };
  case 'resume': return { title: 'Resume tenant', body: `The API keys of ${ t } work again.`, button: 'Resume', danger: false };
  case 'delete': return { title: 'Delete tenant', body: `Deletes ${ t } and all of its API keys. Applications using them get 401 at once. Spend logs are kept for chargeback.`, button: 'Delete tenant', danger: true };
  case 'deleteTier': return { title: 'Delete tier', body: `Removes tier “${ a.tier?.name }”. No tenant uses it; keys created with it keep their limits.`, button: 'Delete tier', danger: true };
  case 'unpublish': return { title: 'Unpublish offering', body: `Removes “${ a.offering?.id }” from this factory now. Tenants calling it get an error; their keys keep working for other offerings. The catalog entry is kept.`, button: 'Unpublish', danger: true };
  case 'removeBlueprint': return { title: 'Unpublish offering', body: `Removes “${ a.offering?.id }” from this factory's gateway only. The model keeps running and its Blueprint stays installed. The semantic router (auto) calls engines directly, so it keeps routing to this model. “${ a.offering?.id }” comes from the factory Blueprint values, so this overrides the factory's model list and the gateway restarts (about 30 s). To offer it again, publish it from the catalog.`, button: 'Unpublish', danger: true };
  case 'revoke': return { title: 'Revoke API key', body: `Revokes “${ a.key?.alias || a.key?.keyName }” of ${ tenantById.value.get(a.key?.teamId || '')?.displayName || 'this tenant' }. Requests with it fail within the gateway cache TTL (30 s).`, button: 'Revoke key', danger: true };
  }

  return { title: '', body: '', button: '', danger: false };
});

function ask(action: Action) {
  Object.assign(confirm, { action, busy: false, error: '', code: '' });
}

async function runConfirm() {
  const a = confirm.action;
  const f = factory.value;

  if (!a || !f) return;
  confirm.busy = true;
  confirm.error = '';
  try {
    if (a.kind === 'rotate' && a.tenant) {
      confirm.code = await rotateAccessCode(store, f, a.tenant.id);
      confirm.busy = false;

      return;
    }
    if ((a.kind === 'suspend' || a.kind === 'resume') && a.tenant) await setTenantBlocked(store, f, a.tenant.id, a.kind === 'suspend');
    if (a.kind === 'delete' && a.tenant) {
      await deleteTenant(store, f, a.tenant.id);
      if (selected.value === a.tenant.id) selected.value = null;
    }
    if (a.kind === 'revoke' && a.key) await revokeKey(store, f, a.key.token);
    if (a.kind === 'unpublish' && a.offering) await unpublishOffering(store, f, a.offering);
    if (a.kind === 'removeBlueprint' && a.offering) await removeBlueprintOffering(store, f, a.offering);
    if (a.kind === 'deleteTier' && a.tier) await saveTiers(store, f, tiers.value.filter(x => x.name !== a.tier?.name));
    notice.value = `${ confirmText.value.button }: done.`;
    confirm.action = null;
    await load();
  } catch (e: any) {
    confirm.error = errMsg(e, 'Action failed');
  } finally {
    confirm.busy = false;
  }
}

function back() {
  vm.$router.push({ name: routeName(PAGES.OVERVIEW), params: { cluster: BLANK_CLUSTER } });
}
</script>

<template>
  <div class="tf-page">
    <div class="crumbs">
      <a
        href="#"
        @click.prevent="back"
      >Factories</a> /
    </div>
    <Loading v-if="loading" />

    <template v-else>
      <header class="page-header">
        <div>
          <h1>
            {{ factory?.displayName || $route.params.name }}
            <BadgeState
              v-if="factory"
              class="ml-10 phase"
              :color="phaseColor(factory.phase)"
              :icon="phaseIcon(factory.phase)"
              :label="factory.phase"
            />
          </h1>
          <div
            v-if="factory"
            class="meta text-muted"
          >
            <span>Namespace <b>{{ factory.namespace }}</b></span>
            <span>Cluster <b>{{ clusterName(factory.cluster) }}</b></span>
            <span>Blueprint <b>tf-factory {{ factory.version }}</b></span>
            <span v-if="factory.endpoint">Endpoint <code>{{ factory.endpoint }}</code></span>
          </div>
        </div>
        <div class="actions">
          <select
            v-model.number="days"
            class="window"
            aria-label="Usage window"
          >
            <option :value="7">
              Last 7 days
            </option>
            <option :value="30">
              Last 30 days
            </option>
            <option :value="90">
              Last 90 days
            </option>
          </select>
          <button
            class="btn role-secondary"
            type="button"
            :disabled="refreshing"
            @click="load()"
          >
            {{ refreshing ? 'Refreshing…' : 'Refresh' }}
          </button>
          <button
            class="btn role-secondary danger"
            type="button"
            :disabled="!factory"
            @click="openDelete"
          >
            Delete factory
          </button>
          <button
            class="btn role-primary"
            type="button"
            :disabled="!data"
            @click="openCreate"
          >
            Create tenant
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
        closable
        @close="notice = ''"
      >
        {{ notice }}
      </Banner>

      <template v-if="data">
        <div class="kpis">
          <div class="kpi">
            <div class="label">
              Tenants
            </div><div class="value">
              {{ data.tenants.length }}
            </div><div class="foot">
              {{ data.tenants.filter(t => t.blocked).length }} suspended
            </div>
          </div>
          <div class="kpi">
            <div class="label">
              API keys
            </div><div class="value">
              {{ data.keys.length }}
            </div><div class="foot">
              tenant keys
            </div>
          </div>
          <div class="kpi">
            <div class="label">
              Tokens · {{ days }} days
            </div><div class="value">
              {{ fmtTokens(data.usage.totals.totalTokens) }}
            </div><div class="foot">
              {{ fmtTokens(data.usage.totals.promptTokens) }} in · {{ fmtTokens(data.usage.totals.completionTokens) }} out
            </div>
          </div>
          <div class="kpi">
            <div class="label">
              Requests
            </div><div class="value">
              {{ fmtInt(data.usage.totals.requests) }}
            </div><div class="foot">
              {{ fmtInt(data.usage.totals.failedRequests) }} failed
            </div>
          </div>
          <div class="kpi">
            <div class="label">
              Showback
            </div><div class="value">
              {{ fmtMoney(data.usage.totals.spend) }}
            </div><div class="foot">
              at tenant rates
            </div>
          </div>
        </div>

        <nav
          class="tabs"
          role="tablist"
        >
          <button
            v-for="t in TABS"
            :key="t.id"
            role="tab"
            type="button"
            :aria-selected="tab === t.id"
            :class="{ active: tab === t.id }"
            @click="tab = t.id"
          >
            {{ t.label }}
          </button>
        </nav>

        <!-- Tenants -->
        <section v-if="tab === 'tenants'">
          <div
            v-if="!data.tenants.length"
            class="box empty"
          >
            <h3>No tenants yet</h3>
            <p class="text-muted">
              A tenant is a team of consumers with its own keys, limits, monthly token cap and portal login.
            </p>
            <button
              class="btn role-primary"
              type="button"
              @click="openCreate"
            >
              Create tenant
            </button>
          </div>
          <table
            v-else
            class="sortable-table tf-table"
          >
            <thead>
              <tr>
                <th>Tenant</th><th>Default tier</th><th class="num">
                  Keys
                </th><th class="num">
                  Tokens · {{ days }}d
                </th><th class="num">
                  Showback
                </th>
                <th>Month to date vs cap</th><th>Status</th><th class="num" />
              </tr>
            </thead>
            <tbody>
              <template
                v-for="t in data.tenants"
                :key="t.id"
              >
                <tr :class="{ selected: selected === t.id }">
                  <td>
                    <a
                      href="#"
                      class="name"
                      @click.prevent="selected = selected === t.id ? null : t.id"
                    >{{ t.displayName }}</a>
                    <div class="text-muted small">
                      {{ t.name }}<template v-if="t.contact">
                        · {{ t.contact }}
                      </template>
                    </div>
                  </td>
                  <td>
                    <span
                      class="tier"
                      :class="t.defaultTier"
                    >{{ t.defaultTier }}</span>
                    <span
                      v-if="dedicatedOf(t)"
                      class="tier dedicated"
                      :title="`Dedicated capacity: ${ dedicatedOf(t) }`"
                    >dedicated</span>
                    <div
                      v-if="customCap(t) || Object.keys(t.rates).length || t.allowedModels.length"
                      class="text-muted small"
                    >
                      {{ [customCap(t) ? 'custom cap' : '', Object.keys(t.rates).length ? 'custom rates' : '', t.allowedModels.length ? `${ t.allowedModels.length } offering(s)` : ''].filter(Boolean).join(' · ') }}
                    </div>
                  </td>
                  <td class="num">
                    {{ t.keyCount }}
                  </td>
                  <td class="num">
                    {{ fmtTokens(t.window.totalTokens) }}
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
                  <td class="num row-actions">
                    <button
                      class="btn btn-sm role-link"
                      type="button"
                      @click="openMove(t)"
                    >
                      Change tier
                    </button>
                    <button
                      class="btn btn-sm role-link"
                      type="button"
                      @click="capacityFor = t"
                    >
                      Capacity
                    </button>
                    <button
                      class="btn btn-sm role-link"
                      type="button"
                      @click="ask({ kind: 'rotate', tenant: t })"
                    >
                      New access code
                    </button>
                    <button
                      class="btn btn-sm role-link"
                      type="button"
                      @click="ask({ kind: t.blocked ? 'resume' : 'suspend', tenant: t })"
                    >
                      {{ t.blocked ? 'Resume' : 'Suspend' }}
                    </button>
                    <button
                      class="btn btn-sm role-link danger"
                      type="button"
                      @click="ask({ kind: 'delete', tenant: t })"
                    >
                      Delete
                    </button>
                  </td>
                </tr>
                <tr
                  v-if="selected === t.id && selectedTenant"
                  class="detail-row"
                >
                  <td colspan="8">
                    <div class="tenant-detail">
                      <div class="td-facts">
                        <div><span class="text-muted">Created</span> {{ fmtDate(t.createdAt) }}</div>
                        <div><span class="text-muted">Monthly budget</span> {{ t.monthlyBudget ? fmtMoney(t.monthlyBudget) : 'none' }}</div>
                        <div><span class="text-muted">Lifetime spend</span> {{ fmtMoney(t.spend) }} <span class="text-muted small">at list price</span></div>
                        <div><span class="text-muted">Portal login</span> {{ t.hasAccessCode ? `tenant “${ t.name }” + access code` : 'no access code' }}</div>
                      </div>
                      <CapMeter
                        :used="t.monthToDate"
                        :cap="t.monthlyTokenCap"
                        :projected="t.projected"
                      />
                      <div class="rates-head mt-20">
                        <h4>Offerings &amp; rates</h4>
                        <label class="all-toggle">
                          <input
                            v-model="rates.all"
                            type="checkbox"
                          > All offerings, including ones published later
                        </label>
                      </div>
                      <Banner
                        v-if="rates.error"
                        color="error"
                      >
                        {{ rates.error }}
                      </Banner>
                      <table class="sortable-table inner rates">
                        <thead>
                          <tr>
                            <th>Allowed</th><th>Offering</th><th class="num">
                              List in / out · 1M
                            </th><th class="num">
                              Tenant input · 1M
                            </th><th class="num">
                              Tenant output · 1M
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          <tr
                            v-for="o in data.offerings"
                            :key="o.id"
                          >
                            <td>
                              <input
                                v-if="rates.rows[o.id]"
                                v-model="rates.rows[o.id].allowed"
                                type="checkbox"
                                :disabled="rates.all"
                                :aria-label="`Allow ${ o.id }`"
                              >
                            </td>
                            <td>
                              <code>{{ o.id }}</code>
                              <span
                                v-if="offeringBadge(o)"
                                class="vendor-badge"
                                :class="{ off: offeringBadge(o)?.off }"
                                :style="{ '--vendor': offeringBadge(o)?.color }"
                                :title="offeringBadge(o)?.off ? `The ${ offeringBadge(o)?.label } vendor pack is off` : `${ offeringBadge(o)?.label } accelerators`"
                              >{{ offeringBadge(o)?.label }}<template v-if="offeringBadge(o)?.off"> · pack off</template></span>
                            </td>
                            <td class="num text-muted">
                              {{ fmtPrice(o.inputPerM) }} / {{ fmtPrice(o.outputPerM) }}
                            </td>
                            <td class="num">
                              <input
                                v-if="rates.rows[o.id]"
                                v-model="rates.rows[o.id].input"
                                class="price"
                                :class="{ invalid: !priceOk(rates.rows[o.id].input) }"
                                inputmode="decimal"
                                :placeholder="String(o.inputPerM)"
                                :aria-label="`${ o.id } input price for this tenant`"
                              >
                            </td>
                            <td class="num">
                              <input
                                v-if="rates.rows[o.id]"
                                v-model="rates.rows[o.id].output"
                                class="price"
                                :class="{ invalid: !priceOk(rates.rows[o.id].output) }"
                                inputmode="decimal"
                                :placeholder="String(o.outputPerM)"
                                :aria-label="`${ o.id } output price for this tenant`"
                              >
                            </td>
                          </tr>
                        </tbody>
                      </table>
                      <div class="rates-foot">
                        <span class="text-muted small">
                          Empty = list price. The gateway enforces the allowlist; rates price this tenant's showback ({{ data.offerings.filter(o => t.rates[o.id]).map(o => `${ o.id } ${ fmtPrice(effective(o, t).inputPerM) }/${ fmtPrice(effective(o, t).outputPerM) }`).join(', ') || 'list prices' }}).
                        </span>
                        <span
                          v-if="rates.saved"
                          class="status-text good small"
                        ><span aria-hidden="true">✓</span> Saved</span>
                        <button
                          class="btn btn-sm role-primary"
                          type="button"
                          :disabled="rates.busy || !ratesValid"
                          @click="saveRates"
                        >
                          {{ rates.busy ? 'Saving…' : 'Save offerings & rates' }}
                        </button>
                      </div>
                      <h4 class="mt-20">
                        API keys
                      </h4>
                      <p
                        v-if="!keysOf(t.id).length"
                        class="text-muted"
                      >
                        This tenant has no keys yet. Tenant admins create them in their portal.
                      </p>
                      <table
                        v-else
                        class="sortable-table inner"
                      >
                        <thead>
                          <tr>
                            <th>Name</th><th>Key</th><th>Tier</th><th>Limits</th><th class="num">
                              Showback · {{ days }}d
                            </th><th>Last used</th><th />
                          </tr>
                        </thead>
                        <tbody>
                          <tr
                            v-for="k in keysOf(t.id)"
                            :key="k.token"
                          >
                            <td>{{ k.alias || '—' }}</td><td><code>{{ k.keyName }}</code></td>
                            <td>
                              <span
                                v-if="k.tier"
                                class="tier"
                                :class="k.tier"
                              >{{ k.tier }}</span><span
                                v-else
                                class="text-muted"
                              >custom</span>
                            </td>
                            <td class="text-muted small">
                              {{ k.rpm ?? '∞' }} req/min · {{ k.tpm != null ? fmtInt(k.tpm) : '∞' }} tok/min
                            </td>
                            <td
                              class="num"
                              :title="`Lifetime at list price: ${ fmtMoney(k.spend) }`"
                            >
                              {{ fmtMoney(k.windowSpend) }}
                            </td><td>{{ fmtAgo(k.lastActive) }}</td>
                            <td class="num">
                              <button
                                class="btn btn-sm role-link danger"
                                type="button"
                                @click="ask({ kind: 'revoke', key: k })"
                              >
                                Revoke
                              </button>
                            </td>
                          </tr>
                        </tbody>
                      </table>
                    </div>
                  </td>
                </tr>
              </template>
            </tbody>
          </table>
          <p
            v-if="data.otherTeams"
            class="text-muted small mt-10"
          >
            {{ data.otherTeams }} other LiteLLM team(s) in this factory are not Token Factory tenants and are not shown.
          </p>
        </section>

        <!-- Usage -->
        <section
          v-if="tab === 'usage'"
          class="usage"
        >
          <div class="box">
            <h3>Daily tokens</h3>
            <StackedBars :days="data.usage.daily" />
          </div>
          <div class="box">
            <div class="box-head">
              <h3>Tokens per minute, last hour</h3>
              <div
                class="seg"
                role="radiogroup"
                aria-label="Split"
              >
                <button
                  type="button"
                  role="radio"
                  :aria-checked="liveSplit === 'total'"
                  :class="{ on: liveSplit === 'total' }"
                  @click="liveSplit = 'total'"
                >
                  Total
                </button>
                <button
                  type="button"
                  role="radio"
                  :aria-checked="liveSplit === 'model'"
                  :class="{ on: liveSplit === 'model' }"
                  title="Stack tokens by model; semantic-router (auto) traffic shows as the model it was routed to"
                  @click="liveSplit = 'model'"
                >
                  By model
                </button>
              </div>
            </div>
            <Banner
              v-if="liveError"
              color="warning"
            >
              {{ liveError }}
            </Banner>
            <template v-else>
              <StackedBars
                :days="live"
                :label="minuteLabel"
                :series="liveSeries"
                :title="liveSeries ? 'Tokens per minute by model' : 'Input and output tokens per minute'"
              />
              <p
                v-if="!liveTotal"
                class="text-muted small"
              >
                No requests in the last hour.
              </p>
            </template>
          </div>
          <div class="grid2">
            <div class="box">
              <h3>By tenant</h3>
              <p
                v-if="!data.usage.byTenant.length"
                class="text-muted"
              >
                No traffic in this window.
              </p>
              <table
                v-else
                class="share"
              >
                <tr
                  v-for="s in data.usage.byTenant"
                  :key="s.id"
                >
                  <td class="lbl">
                    {{ s.label }}
                  </td>
                  <td class="bar">
                    <i :style="{ width: (100 * s.totalTokens / maxSlice(data.usage.byTenant)) + '%' }" />
                  </td>
                  <td class="num">
                    {{ fmtTokens(s.totalTokens) }}
                  </td><td class="num text-muted">
                    {{ fmtMoney(s.spend) }}
                  </td>
                </tr>
              </table>
            </div>
            <div class="box">
              <h3>By offering</h3>
              <p
                v-if="!data.usage.byModel.length"
                class="text-muted"
              >
                No traffic in this window.
              </p>
              <table
                v-else
                class="share"
              >
                <template
                  v-for="s in data.usage.byModel"
                  :key="s.id"
                >
                  <tr>
                    <td class="lbl">
                      <template v-if="s.id === ROUTER_MODEL_GROUP && routedShares.length">
                        <button
                          type="button"
                          class="expander"
                          :aria-expanded="autoRowOpen"
                          :title="autoRowOpen ? 'Hide routed models' : 'Show routed models'"
                          @click="autoRowOpen = !autoRowOpen"
                        >
                          <i
                            class="icon"
                            :class="autoRowOpen ? 'icon-chevron-down' : 'icon-chevron-right'"
                            aria-hidden="true"
                          />
                          {{ s.label }}
                        </button>
                        <span class="router-badge">Router</span>
                      </template>
                      <template v-else>
                        {{ s.label }}
                      </template>
                    </td>
                    <td class="bar">
                      <i :style="{ width: (100 * s.totalTokens / maxSlice(data.usage.byModel)) + '%' }" />
                    </td>
                    <td class="num">
                      {{ fmtTokens(s.totalTokens) }}
                    </td><td class="num text-muted">
                      {{ fmtInt(s.requests) }} req
                    </td>
                  </tr>
                  <template v-if="s.id === ROUTER_MODEL_GROUP && autoRowOpen">
                    <tr
                      v-for="m in routedShares"
                      :key="`auto-${ m.model }`"
                      class="sub"
                    >
                      <td class="lbl">
                        <span aria-hidden="true">→ </span><i
                          class="dot"
                          :style="{ background: colorOf(m.model) }"
                        /> {{ m.model }}
                      </td>
                      <td class="bar">
                        <i :style="{ width: (100 * m.totalTokens / maxSlice(data.usage.byModel)) + '%', background: colorOf(m.model) }" />
                      </td>
                      <td class="num">
                        {{ fmtTokens(m.totalTokens) }}
                      </td><td class="num text-muted">
                        {{ pct(m.share) }} of routed req
                      </td>
                    </tr>
                    <tr
                      v-if="router && router.unrecorded"
                      class="sub"
                    >
                      <td
                        class="lbl text-muted"
                        colspan="4"
                      >
                        <span aria-hidden="true">→ </span>{{ fmtInt(router.unrecorded) }} request(s) without a recorded route
                      </td>
                    </tr>
                  </template>
                </template>
              </table>
            </div>
          </div>
          <div
            v-if="hasRouter"
            class="box router-usage"
          >
            <div class="box-head">
              <h3>Semantic router <span class="router-badge">auto</span></h3>
              <span
                v-if="routerLoading"
                class="text-muted small"
              >Reading the request log…</span>
            </div>
            <p class="text-muted small intro">
              Which model the vLLM Semantic Router picked for the requests to the offering <code>auto</code>, last {{ days }} days.
            </p>
            <Banner
              v-if="routerError"
              color="warning"
            >
              {{ routerError }}
            </Banner>
            <template v-else-if="router">
              <Banner
                v-if="router.truncated"
                color="warning"
              >
                More than {{ fmtInt(ROUTER_MAX_PAGES * 100) }} router requests in this window: the figures below cover only the first {{ fmtInt(ROUTER_MAX_PAGES * 100) }} that the gateway returned.
              </Banner>
              <p
                v-if="router.unrecorded"
                class="note small"
              >
                {{ fmtInt(router.unrecorded) }} earlier request(s) were made before routing was recorded (tf-factory &lt; 0.2.0); they show as “{{ UNRECORDED_MODEL }}”.
              </p>
              <p
                v-if="!router.totals.requests"
                class="text-muted"
              >
                No requests to <code>auto</code> in this window.
              </p>
              <template v-else>
                <div class="route-cards">
                  <div
                    v-for="m in router.byModel"
                    :key="m.model"
                    class="route-card"
                    :class="{ muted: !m.recorded }"
                  >
                    <div class="rc-name">
                      <i
                        class="dot"
                        :style="{ background: colorOf(m.model) }"
                      /> {{ m.model }}
                    </div>
                    <div class="rc-value">
                      {{ pct(m.requestShare) }} <small>of requests</small>
                    </div>
                    <div class="rc-foot">
                      {{ fmtInt(m.requests) }} req · {{ fmtTokens(m.totalTokens) }} tokens ({{ pct(m.tokenShare) }}) · {{ fmtMoney(m.spend) }}
                    </div>
                  </div>
                </div>

                <div class="grid2 mt-10">
                  <div>
                    <h4>Requests by routed model</h4>
                    <table class="share">
                      <tr
                        v-for="m in router.byModel"
                        :key="m.model"
                      >
                        <td class="lbl">
                          <i
                            class="dot"
                            :style="{ background: colorOf(m.model) }"
                          /> {{ m.model }}
                        </td>
                        <td class="bar">
                          <i :style="{ width: (100 * m.requests / maxOf(router.byModel.map(x => x.requests))) + '%', background: colorOf(m.model) }" />
                        </td>
                        <td class="num">
                          {{ fmtInt(m.requests) }}
                        </td><td class="num text-muted">
                          {{ pct(m.requestShare) }}
                        </td>
                      </tr>
                    </table>
                    <h4 class="mt-10">
                      Tokens by routed model
                    </h4>
                    <table class="share">
                      <tr
                        v-for="m in router.byModel"
                        :key="m.model"
                      >
                        <td class="lbl">
                          <i
                            class="dot"
                            :style="{ background: colorOf(m.model) }"
                          /> {{ m.model }}
                        </td>
                        <td class="bar">
                          <i :style="{ width: (100 * m.totalTokens / maxOf(router.byModel.map(x => x.totalTokens))) + '%', background: colorOf(m.model) }" />
                        </td>
                        <td class="num">
                          {{ fmtTokens(m.totalTokens) }}
                        </td><td class="num text-muted">
                          {{ pct(m.tokenShare) }}
                        </td>
                      </tr>
                    </table>
                  </div>
                  <div>
                    <h4>By rule</h4>
                    <p
                      v-if="!router.byDecision.length"
                      class="text-muted small"
                    >
                      No recorded routing decisions yet.
                    </p>
                    <table
                      v-else
                      class="sortable-table inner"
                    >
                      <thead>
                        <tr>
                          <th>Rule</th><th>Model</th><th class="num">
                            Requests
                          </th><th class="num">
                            Tokens
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr
                          v-for="d in router.byDecision"
                          :key="`${ d.decision }/${ d.model }`"
                        >
                          <td><code>{{ d.decision }}</code></td>
                          <td>
                            <i
                              class="dot"
                              :style="{ background: colorOf(d.model) }"
                            /> {{ d.model }}
                          </td>
                          <td class="num">
                            {{ fmtInt(d.requests) }}
                          </td>
                          <td class="num">
                            {{ fmtTokens(d.totalTokens) }}
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>

                <h4 class="mt-20">
                  Daily tokens by routed model
                </h4>
                <StackedBars
                  :days="router.daily"
                  :series="seriesOf(router.models)"
                  title="Daily tokens by routed model"
                />

                <h4 class="mt-20">
                  By tenant
                </h4>
                <table class="sortable-table inner">
                  <thead>
                    <tr>
                      <th>Tenant</th>
                      <th
                        v-for="m in router.models"
                        :key="m"
                        class="num"
                      >
                        <i
                          class="dot"
                          :style="{ background: colorOf(m) }"
                        /> {{ m }}
                      </th>
                      <th class="num">
                        Total
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr
                      v-for="t in router.byTenant"
                      :key="t.id"
                    >
                      <td>
                        {{ t.label }}
                        <div class="tenant-split">
                          <i
                            v-for="m in router.models.filter(x => t.byModel[x])"
                            :key="m"
                            :style="{ flexGrow: t.byModel[m].requests, background: colorOf(m) }"
                            :title="`${ m }: ${ pct(t.byModel[m].requests / Math.max(1, t.totals.requests)) } of requests`"
                          />
                        </div>
                      </td>
                      <td
                        v-for="m in router.models"
                        :key="m"
                        class="num"
                      >
                        <template v-if="tenantCell(t.byModel, m)">
                          {{ fmtInt(tenantCell(t.byModel, m)?.requests || 0) }} req
                          <div class="text-muted small">
                            {{ fmtTokens(tenantCell(t.byModel, m)?.totalTokens || 0) }} tok · {{ pct((tenantCell(t.byModel, m)?.requests || 0) / Math.max(1, t.totals.requests)) }}
                          </div>
                        </template>
                        <span
                          v-else
                          class="text-muted"
                        >—</span>
                      </td>
                      <td class="num">
                        {{ fmtInt(t.totals.requests) }} req
                        <div class="text-muted small">
                          {{ fmtTokens(t.totals.totalTokens) }} tok
                        </div>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </template>
            </template>
          </div>
          <div class="box">
            <h3>Top API keys</h3>
            <table class="share">
              <tr
                v-for="s in data.usage.byKey.slice(0, 10)"
                :key="s.id"
              >
                <td class="lbl">
                  {{ s.label }}
                </td>
                <td class="bar">
                  <i :style="{ width: (100 * s.totalTokens / maxSlice(data.usage.byKey)) + '%' }" />
                </td>
                <td class="num">
                  {{ fmtTokens(s.totalTokens) }}
                </td><td class="num text-muted">
                  {{ fmtInt(s.requests) }} req · {{ fmtMoney(s.spend) }}
                </td>
              </tr>
            </table>
          </div>
        </section>

        <!-- Keys -->
        <section v-if="tab === 'keys'">
          <p
            v-if="!data.keys.length"
            class="text-muted"
          >
            No tenant keys yet.
          </p>
          <table
            v-else
            class="sortable-table tf-table"
          >
            <thead>
              <tr>
                <th>Name</th><th>Tenant</th><th>Key</th><th>Tier</th><th>Limits</th><th class="num">
                  Showback · {{ days }}d
                </th><th>Created</th><th>Last used</th><th />
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="k in data.keys"
                :key="k.token"
              >
                <td class="name">
                  {{ k.alias || '—' }}
                </td>
                <td>{{ tenantById.get(k.teamId)?.displayName || k.teamId }}</td>
                <td><code>{{ k.keyName }}</code></td>
                <td>
                  <span
                    v-if="k.tier"
                    class="tier"
                    :class="k.tier"
                  >{{ k.tier }}</span><span
                    v-else
                    class="text-muted"
                  >custom</span>
                </td>
                <td class="text-muted small">
                  {{ k.rpm ?? '∞' }} req/min · {{ k.tpm != null ? fmtInt(k.tpm) : '∞' }} tok/min
                </td>
                <td
                  class="num"
                  :title="`Lifetime at list price: ${ fmtMoney(k.spend) }`"
                >
                  {{ fmtMoney(k.windowSpend) }}
                </td><td>{{ fmtDate(k.createdAt) }}</td><td>{{ fmtAgo(k.lastActive) }}</td>
                <td class="num">
                  <button
                    class="btn btn-sm role-link danger"
                    type="button"
                    @click="ask({ kind: 'revoke', key: k })"
                  >
                    Revoke
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </section>

        <!-- Offerings -->
        <section v-if="tab === 'models'">
          <div
            v-if="routerState === 'none' || routerState === 'installed'"
            class="router-callout"
          >
            <template v-if="routerState === 'none'">
              <span><b>No semantic router.</b> Add vLLM-SR to offer <code>auto</code>, which picks a model per request (it can route to models on other clusters).</span>
              <button
                class="btn btn-sm role-secondary"
                type="button"
                @click="openAddRouter(false)"
              >
                Add semantic router
              </button>
            </template>
            <template v-else>
              <span><b>Router installed.</b> <template v-if="routerEntry">Publish <code>auto</code> to make it callable by tenants.</template><template v-else>Starting; it registers <code>auto</code> in the catalog when it is running (first start downloads its classifier models).</template></span>
              <button
                class="btn btn-sm role-primary"
                type="button"
                :disabled="!routerEntry"
                @click="openAddRouter(true)"
              >
                Publish auto
              </button>
            </template>
          </div>
          <table class="sortable-table tf-table">
            <thead>
              <tr>
                <th>Offering</th><th>Model id</th><th>Engine</th><th class="num">
                  Input / 1M
                </th><th class="num">
                  Output / 1M
                </th><th>Source</th><th />
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="o in data.offerings"
                :key="o.id"
              >
                <td class="name">
                  {{ o.displayName }}
                  <span
                    v-if="offeringBadge(o)"
                    class="vendor-badge"
                    :class="{ off: offeringBadge(o)?.off }"
                    :style="{ '--vendor': offeringBadge(o)?.color }"
                    :title="offeringBadge(o)?.off ? `The ${ offeringBadge(o)?.label } vendor pack is off` : `${ offeringBadge(o)?.label } accelerators`"
                  >{{ offeringBadge(o)?.label }}<template v-if="offeringBadge(o)?.off"> · pack off</template></span>
                  <span
                    v-if="isRouterOffering(o)"
                    class="router-badge"
                  >Router</span>
                </td><td><code>{{ o.id }}</code></td><td>{{ o.engine || '—' }}</td>
                <td class="num">
                  {{ fmtPrice(o.inputPerM) }}
                </td><td class="num">
                  {{ fmtPrice(o.outputPerM) }}
                </td>
                <td class="text-muted small">
                  {{ o.dbModel ? 'Published from the catalog' : 'Blueprint values' }}
                </td>
                <td class="num row-actions">
                  <button
                    v-if="isRouterOffering(o)"
                    class="btn btn-sm role-secondary"
                    type="button"
                    @click="routerFor = o.id"
                  >
                    Router settings
                  </button>
                  <button
                    v-if="dynamoRef(o)"
                    class="btn btn-sm role-secondary"
                    type="button"
                    @click="engineFor = dynamoRef(o)"
                  >
                    Engine settings
                  </button>
                  <button
                    v-if="o.dbModel"
                    class="btn btn-sm role-link danger"
                    type="button"
                    @click="ask({ kind: 'unpublish', offering: o })"
                  >
                    Unpublish
                  </button>
                  <button
                    v-else
                    class="btn btn-sm role-link danger"
                    type="button"
                    title="Unpublish from this factory. The model keeps running; the semantic router is not affected."
                    @click="ask({ kind: 'removeBlueprint', offering: o })"
                  >
                    Unpublish
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </section>

        <!-- Tiers -->
        <section v-if="tab === 'tiers'">
          <div class="tiers-head">
            <p class="text-muted">
              A tier is a tenant's plan: rate limits for each of its API keys, and the tenant's monthly token cap and budget.
              Create tiers at any time; move a tenant to another tier from its row in Tenants.
            </p>
            <button
              class="btn role-primary"
              type="button"
              @click="openTier()"
            >
              Create tier
            </button>
          </div>
          <table class="sortable-table tf-table">
            <thead>
              <tr>
                <th>Tier</th><th class="num">
                  Requests / min · per key
                </th><th class="num">
                  Tokens / min · per key
                </th><th class="num">
                  Monthly token cap
                </th><th class="num">
                  Monthly budget
                </th><th class="num">
                  Tenants
                </th><th />
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="t in tiers"
                :key="t.name"
              >
                <td>
                  <span
                    class="tier"
                    :class="t.name"
                  >{{ t.name }}</span>
                </td>
                <td class="num">
                  {{ fmtInt(t.rpm) }}
                </td>
                <td class="num">
                  {{ fmtInt(t.tpm) }}
                </td>
                <td class="num">
                  {{ t.monthlyTokenCap ? fmtTokens(t.monthlyTokenCap) : 'no cap' }}
                </td>
                <td class="num">
                  {{ t.monthlyBudget ? fmtMoney(t.monthlyBudget) : '—' }}
                </td>
                <td class="num">
                  {{ tenantsOnTier(t.name) }}
                </td>
                <td class="num row-actions">
                  <button
                    class="btn btn-sm role-link"
                    type="button"
                    @click="openTier(t)"
                  >
                    Edit
                  </button>
                  <button
                    class="btn btn-sm role-link danger"
                    type="button"
                    :disabled="tenantsOnTier(t.name) > 0 || tiers.length < 2"
                    :title="tenantsOnTier(t.name) ? 'Move its tenants to another tier first' : ''"
                    @click="ask({ kind: 'deleteTier', tier: t })"
                  >
                    Delete
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
          <p class="text-muted small mt-10">
            Rate limits are enforced per key by the gateway; the monthly budget is the gateway's team budget. Token caps raise
            “near cap” and “over cap” in Tenants. Stored in ConfigMap <code>tf-tiers</code> of this factory.
          </p>
        </section>
      </template>
    </template>

    <!-- Create tenant -->
    <AppModal
      v-if="create.show"
      :click-to-close="!create.busy"
      :width="560"
      @close="create.show = false"
    >
      <div class="modal-body">
        <template v-if="!create.code">
          <h3>Create tenant</h3>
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
              placeholder="retail-bot"
              required
              :sub-label="create.form.name && !nameValid ? 'Lowercase letters, digits and -, up to 40 characters' : 'Used to sign in to the tenant portal'"
            />
            <LabeledInput
              v-model:value="create.form.displayName"
              label="Display name"
              placeholder="Retail Bot · ACME Stores"
            />
            <LabeledInput
              v-model:value="create.form.contact"
              label="Contact"
              placeholder="owner@example.com"
            />
            <LabeledSelect
              v-model:value="create.form.defaultTier"
              label="Default tier"
              :options="tierOptions"
            />
            <div class="row2">
              <LabeledInput
                v-model:value="create.form.cap"
                label="Monthly token cap"
                type="integer"
                sub-label="0 = no cap"
              />
              <LabeledInput
                v-model:value="create.form.budget"
                label="Monthly budget (USD)"
                placeholder="optional"
                sub-label="Enforced by the gateway"
              />
            </div>
            <label class="dedicated-check">
              <input
                v-model="create.form.dedicated"
                type="checkbox"
              >
              Dedicated capacity: its own model instance, KAI queue and weight (set up next)
            </label>
          </div>
          <div class="modal-buttons">
            <button
              class="btn role-secondary"
              type="button"
              :disabled="create.busy"
              @click="create.show = false"
            >
              Cancel
            </button>
            <button
              class="btn role-primary"
              type="button"
              :disabled="create.busy || !nameValid"
              @click="submitCreate"
            >
              {{ create.busy ? 'Creating…' : 'Create' }}
            </button>
          </div>
        </template>
        <template v-else>
          <h3>Tenant created</h3>
          <p>Give the tenant admin of <b>{{ create.portalName }}</b> this access code for the tenant portal.</p>
          <SecretOnce
            :value="create.code"
            label="Access code"
          />
          <div class="modal-buttons">
            <button
              v-if="create.form.dedicated && create.tenant"
              class="btn role-secondary"
              type="button"
              @click="capacityFor = create.tenant; create.show = false"
            >
              Set up dedicated capacity
            </button>
            <button
              class="btn role-primary"
              type="button"
              @click="create.show = false"
            >
              Done
            </button>
          </div>
        </template>
      </div>
    </AppModal>

    <!-- Change tier -->
    <AppModal
      v-if="move.tenant && !tierEdit.show"
      :click-to-close="!move.busy"
      :width="760"
      @close="move.tenant = null"
    >
      <div class="modal-body">
        <h3>Change tier · {{ move.tenant.displayName }}</h3>
        <p class="text-muted">
          Now on <b>{{ move.tenant.defaultTier }}</b>: {{ fmtTokens(move.tenant.monthToDate) }} used this month of
          {{ move.tenant.monthlyTokenCap ? fmtTokens(move.tenant.monthlyTokenCap) : 'no cap' }}, projected {{ fmtTokens(move.tenant.projected) }}.
        </p>
        <Banner
          v-if="move.error"
          color="error"
        >
          {{ move.error }}
        </Banner>
        <div
          class="tier-pick"
          role="radiogroup"
          aria-label="Tier"
        >
          <button
            v-for="t in tiers"
            :key="t.name"
            type="button"
            role="radio"
            class="tier-card"
            :class="{ on: move.form.tier === t.name }"
            :aria-checked="move.form.tier === t.name"
            @click="pickTier(t.name)"
          >
            <span class="tc-name">{{ t.name }}<span
              v-if="t.name === move.tenant.defaultTier"
              class="tc-now"
            >current</span></span>
            <span class="tc-cap">{{ t.monthlyTokenCap ? fmtTokens(t.monthlyTokenCap) : 'No cap' }}<small> / month</small></span>
            <span class="tc-lim">{{ fmtInt(t.rpm) }} req/min · {{ fmtTokens(t.tpm) }} tok/min per key</span>
          </button>
          <button
            type="button"
            class="tier-card new"
            @click="openTier(undefined, true)"
          >
            <span class="tc-name">+ New tier</span>
            <span class="tc-lim">Define a plan with its own cap, budget and rate limits. It is added to this factory's tiers.</span>
          </button>
        </div>
        <div class="row2 mt-10">
          <LabeledInput
            v-model:value="move.form.cap"
            label="Monthly token cap"
            type="integer"
            sub-label="From the tier; edit for a custom cap"
          />
          <LabeledInput
            v-model:value="move.form.budget"
            label="Monthly budget (USD)"
            placeholder="none"
            sub-label="Enforced by the gateway"
          />
        </div>
        <label class="all-toggle apply-keys"><input
          v-model="move.form.applyKeys"
          type="checkbox"
        > Apply the tier's rate limits to the tenant's {{ move.tenant.keyCount }} existing key(s)</label>
        <div class="modal-buttons">
          <button
            class="btn role-secondary"
            type="button"
            :disabled="move.busy"
            @click="move.tenant = null"
          >
            Cancel
          </button>
          <button
            class="btn role-primary"
            type="button"
            :disabled="move.busy || !moveValid"
            @click="submitMove"
          >
            {{ move.busy ? 'Applying…' : 'Apply' }}
          </button>
        </div>
      </div>
    </AppModal>

    <!-- Router settings (offering auto) -->
    <transition name="tf-drawer">
      <RouterSettings
        v-if="routerOfferingOpen && factory"
        :factory="factory"
        :offering="routerOfferingOpen"
        :entries="catalogEntries"
        :packs="packState"
        @close="routerFor = null"
        @priced="load()"
      />
    </transition>

    <!-- Delete factory (cascade) -->
    <AppModal
      v-if="del.show && factory"
      :width="640"
      @close="closeDelete"
    >
      <div class="modal-body">
        <h3>Delete {{ factory.displayName }}</h3>
        <template v-if="!del.running && !del.finished && !del.error">
          <Banner color="error">
            This permanently deletes the factory and everything in it: its gateway, database (tenants, access codes, API
            keys, published offerings, usage and spend history), router and configuration. Tenants' keys stop working at once.
            It cannot be undone.
          </Banner>
          <p class="text-muted">
            Shared engines and models (<code>ns-models</code>) and other factories are not touched.
          </p>
        </template>
        <ol class="del-steps">
          <li
            v-for="s in del.steps"
            :key="s.id"
            :class="s.state"
          >
            <i :class="{ pending: 'icon icon-dot-open', running: 'icon icon-spinner icon-spin', done: 'icon icon-checkmark', skipped: 'icon icon-minus', error: 'icon icon-error' }[s.state]" />
            <span>{{ s.label }}<span
              v-if="s.detail"
              class="text-muted small"
            > · {{ s.detail }}</span></span>
          </li>
        </ol>
        <Banner
          v-if="del.error"
          color="error"
        >
          {{ del.error }} Run Delete again to continue from where it stopped.
        </Banner>
        <Banner
          v-if="del.finished"
          color="success"
        >
          {{ factory.displayName }} is deleted. The tenant portal drops it within a minute.
        </Banner>
        <LabeledInput
          v-if="!del.running && !del.finished"
          v-model:value="del.confirm"
          :label="`Type ${ factory.name } to confirm`"
        />
        <div class="modal-buttons">
          <button
            class="btn role-secondary"
            type="button"
            :disabled="del.running"
            @click="closeDelete"
          >
            {{ del.finished ? 'Back to factories' : 'Cancel' }}
          </button>
          <button
            v-if="!del.finished"
            class="btn bg-error"
            type="button"
            :disabled="del.running || del.confirm !== factory.name"
            @click="runDelete"
          >
            {{ del.running ? 'Deleting…' : del.error ? 'Delete again' : 'Delete factory' }}
          </button>
        </div>
      </div>
    </AppModal>

    <!-- Add semantic router / publish auto -->
    <AppModal
      v-if="addRouter.show"
      :width="560"
      @close="addRouter.show = false"
    >
      <div class="modal-body">
        <h3>{{ addRouter.publish ? 'Publish auto' : 'Add semantic router' }}</h3>
        <Banner
          v-if="addRouter.error"
          color="error"
        >
          {{ addRouter.error }}
        </Banner>
        <template v-if="addRouter.publish">
          <p class="text-muted">
            One blended price for every request to <code>auto</code>, whatever model the router picks.
          </p>
          <div class="price-row">
            <LabeledInput
              v-model:value="addRouter.input"
              label="Input / 1M tokens"
            />
            <LabeledInput
              v-model:value="addRouter.output"
              label="Output / 1M tokens"
            />
          </div>
        </template>
        <template v-else>
          <p class="text-muted">
            Deploys the <code>tf-router</code> Blueprint (vLLM-SR, CPU only: 1 CPU, 2 GiB) into {{ factory?.namespace }} with a starter configuration.
            Add models and rules in Router settings once <code>auto</code> is published.
          </p>
          <label class="field-label">Default model</label>
          <select
            v-model="addRouter.model"
            class="router-model"
          >
            <option
              v-for="e in routerStarterModels"
              :key="entryKey(e)"
              :value="entryKey(e)"
            >
              {{ e.data.displayName || e.data.name }} · on {{ clusterName(e.cluster) }}
            </option>
          </select>
          <p
            v-if="!routerStarterModels.length"
            class="text-muted small"
          >
            No deployed model is reachable from this factory's cluster.
          </p>
        </template>
        <div class="modal-buttons">
          <button
            class="btn role-secondary"
            type="button"
            @click="addRouter.show = false"
          >
            Cancel
          </button>
          <button
            class="btn role-primary"
            type="button"
            :disabled="addRouter.busy || (!addRouter.publish && !addRouter.model)"
            @click="submitAddRouter"
          >
            {{ addRouter.busy ? 'Working…' : addRouter.publish ? 'Publish' : 'Add router' }}
          </button>
        </div>
      </div>
    </AppModal>

    <!-- Tenant capacity (shared / dedicated) -->
    <transition name="tf-drawer">
      <TenantCapacity
        v-if="capacityFor && factory"
        :factory="factory"
        :tenant="capacityFor"
        @close="capacityFor = null"
        @changed="load()"
      />
    </transition>

    <!-- Engine settings (NVIDIA Dynamo offerings) -->
    <transition name="tf-drawer">
      <DynamoSettings
        v-if="engineFor"
        :cluster="engineFor.cluster"
        :namespace="engineFor.namespace"
        :name="engineFor.name"
        @close="engineFor = null"
        @applied="loadVendorInfo()"
      />
    </transition>

    <!-- Create / edit tier -->
    <AppModal
      v-if="tierEdit.show"
      :click-to-close="!tierEdit.busy"
      :width="560"
      @close="tierEdit.show = false"
    >
      <div class="modal-body">
        <h3>{{ tierEdit.isNew ? 'Create tier' : `Edit tier ${ tierEdit.form.name }` }}</h3>
        <Banner
          v-if="tierEdit.error"
          color="error"
        >
          {{ tierEdit.error }}
        </Banner>
        <div class="form">
          <LabeledInput
            v-model:value="tierEdit.form.name"
            label="Name"
            placeholder="enterprise"
            :disabled="!tierEdit.isNew"
            required
            :sub-label="tierEdit.isNew && tierEdit.form.name && !TIER_NAME_RE.test(tierEdit.form.name) ? 'Lowercase letters, digits and -, up to 24 characters' : tierEdit.isNew && tierOf(tierEdit.form.name) ? 'A tier with this name exists' : ''"
          />
          <div class="row2">
            <LabeledInput
              v-model:value="tierEdit.form.rpm"
              label="Requests / min per key"
              type="integer"
            />
            <LabeledInput
              v-model:value="tierEdit.form.tpm"
              label="Tokens / min per key"
              type="integer"
            />
          </div>
          <div class="row2">
            <LabeledInput
              v-model:value="tierEdit.form.cap"
              label="Monthly token cap"
              type="integer"
              sub-label="Per tenant. 0 = no cap"
            />
            <LabeledInput
              v-model:value="tierEdit.form.budget"
              label="Monthly budget (USD)"
              placeholder="none"
            />
          </div>
        </div>
        <div class="modal-buttons">
          <button
            class="btn role-secondary"
            type="button"
            :disabled="tierEdit.busy"
            @click="tierEdit.show = false"
          >
            Cancel
          </button>
          <button
            class="btn role-primary"
            type="button"
            :disabled="tierEdit.busy || !tierFormValid"
            @click="submitTier"
          >
            {{ tierEdit.busy ? 'Saving…' : tierEdit.isNew ? 'Create tier' : 'Save' }}
          </button>
        </div>
      </div>
    </AppModal>

    <!-- Confirm -->
    <AppModal
      v-if="confirm.action"
      :click-to-close="!confirm.busy"
      :width="500"
      @close="confirm.action = null"
    >
      <div class="modal-body">
        <template v-if="!confirm.code">
          <h3>{{ confirmText.title }}</h3>
          <p>{{ confirmText.body }}</p>
          <Banner
            v-if="confirm.error"
            color="error"
          >
            {{ confirm.error }}
          </Banner>
          <div class="modal-buttons">
            <button
              class="btn role-secondary"
              type="button"
              :disabled="confirm.busy"
              @click="confirm.action = null"
            >
              Cancel
            </button>
            <button
              class="btn"
              :class="confirmText.danger ? 'bg-error' : 'role-primary'"
              type="button"
              :disabled="confirm.busy"
              @click="runConfirm"
            >
              {{ confirm.busy ? 'Working…' : confirmText.button }}
            </button>
          </div>
        </template>
        <template v-else>
          <h3>New access code</h3>
          <p>For tenant <b>{{ confirm.action.tenant?.name }}</b>.</p>
          <SecretOnce
            :value="confirm.code"
            label="Access code"
          />
          <div class="modal-buttons">
            <button
              class="btn role-primary"
              type="button"
              @click="confirm.action = null"
            >
              Done
            </button>
          </div>
        </template>
      </div>
    </AppModal>
  </div>
</template>

<style scoped>
.vendor-badge, .router-badge { display: inline-flex; align-items: center; margin-left: 6px; font-size: 11px; font-weight: 600; line-height: 16px; padding: 0 7px; border-radius: 10px; vertical-align: middle; }
.vendor-badge { --vendor: #6c757d; color: var(--vendor); border: 1px solid var(--vendor); background: color-mix(in srgb, var(--vendor) 12%, transparent); }
.vendor-badge.off { color: var(--warning); border: 1px dashed var(--warning); background: none; }
.router-badge { color: var(--primary); border: 1px solid var(--primary); }
.rates-head { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; }
.rates-head h4 { margin: 0; }
.all-toggle { display: inline-flex; gap: 6px; align-items: center; font-size: 13px; cursor: pointer; }
.all-toggle input, .rates input[type=checkbox] { width: auto; }
.rates input.price { width: 96px; height: 30px; padding: 4px 8px; text-align: right; }
.rates input.price.invalid { border-color: var(--error); }
.rates-foot { display: flex; align-items: center; gap: 12px; justify-content: flex-end; margin-top: 8px; }
.rates-foot .text-muted { flex: 1; }

.tiers-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 20px; margin-bottom: 12px; }
.tiers-head p { max-width: 820px; margin: 0; }
.tier-pick { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 10px; margin-top: 12px; }
.apply-keys { display: flex; margin-top: 26px; }
.tier-card { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; padding: 12px 14px; text-align: left; cursor: pointer;
  min-width: 0; white-space: normal; line-height: 1.3;
  border: 1px solid var(--border); border-radius: 6px; background: var(--body-bg); color: var(--body-text); }
.tier-card.new { border-style: dashed; justify-content: center; color: var(--link); }
.tier-card.new .tc-name { text-transform: none; }
.tier-card.on { border: 2px solid var(--primary); padding: 11px 13px; background: var(--box-bg); }
.tc-name { font-weight: 600; text-transform: capitalize; display: flex; gap: 8px; align-items: center; }
.tc-now { font-size: 11px; font-weight: 500; text-transform: none; color: var(--muted); border: 1px solid var(--border); border-radius: 10px; padding: 0 6px; }
.tc-cap { font-size: 20px; font-weight: 600; font-variant-numeric: tabular-nums; }
.tc-cap small { font-size: 12px; font-weight: 400; color: var(--muted); }
.tc-lim { font-size: 12px; color: var(--muted); }
.crumbs { margin-bottom: 6px; font-size: 13px; }
.page-header { display: flex; justify-content: space-between; align-items: flex-start; gap: 20px; margin-bottom: 18px; }
.page-header h1 { display: flex; align-items: center; }
.meta { display: flex; flex-wrap: wrap; gap: 6px 18px; margin-top: 6px; font-size: 13px; }
.meta b { color: var(--body-text); font-weight: 500; }
.actions { display: flex; gap: 10px; align-items: center; }
.window { width: auto; min-width: 140px; height: 40px; }
.kpis { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 14px; margin-bottom: 18px; }
.kpi { border: 1px solid var(--border); border-radius: 6px; background: var(--box-bg); padding: 12px 14px; }
.kpi .label { color: var(--muted); font-size: 12px; }
.kpi .value { font-size: 24px; font-weight: 600; margin: 3px 0 1px; font-variant-numeric: tabular-nums; }
.kpi .foot { color: var(--muted); font-size: 12px; }
.tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--border); margin-bottom: 16px; }
.tabs button { background: none; border: 0; border-bottom: 2px solid transparent; padding: 10px 14px; color: var(--muted); cursor: pointer; font-size: 14px; }
.tabs button.active { color: var(--body-text); border-bottom-color: var(--primary); font-weight: 600; }
.tf-table { width: 100%; }
.tf-table td { vertical-align: middle; padding-top: 10px; padding-bottom: 10px; }
.name { font-weight: 600; }
.small { font-size: 12px; }
.num { text-align: right; font-variant-numeric: tabular-nums; }
.row-actions { white-space: nowrap; }
.danger { color: var(--error) !important; }
tr.selected > td { background: var(--body-bg); }
.detail-row > td { background: var(--body-bg); padding: 0 !important; }
.tenant-detail { padding: 16px 20px 20px; border-left: 3px solid var(--primary); }
.td-facts { display: flex; flex-wrap: wrap; gap: 6px 28px; margin-bottom: 12px; font-size: 13px; }
.inner { width: 100%; background: var(--box-bg); }
.tier { display: inline-block; font-size: 12px; padding: 1px 8px; border-radius: 10px; border: 1px solid var(--border); }
.tier.interactive { border-color: var(--success); }
.tier.batch { border-color: var(--info, var(--primary)); }
.tier.dedicated { margin-left: 4px; border-color: #76b900; color: #76b900; }
.dedicated-check { display: flex; gap: 8px; align-items: center; font-size: 13px; }
.dedicated-check input { width: auto; }
.status-text { font-size: 13px; white-space: nowrap; }
.status-text.good { color: var(--success); }
.status-text.critical { color: var(--error); }
.empty { padding: 30px; text-align: center; }
.usage .box { margin-bottom: 16px; padding: 16px 18px; }
.usage h3 { margin-bottom: 10px; }
.grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
.share { width: 100%; border-collapse: collapse; }
.share td { padding: 6px 4px; font-size: 13px; }
.share .lbl { width: 32%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 220px; }
.share .bar { width: 40%; }
.share .bar i { display: block; height: 8px; border-radius: 0 4px 4px 0; background: var(--tf-magnitude); min-width: 2px; }
.box-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 8px; }
.box-head h3 { margin: 0; display: flex; align-items: center; }
.seg { display: inline-flex; border: 1px solid var(--border); border-radius: 6px; overflow: hidden; }
.seg button { background: none; border: 0; padding: 6px 12px; cursor: pointer; color: var(--body-text); font-size: 13px; }
.seg button + button { border-left: 1px solid var(--border); }
.seg button.on { background: var(--primary); color: var(--primary-text, #fff); }
.dot { display: inline-block; width: 10px; height: 10px; border-radius: 3px; vertical-align: -1px; margin-right: 2px; }
.expander { background: none; border: 0; padding: 0; cursor: pointer; color: var(--body-text); font-size: 13px; display: inline-flex; align-items: center; gap: 4px; }
.expander .icon { font-size: 12px; color: var(--muted); }
.share tr.sub td { padding-top: 3px; padding-bottom: 3px; font-size: 12px; }
.share tr.sub .lbl { padding-left: 18px; }
.router-usage .intro { margin: 0 0 10px; }
.router-usage h4 { margin-bottom: 6px; }
.note { border-left: 3px solid var(--info, var(--primary)); padding: 4px 10px; margin: 0 0 10px; background: var(--body-bg); }
.route-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 12px; }
.route-card { border: 1px solid var(--border); border-radius: 6px; padding: 10px 12px; background: var(--body-bg); }
.route-card.muted { border-style: dashed; }
.rc-name { font-weight: 600; font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rc-value { font-size: 22px; font-weight: 600; font-variant-numeric: tabular-nums; margin: 2px 0; }
.rc-value small { font-size: 12px; font-weight: 400; color: var(--muted); }
.rc-foot { font-size: 12px; color: var(--muted); }
.tenant-split { display: flex; gap: 2px; height: 6px; margin-top: 4px; max-width: 200px; }
.tenant-split i { display: block; min-width: 2px; border-radius: 2px; }
.modal-body { padding: 20px 24px; }
.del-steps { list-style: none; padding: 0; margin: 14px 0; display: flex; flex-direction: column; gap: 8px; }
.del-steps li { display: flex; gap: 10px; align-items: baseline; }
.del-steps li.pending { color: var(--muted); }
.del-steps li.done i { color: var(--success); }
.del-steps li.error i, .del-steps li.error { color: var(--error); }
.router-callout { display: flex; gap: 16px; align-items: center; justify-content: space-between; padding: 10px 14px; margin-bottom: 14px; border: 1px solid var(--border); border-left: 3px solid var(--primary); border-radius: 4px; }
.price-row { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.field-label { display: block; font-weight: 600; margin-bottom: 6px; }
.router-model { width: 100%; }
.modal-body h3 { margin-bottom: 12px; }
.form { display: flex; flex-direction: column; gap: 26px; margin: 10px 0 6px; }
.phase { font-size: 13px; }
.row2 { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.modal-buttons { display: flex; justify-content: flex-end; gap: 10px; margin-top: 32px; }
.tf-drawer-enter-active, .tf-drawer-leave-active { transition: transform .3s ease; }
.tf-drawer-enter-from, .tf-drawer-leave-to { transform: translateX(100%); }
</style>
