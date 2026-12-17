<script setup lang="ts">
// Router settings of a factory's vLLM Semantic Router (offering `auto`). Edits ConfigMap tf-router-config
// (contract: aif-tf docs/contracts/tf-router-config.md): models from the registered catalog and from the
// NGC / AIM catalogs, backend weights, rules, keyword sets, PII; the blended price of `auto`; a test prompt
// through the gateway; and a hardware check on Apply against the GPUs detected on the factory's cluster.
import {
  computed, getCurrentInstance, onBeforeUnmount, onMounted, reactive, ref
} from 'vue';
import { Banner } from '@components/Banner';
import { LabeledInput } from '@components/Form/LabeledInput';
import AppModal from '@shell/components/AppModal';
import Loading from '@shell/components/Loading';
import { clusterName as displayClusterName, loadClusterNames } from '../services/clusters';
import { endpointReachableFrom, type CatalogEntry, type Factory, type Offering } from '../services/token-factory';
import { vendorBadge, type PackState } from '../services/packs';
import type { NgcModel } from '../services/ngc';
import type { AimModel } from '../services/aim';
import {
  DOMAINS, PII_SIGNAL, loadRouter, saveRouter, validate, detectHardware, hardwareMismatchesByCluster, modelClusters, withoutModels, renumber,
  modelFromEntry, modelFromNgc, modelFromAim, uniqueName, reasoningKind, reasoningFor, saveRouterPrice, testPrompt, routerHealth, unavailableModels,
  type RouterHealth,
  type RouterConfig, type RouterModel, type RouterRule, type LoadedRouter, type Mismatch, type ReasoningKind, type PromptResult,
} from '../services/router';
import { fmtPrice } from '../utils/format';

const props = defineProps<{
  factory:  Factory;
  offering: Offering;
  entries:  CatalogEntry[];
  packs:    PackState;
}>();
const emit = defineEmits<{ close: []; priced: [] }>();

const vm = getCurrentInstance()!.proxy as any;
const store = vm.$store;

const loading = ref(true);
const error = ref('');
const notice = ref('');
const loaded = ref<LoadedRouter | null>(null);
const model = ref<RouterConfig | null>(null);
const dirty = ref(false);
const touch = () => { dirty.value = true; notice.value = ''; };
const val = (e: Event): string => (e.target as HTMLInputElement).value;
const checked = (e: Event): boolean => (e.target as HTMLInputElement).checked;

function errMsg(e: any, fallback: string): string {
  const status = e?._status || e?.status;

  if (status === 403) return 'You do not have permission for this action in the factory namespace.';
  if (status === 502 || status === 503) return 'The factory gateway or the router is not reachable.';
  const d = e?.detail || e?.data?.detail || e?.error || e?.data?.error || e?.message;

  return (typeof d === 'string' && d) || d?.message || fallback;
}

// ---------- router and model health ----------
const health = ref<RouterHealth | null>(null);
const unavailable = ref<Record<string, string>>({});
const savedAt = ref<Date | null>(null);
let healthTimer: ReturnType<typeof setTimeout> | null = null;

async function checkHealth() {
  const [h, u] = await Promise.all([
    routerHealth(store, props.factory).catch(() => null),
    model.value ? unavailableModels(store, model.value, props.factory.cluster).catch(() => ({})) : Promise.resolve({}),
  ]);

  health.value = h;
  unavailable.value = u;
}

/** After Apply: re-check every 10 s for 2 minutes, so the drawer shows whether the router took the new config. */
function watchHealth(rounds = 12) {
  if (healthTimer) clearTimeout(healthTimer);
  checkHealth().finally(() => {
    if (rounds > 1) healthTimer = setTimeout(() => watchHealth(rounds - 1), 10000);
  });
}
onBeforeUnmount(() => { if (healthTimer) clearTimeout(healthTimer); });
const unavailableDefault = computed(() => (model.value?.defaultModel ? unavailable.value[model.value.defaultModel] : ''));
const hhmm = (d: Date) => d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

onMounted(async() => {
  try {
    loaded.value = await loadRouter(store, props.factory, props.entries);
    model.value = JSON.parse(JSON.stringify(loaded.value.config));
    checkHealth();
  } catch (e: any) {
    error.value = errMsg(e, 'Cannot read the router configuration');
  } finally {
    loading.value = false;
  }
});

const fromLabel = computed(() => ({
  'tf-router.json': '',
  'config.yaml':    'Read from config.yaml of tf-router-config (no tf-router.json yet). Apply writes both.',
  legacy:           'Read from the router\'s initial configuration (vllm-sr-config). Apply creates tf-router-config.',
  empty:            'The router has no configuration yet. Add models and rules, then Apply.',
} as Record<string, string>)[loaded.value?.from || 'empty']);

// ---------- vendors ----------

const badge = (vendor: string) => (vendor && vendor !== 'neutral' ? vendorBadge(vendor, props.packs) : null);
const vendorLabel = (vendor: string) => badge(vendor)?.label || (vendor === 'neutral' ? 'Vendor-neutral' : vendor.toUpperCase());
/** Vendors whose catalogs the picker offers: packs that are not Off; both when the packs cannot be read. */
const pickerVendors = computed(() => (props.packs.fromCluster ? props.packs.enabled.map(p => p.vendor) : ['nvidia', 'amd']));

// ---------- models ----------

const sourceLabel = (m: RouterModel) => ({
  registered: 'Platform Catalog', ngc: 'NGC catalog · not deployed', aim: 'AIM catalog · not deployed', manual: 'Manual',
} as Record<string, string>)[m.source];
const REASONING: { value: ReasoningKind; label: string }[] = [
  { value: 'none', label: 'None' },
  { value: 'qwen3', label: 'Qwen3 family' },
  { value: 'chat_template_kwargs', label: 'enable_thinking (Nemotron 3)' },
];
const reasoningOptions = (m: RouterModel) => (reasoningKind(m.reasoning) === 'custom' ? [...REASONING, { value: 'custom' as ReasoningKind, label: 'Custom (kept)' }] : REASONING);

function setReasoning(m: RouterModel, kind: string) {
  m.reasoning = reasoningFor(kind as ReasoningKind, m.reasoning);
  touch();
}

function removeModel(name: string) {
  if (!model.value) return;
  model.value = withoutModels(model.value, [name]);
  touch();
}

function addBackend(m: RouterModel) {
  m.backends.push({ name: `b${ m.backends.length + 1 }`, endpoint: '', weight: 100 });
  touch();
}

function setWeight(b: { weight: number }, v: string) {
  b.weight = Math.max(0, Math.floor(Number(v) || 0));
  touch();
}

// ---------- add model picker ----------

type PickItem = { key: string; vendor: string; title: string; sub: string; deployed: boolean; make: () => RouterModel };

const picker = reactive({ show: false, search: '', loadingCards: false });
const ngcCards = ref<NgcModel[]>([]);
const aimCards = ref<AimModel[]>([]);

async function openPicker() {
  picker.show = true;
  picker.search = '';
  if (ngcCards.value.length || aimCards.value.length) return;
  picker.loadingCards = true;
  try {
    const vendors = pickerVendors.value;
    const [n, a] = await Promise.all([
      vendors.includes('nvidia') ? import('../data/ngc-nim-models.json') : null,
      vendors.includes('amd') ? import('../data/amd-aim-models.json') : null,
    ]);

    if (n) ngcCards.value = (((n as any).default || n).models || []).filter((m: NgcModel) => m.kind === 'Language');
    if (a) aimCards.value = (((a as any).default || a).models || []).filter((m: AimModel) => m.kind === 'Language');
  } finally {
    picker.loadingCards = false;
  }
}

const PAGE = 40;

type PickSection = { key: string; label: string; items: PickItem[] };
type PickGroup = { vendor: string; label: string; color: string; count: number; sections: PickSection[] };

/** Folded state per vendor group and per section; searching opens what has hits. */
const folds = reactive<{ open: Record<string, boolean>; shown: Record<string, number> }>({ open: {}, shown: {} });

function isOpen(key: string, defaultOpen: boolean): boolean {
  if (picker.search.trim()) return true;

  return folds.open[key] ?? defaultOpen;
}
function toggle(key: string, defaultOpen: boolean) {
  folds.open[key] = !isOpen(key, defaultOpen);
}
function shown(key: string): number {
  return folds.shown[key] || PAGE;
}

const AIM_FAMILY: Record<string, string> = {
  instinct: 'AMD Instinct', radeon: 'AMD Radeon', epyc: 'AMD EPYC (CPU)', science: 'Science models',
};

const pickGroups = computed<PickGroup[]>(() => {
  const q = picker.search.trim().toLowerCase();
  const hit = (...s: string[]) => !q || s.some(x => (x || '').toLowerCase().includes(q));
  const vendors = pickerVendors.value;
  const groups: PickGroup[] = [];
  // models on other clusters only when their endpoint is reachable from the factory's cluster (not a Service address)
  const registered = props.entries.filter(e => e.data.engine !== 'vllm-sr' && e.data.apiBase && e.data.servedModel && endpointReachableFrom(e, props.factory.cluster));

  for (const v of [...vendors, 'neutral']) {
    const sections: PickSection[] = [];
    const deployed: PickItem[] = [];

    for (const e of registered.filter(x => (x.vendor || 'neutral') === v)) {
      if (hit(e.data.displayName, e.data.name, e.data.servedModel)) {
        deployed.push({
          key: `r:${ e.cluster }/${ e.namespace }/${ e.name }`, vendor: v, title: e.data.displayName || e.data.name || e.name, sub: `${ e.data.servedModel } · Platform Catalog${ e.data.accelerator ? ` · ${ e.data.accelerator }` : '' }${ e.cluster !== 'local' ? ` · on ${ displayClusterName(e.cluster) }` : '' }`, deployed: true, make: () => modelFromEntry(e, props.factory.cluster),
        });
      }
    }
    if (deployed.length) sections.push({ key: `${ v }:deployed`, label: 'Deployed (Platform Catalog)', items: deployed });
    if (v === 'nvidia') {
      const items = ngcCards.value.filter(m => hit(m.displayName, m.name, m.publisherTeam))
        .map(m => ({ key: `n:${ m.id }`, vendor: v, title: m.displayName || m.name, sub: `${ m.publisherTeam }/${ m.name } · NGC catalog`, deployed: false, make: () => modelFromNgc(m) }));

      if (items.length) sections.push({ key: 'nvidia:ngc', label: 'NVIDIA NGC catalog (NIM)', items });
    }
    if (v === 'amd') {
      const byFamily: Record<string, PickItem[]> = {};

      for (const m of aimCards.value.filter(x => hit(x.displayName, x.model, x.publisher))) {
        (byFamily[m.family || 'instinct'] ||= []).push({
          key: `a:${ m.id }`, vendor: v, title: m.displayName || m.name, sub: `${ m.model } · AIM · ${ (m.gpus || []).slice(0, 3).join(', ') }`, deployed: false, make: () => modelFromAim(m),
        });
      }
      for (const fam of ['instinct', 'radeon', 'epyc', 'science']) {
        if (byFamily[fam]?.length) sections.push({ key: `amd:aim:${ fam }`, label: `AIM catalog · ${ AIM_FAMILY[fam] }`, items: byFamily[fam] });
      }
    }
    if (!sections.length) continue;
    const b = badge(v);

    groups.push({
      vendor: v, label: b?.label || 'Vendor-neutral', color: b?.color || 'var(--muted)', count: sections.reduce((n, x) => n + x.items.length, 0), sections,
    });
  }

  return groups;
});

function addPick(p: PickItem) {
  if (!model.value) return;
  const m = p.make();

  m.name = uniqueName(model.value, m.name);
  model.value.models.push(m);
  if (!model.value.defaultModel) model.value.defaultModel = m.name;
  picker.show = false;
  touch();
}

// ---------- rules ----------

const modelOptions = computed(() => (model.value?.models || []).map(m => m.name));

function addRule() {
  if (!model.value) return;
  const used = new Set(model.value.rules.map(r => r.name));
  let name = 'rule-1';

  for (let i = 2; used.has(name); i++) name = `rule-${ i }`;
  model.value.rules = renumber([...model.value.rules, {
    name, description: '', priority: 0, operator: 'OR', conditions: [], model: model.value.defaultModel, useReasoning: false,
  }]);
  touch();
}

function moveRule(i: number, d: number) {
  if (!model.value) return;
  const rules = [...model.value.rules];
  const j = i + d;

  if (j < 0 || j >= rules.length) return;
  [rules[i], rules[j]] = [rules[j], rules[i]];
  model.value.rules = renumber(rules);
  touch();
}

function removeRule(i: number) {
  if (!model.value) return;
  model.value.rules = renumber(model.value.rules.filter((_, k) => k !== i));
  touch();
}

/** "domain:math", "keyword:net", "pii:personal_data" */
function addCondition(r: RouterRule, ev: Event) {
  const sel = ev.target as HTMLSelectElement;
  const [type, ...rest] = sel.value.split(':');
  const name = rest.join(':');

  sel.value = '';
  if (!type || r.conditions.some(c => c.type === type && c.name === name)) return;
  r.conditions.push({ type: type as any, name });
  if (type === 'pii' && model.value) model.value.pii.enabled = true;
  touch();
}

function removeCondition(r: RouterRule, i: number) {
  r.conditions.splice(i, 1);
  touch();
}

const condLabel = (c: { type: string; name: string }) => (c.type === 'pii' ? 'PII: personal data' : c.type === 'keyword' ? `keywords: ${ c.name }` : c.name);

// ---------- keyword sets ----------

function addKeywordSet() {
  if (!model.value) return;
  const used = new Set(model.value.keywords.map(k => k.name));
  let name = 'keywords-1';

  for (let i = 2; used.has(name); i++) name = `keywords-${ i }`;
  model.value.keywords.push({ name, operator: 'OR', keywords: [] });
  touch();
}

function renameKeywordSet(i: number, name: string) {
  if (!model.value) return;
  const old = model.value.keywords[i].name;

  model.value.keywords[i].name = name;
  for (const r of model.value.rules) for (const c of r.conditions) if (c.type === 'keyword' && c.name === old) c.name = name;
  touch();
}

function removeKeywordSet(i: number) {
  if (!model.value) return;
  const [k] = model.value.keywords.splice(i, 1);

  for (const r of model.value.rules) r.conditions = r.conditions.filter(c => !(c.type === 'keyword' && c.name === k.name));
  touch();
}

const setKeywords = (k: { keywords: string[] }, v: string) => { k.keywords = v.split(',').map(s => s.trim()).filter(Boolean); touch(); };

function setPii(on: boolean) {
  if (!model.value) return;
  model.value.pii.enabled = on;
  touch();
}

// ---------- pricing ----------

const price = reactive({
  input: String(props.offering.inputPerM || 0), output: String(props.offering.outputPerM || 0), busy: false, error: '', ok: false,
});
const priceValid = computed(() => [price.input, price.output].every(v => v.trim() !== '' && Number.isFinite(Number(v)) && Number(v) >= 0));

async function savePrice() {
  price.busy = true;
  price.error = '';
  price.ok = false;
  try {
    await saveRouterPrice(store, props.factory, props.offering, Number(price.input), Number(price.output));
    price.ok = true;
    emit('priced');
  } catch (e: any) {
    price.error = errMsg(e, 'Cannot save the price');
  } finally {
    price.busy = false;
  }
}

// ---------- test a prompt ----------

const test = reactive({
  text: 'Prove that the square root of 2 is irrational.', busy: false, error: '', result: null as PromptResult | null,
});

async function runTest() {
  test.busy = true;
  test.error = '';
  test.result = null;
  try {
    test.result = await testPrompt(store, props.factory, test.text);
  } catch (e: any) {
    test.error = errMsg(e, 'The test call failed');
  } finally {
    test.busy = false;
  }
}

// ---------- apply ----------

const apply = reactive({
  busy: false, errors: [] as string[], mismatches: [] as Mismatch[], summary: '', clusterName: '', dialog: false,
  summaries: {} as Record<string, string>,
});

async function clusterName(): Promise<string> {
  await loadClusterNames(store);

  return displayClusterName(props.factory.cluster);
}

async function startApply() {
  if (!model.value) return;
  apply.errors = validate(model.value);
  notice.value = '';
  error.value = '';
  if (apply.errors.length) return;
  apply.busy = true;
  try {
    // each model is checked on the cluster it runs on (TF-SR-035): the factory's, or its own
    const clusters = modelClusters(model.value, props.factory.cluster);
    const [hws, name] = await Promise.all([
      Promise.all(clusters.map(c => detectHardware(store, c, props.packs.all))),
      clusterName(),
    ]);
    const byCluster = Object.fromEntries(clusters.map((c, i) => [c, hws[i].detected]));
    const mm = hardwareMismatchesByCluster(model.value, props.factory.cluster, byCluster);

    if (mm.length) {
      apply.summaries = Object.fromEntries(clusters.map((c, i) => [c, hws[i].summary]));
      Object.assign(apply, {
        mismatches: mm, summary: hws[0].summary, clusterName: name, dialog: true, busy: false,
      });

      return;
    }
    await write(model.value);
  } catch (e: any) {
    error.value = errMsg(e, 'Cannot apply the router configuration');
    apply.busy = false;
  }
}

async function write(cfg: RouterConfig) {
  apply.busy = true;
  apply.dialog = false;
  try {
    const errs = validate(cfg);

    if (errs.length) {
      apply.errors = errs;

      return;
    }
    await saveRouter(store, props.factory, cfg, loaded.value?.configYaml || '');
    model.value = JSON.parse(JSON.stringify(cfg));
    if (loaded.value) loaded.value.from = 'tf-router.json';
    dirty.value = false;
    savedAt.value = new Date();
    notice.value = 'Saved. The router reloads the new rules in about a minute.';
    watchHealth();
  } catch (e: any) {
    error.value = errMsg(e, 'Cannot save tf-router-config');
  } finally {
    apply.busy = false;
  }
}

const applyWithout = () => model.value && write(withoutModels(model.value, apply.mismatches.map(m => m.model)));
const applyAnyway = () => model.value && write(model.value);

function close() {
  if (dirty.value && !window.confirm('Discard the unsaved router changes?')) return;
  emit('close');
}
</script>

<template>
  <aside
    class="tf-drawer router-drawer"
    role="dialog"
    aria-label="Router settings"
  >
    <div class="drawer-header">
      <div class="drawer-title">
        <h3>Router settings <span class="router-badge">Router</span></h3>
        <div class="text-muted small">
          vLLM Semantic Router of <b>{{ factory.displayName }}</b>, published as the offering <code>{{ offering.id }}</code>. Stored in ConfigMap <code>tf-router-config</code> ({{ factory.namespace }}).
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

    <Loading v-if="loading" />
    <template v-else>
      <Banner
        v-if="error"
        color="error"
      >
        {{ error }}
      </Banner>
      <Banner
        v-if="notice"
        color="success"
      >
        {{ notice }}
      </Banner>
      <Banner
        v-if="fromLabel && model"
        color="info"
      >
        {{ fromLabel }}
      </Banner>
      <Banner
        v-if="health && health.state === 'failing'"
        color="error"
      >
        <b>The router is not running.</b> {{ health.message }}
        <div class="small">
          Requests to <code>auto</code> fail with a connection error until it starts. Fix the configuration and Apply; the router restarts by itself.
        </div>
      </Banner>
      <Banner
        v-else-if="health && health.state !== 'running'"
        color="warning"
      >
        {{ health.state === 'missing' ? health.message : `The router is starting: ${ health.message }` }}
      </Banner>
      <Banner
        v-if="unavailableDefault"
        color="warning"
      >
        The default model <b>{{ model?.defaultModel }}</b> is not running (no ready replicas). Requests that match no rule fail.
        Scale it up, or pick a running model as default.
      </Banner>

      <template v-if="model">
        <!-- Models -->
        <section>
          <div class="section-head">
            <h4>Models</h4>
            <button
              class="btn btn-sm role-secondary"
              type="button"
              @click="openPicker"
            >
              Add model
            </button>
          </div>
          <p
            v-if="!model.models.length"
            class="text-muted small"
          >
            No models yet.
          </p>
          <table
            v-else
            class="sortable-table rs-table"
          >
            <thead>
              <tr>
                <th>Model</th><th>Vendor</th><th>Backends &amp; weights</th><th>Reasoning</th><th />
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="m in model.models"
                :key="m.name"
              >
                <td>
                  <div class="name">
                    {{ m.name }}
                  </div>
                  <div class="text-muted small">
                    {{ m.providerModelId }}
                  </div>
                  <div
                    class="small"
                    :class="m.source === 'ngc' || m.source === 'aim' ? 'text-warning' : 'text-muted'"
                  >
                    {{ sourceLabel(m) }}
                  </div>
                  <div
                    v-if="unavailable[m.name]"
                    class="small danger"
                  >
                    {{ unavailable[m.name] }}
                  </div>
                </td>
                <td>
                  <span
                    v-if="badge(m.vendor)"
                    class="vendor-badge"
                    :style="{ '--vendor': badge(m.vendor)?.color }"
                  >{{ badge(m.vendor)?.label }}</span>
                  <span
                    v-else
                    class="text-muted small"
                  >Neutral</span>
                  <div class="text-muted small">
                    <span
                      v-if="m.accelerator === 'cpu'"
                      class="cpu-badge"
                      title="Runs on CPU (no GPU)"
                    >CPU</span>
                    <template v-else>
                      {{ m.accelerator || '—' }}
                    </template>
                  </div>
                  <div
                    class="small"
                    :class="m.cluster ? 'text-info' : 'text-muted'"
                    :title="m.cluster ? 'Runs on another cluster than the factory: the router reaches it at its external endpoint' : ''"
                  >
                    on {{ displayClusterName(m.cluster || props.factory.cluster) }}
                  </div>
                </td>
                <td>
                  <div
                    v-for="(b, bi) in m.backends"
                    :key="bi"
                    class="backend"
                  >
                    <input
                      class="ep"
                      :value="b.endpoint"
                      :title="b.endpoint"
                      aria-label="Endpoint"
                      @change="b.endpoint = val($event).trim(); touch()"
                    >
                    <input
                      class="weight"
                      type="number"
                      min="1"
                      :value="b.weight"
                      :class="{ invalid: !(b.weight > 0) }"
                      :aria-label="`Weight of ${ b.name }`"
                      title="Weight"
                      @change="setWeight(b, val($event))"
                    >
                    <button
                      v-if="m.backends.length > 1"
                      class="btn btn-sm role-link"
                      type="button"
                      aria-label="Remove backend"
                      @click="m.backends.splice(bi, 1); touch()"
                    >
                      <i class="icon icon-x" />
                    </button>
                  </div>
                  <button
                    class="btn btn-sm role-link add-backend"
                    type="button"
                    @click="addBackend(m)"
                  >
                    + backend
                  </button>
                </td>
                <td>
                  <select
                    class="rs-select"
                    :value="reasoningKind(m.reasoning)"
                    aria-label="Reasoning control"
                    @change="setReasoning(m, val($event))"
                  >
                    <option
                      v-for="o in reasoningOptions(m)"
                      :key="o.value"
                      :value="o.value"
                    >
                      {{ o.label }}
                    </option>
                  </select>
                </td>
                <td class="num">
                  <button
                    class="btn btn-sm role-link danger"
                    type="button"
                    @click="removeModel(m.name)"
                  >
                    Remove
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
          <div class="default-row">
            <label for="rs-default">Default model</label>
            <select
              id="rs-default"
              v-model="model.defaultModel"
              class="rs-select"
              @change="touch"
            >
              <option
                v-for="n in modelOptions"
                :key="n"
                :value="n"
              >
                {{ n }}
              </option>
            </select>
            <span class="text-muted small">Requests that match no rule (the implicit <code>default-route</code>).</span>
          </div>
        </section>

        <hr>

        <!-- Rules -->
        <section>
          <div class="section-head">
            <h4>Rules</h4>
            <button
              class="btn btn-sm role-secondary"
              type="button"
              :disabled="!model.models.length"
              @click="addRule"
            >
              Add rule
            </button>
          </div>
          <p class="text-muted small">
            Evaluated from the top; the first rule that matches picks the model. A rule without conditions matches everything.
          </p>
          <div
            v-for="(r, i) in model.rules"
            :key="i"
            class="rule"
          >
            <div class="rule-head">
              <span class="prio">{{ i + 1 }}</span>
              <input
                v-model="r.name"
                class="rule-name"
                aria-label="Rule name"
                @input="touch"
              >
              <input
                v-model="r.description"
                class="rule-desc"
                placeholder="Description"
                aria-label="Description"
                @input="touch"
              >
              <button
                class="btn btn-sm role-link"
                type="button"
                :disabled="i === 0"
                aria-label="Move up"
                @click="moveRule(i, -1)"
              >
                <i class="icon icon-chevron-up" />
              </button>
              <button
                class="btn btn-sm role-link"
                type="button"
                :disabled="i === model.rules.length - 1"
                aria-label="Move down"
                @click="moveRule(i, 1)"
              >
                <i class="icon icon-chevron-down" />
              </button>
              <button
                class="btn btn-sm role-link danger"
                type="button"
                aria-label="Remove rule"
                @click="removeRule(i)"
              >
                <i class="icon icon-trash" />
              </button>
            </div>
            <div class="rule-body">
              <select
                v-model="r.operator"
                class="rs-select op"
                aria-label="Match"
                @change="touch"
              >
                <option value="OR">
                  Any of
                </option>
                <option value="AND">
                  All of
                </option>
              </select>
              <span
                v-for="(c, ci) in r.conditions"
                :key="`${ c.type }:${ c.name }`"
                class="chip"
                :class="c.type"
              >
                {{ condLabel(c) }}
                <button
                  type="button"
                  :aria-label="`Remove ${ condLabel(c) }`"
                  @click="removeCondition(r, ci)"
                >×</button>
              </span>
              <span
                v-if="!r.conditions.length"
                class="text-muted small"
              >everything</span>
              <select
                class="rs-select add-cond"
                aria-label="Add condition"
                @change="addCondition(r, $event)"
              >
                <option value="">
                  + condition
                </option>
                <optgroup label="Domain">
                  <option
                    v-for="d in DOMAINS"
                    :key="d"
                    :value="`domain:${ d }`"
                  >
                    {{ d }}
                  </option>
                </optgroup>
                <optgroup
                  v-if="model.keywords.length"
                  label="Keyword set"
                >
                  <option
                    v-for="k in model.keywords"
                    :key="k.name"
                    :value="`keyword:${ k.name }`"
                  >
                    {{ k.name }}
                  </option>
                </optgroup>
                <optgroup label="PII">
                  <option :value="`pii:${ PII_SIGNAL }`">
                    Personal data
                  </option>
                </optgroup>
              </select>
            </div>
            <div class="rule-body">
              <span class="text-muted small">→</span>
              <select
                v-model="r.model"
                class="rs-select"
                aria-label="Target model"
                @change="touch"
              >
                <option
                  v-for="n in modelOptions"
                  :key="n"
                  :value="n"
                >
                  {{ n }}
                </option>
              </select>
              <label class="toggle">
                <input
                  v-model="r.useReasoning"
                  type="checkbox"
                  @change="touch"
                > reasoning
              </label>
            </div>
          </div>

          <h4 class="sub">
            Keyword sets
          </h4>
          <div
            v-for="(k, i) in model.keywords"
            :key="i"
            class="kw-row"
          >
            <input
              :value="k.name"
              class="kw-name"
              aria-label="Keyword set name"
              @change="renameKeywordSet(i, val($event).trim())"
            >
            <select
              v-model="k.operator"
              class="rs-select op"
              aria-label="Match"
              @change="touch"
            >
              <option value="OR">
                any
              </option>
              <option value="AND">
                all
              </option>
            </select>
            <input
              :value="k.keywords.join(', ')"
              class="kw-list"
              placeholder="outage, packet loss"
              aria-label="Keywords, comma separated"
              @change="setKeywords(k, val($event))"
            >
            <button
              class="btn btn-sm role-link danger"
              type="button"
              aria-label="Remove keyword set"
              @click="removeKeywordSet(i)"
            >
              <i class="icon icon-trash" />
            </button>
          </div>
          <button
            class="btn btn-sm role-link"
            type="button"
            @click="addKeywordSet"
          >
            + keyword set
          </button>
          <label class="toggle pii">
            <input
              type="checkbox"
              :checked="model.pii.enabled"
              @change="setPii(checked($event))"
            > PII detection (enables the "Personal data" condition)
          </label>
        </section>

        <hr>

        <!-- Pricing -->
        <section>
          <h4>Price of <code>{{ offering.id }}</code></h4>
          <p class="text-muted small">
            Tenants pay the {{ offering.id }} price; per-model prices behind the router are a follow-up. Now {{ fmtPrice(offering.inputPerM) }} input / {{ fmtPrice(offering.outputPerM) }} output per 1M tokens.
          </p>
          <Banner
            v-if="price.error"
            color="error"
          >
            {{ price.error }}
          </Banner>
          <div class="price-row">
            <LabeledInput
              v-model:value="price.input"
              label="Input, USD / 1M tokens"
              :disabled="!offering.dbModel"
            />
            <LabeledInput
              v-model:value="price.output"
              label="Output, USD / 1M tokens"
              :disabled="!offering.dbModel"
            />
            <button
              class="btn role-secondary"
              type="button"
              :disabled="!offering.dbModel || !priceValid || price.busy"
              @click="savePrice"
            >
              {{ price.busy ? 'Saving…' : 'Save price' }}
            </button>
          </div>
          <p
            v-if="!offering.dbModel"
            class="text-muted small"
          >
            This offering comes from the factory Blueprint values; change its price there.
          </p>
          <p
            v-else-if="price.ok"
            class="text-success small"
          >
            Price saved.
          </p>
        </section>

        <hr>

        <!-- Test -->
        <section>
          <h4>Test a prompt</h4>
          <p class="text-muted small">
            Runs against the configuration that is live now, not the unsaved form. Test calls use the factory admin key and are not billed to tenants.
          </p>
          <p
            v-if="dirty"
            class="small text-warning"
          >
            You have unsaved changes: Apply first to test them.
          </p>
          <p
            v-if="health && health.state !== 'running'"
            class="small danger"
          >
            The router is not running, so the test will fail.
          </p>
          <div class="test-row">
            <input
              v-model="test.text"
              aria-label="Prompt"
              @keyup.enter="test.text && !test.busy && runTest()"
            >
            <button
              class="btn role-secondary"
              type="button"
              :disabled="!test.text.trim() || test.busy"
              @click="runTest"
            >
              {{ test.busy ? 'Routing…' : 'Test' }}
            </button>
          </div>
          <p
            v-if="test.error"
            class="text-error small"
          >
            {{ test.error }}
          </p>
          <div
            v-if="test.result"
            class="test-result"
          >
            <b>→ {{ test.result.model || 'unknown model' }}</b>
            <template v-if="test.result.decision">
              · rule <code>{{ test.result.decision }}</code>
            </template>
            <span
              v-else
              class="text-muted small"
            > · the router did not report a rule</span>
            <div
              v-if="test.result.content"
              class="text-muted small"
            >
              “{{ test.result.content }}…”
            </div>
          </div>
        </section>
      </template>
    </template>

    <!-- Apply bar -->
    <div
      v-if="model"
      class="apply-bar"
    >
      <Banner
        v-if="apply.errors.length"
        color="error"
      >
        <div>Fix these before applying:</div>
        <ul>
          <li
            v-for="e in apply.errors"
            :key="e"
          >
            {{ e }}
          </li>
        </ul>
      </Banner>
      <div class="apply-buttons">
        <span
          class="small apply-status"
          role="status"
          aria-live="polite"
        >
          <template v-if="apply.busy">Applying…</template>
          <template v-else-if="dirty"><span class="text-warning">Unsaved changes</span></template>
          <template v-else-if="savedAt">
            <i class="icon icon-checkmark text-success" /> Saved at {{ hhmm(savedAt) }} ·
            <span v-if="health?.state === 'running'">router running; it picks up the change within about a minute</span>
            <span
              v-else-if="health?.state === 'failing'"
              class="danger"
            >router not running: {{ health.message }}</span>
            <span v-else>router {{ health?.state || 'checking' }}…</span>
          </template>
        </span>
        <button
          class="btn role-secondary"
          type="button"
          @click="close"
        >
          Close
        </button>
        <button
          class="btn role-primary"
          type="button"
          :disabled="apply.busy || (!dirty && loaded?.from === 'tf-router.json')"
          :title="!dirty && loaded?.from === 'tf-router.json' ? 'Nothing to apply' : ''"
          @click="startApply"
        >
          {{ apply.busy ? 'Applying…' : 'Apply' }}
        </button>
      </div>
    </div>

    <!-- Add model -->
    <AppModal
      v-if="picker.show"
      :width="640"
      @close="picker.show = false"
    >
      <div class="modal-body">
        <h3>Add a model to the router</h3>
        <input
          v-model="picker.search"
          class="pick-search"
          placeholder="Search the Platform Catalog, NGC and AIM"
          aria-label="Search models"
        >
        <Loading v-if="picker.loadingCards" />
        <div
          v-else
          class="pick-list"
        >
          <p
            v-if="!pickGroups.length"
            class="text-muted"
          >
            No models match.
          </p>
          <div
            v-for="g in pickGroups"
            :key="g.vendor"
            class="pick-group"
          >
            <button
              type="button"
              class="fold-head vendor"
              :style="{ borderLeftColor: g.color }"
              :aria-expanded="isOpen(g.vendor, false)"
              @click="toggle(g.vendor, false)"
            >
              <i :class="isOpen(g.vendor, false) ? 'icon icon-chevron-down' : 'icon icon-chevron-right'" />
              <span :style="{ color: g.color }">{{ g.label }}</span>
              <span class="count">{{ g.count }}</span>
            </button>
            <div
              v-if="isOpen(g.vendor, false)"
              class="fold-body"
            >
              <div
                v-for="sec in g.sections"
                :key="sec.key"
              >
                <button
                  type="button"
                  class="fold-head section"
                  :aria-expanded="isOpen(sec.key, sec.key.endsWith(':deployed'))"
                  @click="toggle(sec.key, sec.key.endsWith(':deployed'))"
                >
                  <i :class="isOpen(sec.key, sec.key.endsWith(':deployed')) ? 'icon icon-chevron-down' : 'icon icon-chevron-right'" />
                  {{ sec.label }}
                  <span class="count">{{ sec.items.length }}</span>
                </button>
                <div
                  v-if="isOpen(sec.key, sec.key.endsWith(':deployed'))"
                  class="fold-items"
                >
                  <button
                    v-for="p in sec.items.slice(0, shown(sec.key))"
                    :key="p.key"
                    type="button"
                    class="pick-item"
                    @click="addPick(p)"
                  >
                    <span class="pi-title">{{ p.title }}
                      <span
                        v-if="!p.deployed"
                        class="nd"
                      >not deployed</span>
                    </span>
                    <span class="text-muted small">{{ p.sub }}</span>
                  </button>
                  <button
                    v-if="sec.items.length > shown(sec.key)"
                    type="button"
                    class="btn btn-sm role-link"
                    @click="folds.shown[sec.key] = shown(sec.key) + PAGE"
                  >
                    Show {{ Math.min(PAGE, sec.items.length - shown(sec.key)) }} more of {{ sec.items.length - shown(sec.key) }}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
        <p class="text-muted small">
          Models that are not deployed get the endpoint their engine Blueprint would create; requests routed to them fail until they are deployed.
        </p>
        <div class="modal-buttons">
          <button
            class="btn role-secondary"
            type="button"
            @click="picker.show = false"
          >
            Cancel
          </button>
        </div>
      </div>
    </AppModal>

    <!-- Hardware mismatch -->
    <AppModal
      v-if="apply.dialog"
      :width="600"
      @close="apply.dialog = false"
    >
      <div class="modal-body">
        <h3>Hardware not found</h3>
        <Banner color="warning">
          <div
            v-for="m in apply.mismatches"
            :key="m.model"
          >
            <b>{{ m.model }}</b> ({{ vendorLabel(m.vendor) }} {{ m.accelerator || 'GPU' }}) can't run on {{ displayClusterName(m.cluster || props.factory.cluster) }}: no {{ vendorLabel(m.vendor) }} GPUs detected (that cluster has {{ apply.summaries[m.cluster || props.factory.cluster] || apply.summary }}).
          </div>
        </Banner>
        <p class="text-muted small">
          Apply without these models removes them, and their rules fall back to the default model. Apply anyway keeps them: requests routed to them fail until they run somewhere reachable.
        </p>
        <div class="modal-buttons">
          <button
            class="btn role-secondary"
            type="button"
            @click="apply.dialog = false"
          >
            Cancel
          </button>
          <button
            class="btn role-secondary"
            type="button"
            @click="applyAnyway"
          >
            Apply anyway
          </button>
          <button
            class="btn role-primary"
            type="button"
            @click="applyWithout"
          >
            Apply without these models
          </button>
        </div>
      </div>
    </AppModal>
  </aside>
</template>

<style scoped>
.tf-drawer {
  position: fixed; top: 55px; right: 0; width: 920px; max-width: 100vw; height: calc(100vh - 55px); z-index: 50; overflow-y: auto;
  background: var(--body-bg); border-left: 1px solid var(--border); padding: 24px 24px 0; box-shadow: -8px 0 24px rgba(0, 0, 0, .08);
  display: flex; flex-direction: column;
}
.drawer-header { display: flex; gap: 16px; align-items: flex-start; margin-bottom: 14px; }
.drawer-title { flex: 1; }
.drawer-title h3 { margin: 0 0 4px; font-size: 18px; display: flex; align-items: center; }
.drawer-close { background: none; border: 0; color: var(--muted); cursor: pointer; font-size: 18px; }
.tf-drawer hr { border: 0; border-top: 1px solid var(--border); margin: 18px -24px; }
.tf-drawer section { margin-bottom: 8px; }
.tf-drawer h4 { font-size: 14px; font-weight: 600; margin-bottom: 8px; }
.tf-drawer h4.sub { margin-top: 18px; }
.section-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
.section-head h4 { margin: 0; }
.small { font-size: 12px; }
.name { font-weight: 600; }
.num { text-align: right; }
.danger { color: var(--error) !important; }
.text-warning { color: var(--warning); }
.vendor-badge, .router-badge { display: inline-flex; align-items: center; margin-left: 6px; font-size: 11px; font-weight: 600; line-height: 16px; padding: 0 7px; border-radius: 10px; }
.vendor-badge { --vendor: #6c757d; margin-left: 0; color: var(--vendor); border: 1px solid var(--vendor); background: color-mix(in srgb, var(--vendor) 12%, transparent); }
.router-badge { color: var(--primary); border: 1px solid var(--primary); }
.rs-table { width: 100%; }
.rs-table td { vertical-align: top; padding-top: 8px; padding-bottom: 8px; }
.tf-drawer input:not([type=checkbox]), .rs-select { height: 30px; padding: 3px 8px; font-size: 13px; }
.rs-select { width: auto; min-width: 120px; }
.backend { display: flex; gap: 6px; align-items: center; margin-bottom: 4px; }
.backend .ep { width: 260px; font-family: monospace; font-size: 12px; }
.backend .weight { width: 70px; text-align: right; }
input.invalid { border-color: var(--error); }
.add-backend { padding: 0; min-height: 0; }
.default-row { display: flex; gap: 10px; align-items: center; margin-top: 10px; }
.default-row label { font-weight: 600; font-size: 13px; }
.rule { border: 1px solid var(--border); border-radius: 6px; padding: 10px 12px; margin-bottom: 8px; background: var(--box-bg); }
.rule-head, .rule-body { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.rule-body { margin-top: 8px; }
.prio { display: inline-flex; width: 22px; height: 22px; align-items: center; justify-content: center; border-radius: 50%; background: var(--primary); color: var(--primary-text, #fff); font-size: 12px; font-weight: 600; }
.rule-name { width: 180px; font-weight: 600; }
.rule-desc { flex: 1; min-width: 200px; }
.op { min-width: 80px; }
.chip { display: inline-flex; align-items: center; gap: 4px; padding: 1px 4px 1px 9px; border-radius: 12px; font-size: 12px; border: 1px solid var(--border); background: var(--body-bg); }
.chip.keyword { border-color: var(--info, var(--primary)); }
.chip.pii { border-color: var(--warning); }
.chip button { background: none; border: 0; cursor: pointer; color: var(--muted); padding: 0 4px; }
.add-cond { min-width: 110px; }
.toggle { display: inline-flex; gap: 6px; align-items: center; font-size: 13px; cursor: pointer; }
.toggle input { width: auto; }
.toggle.pii { display: flex; margin-top: 12px; }
.kw-row { display: flex; gap: 8px; align-items: center; margin-bottom: 6px; }
.kw-name { width: 180px; }
.kw-list { flex: 1; }
.price-row { display: grid; grid-template-columns: 1fr 1fr auto; gap: 12px; align-items: center; }
.test-row { display: flex; gap: 10px; }
.test-row input { flex: 1; height: 40px !important; }
.test-result { margin-top: 10px; padding: 10px 12px; border-left: 3px solid var(--primary); background: var(--box-bg); }
.apply-bar { position: sticky; bottom: 0; margin: auto -24px 0; padding: 12px 24px; border-top: 1px solid var(--border); background: var(--body-bg); }
.apply-bar ul { margin: 6px 0 0 18px; }
.apply-buttons { display: flex; gap: 10px; justify-content: flex-end; align-items: center; }
.apply-buttons .text-muted, .apply-status { flex: 1; }
.text-success { color: var(--success); }
.modal-body { padding: 20px 24px; }
.modal-body h3 { margin-bottom: 12px; }
.modal-buttons { display: flex; justify-content: flex-end; gap: 10px; margin-top: 24px; }
.pick-search { width: 100%; height: 36px; margin-bottom: 10px; }
.pick-list { max-height: 52vh; overflow-y: auto; }
.pick-group { margin-bottom: 6px; }
.fold-head { display: flex; align-items: center; gap: 8px; width: 100%; text-align: left; background: none; border: 0; cursor: pointer; color: var(--body-text); padding: 6px 4px; }
.fold-head.vendor { font-weight: 600; text-transform: uppercase; font-size: 12px; letter-spacing: .03em; border-left: 3px solid; padding-left: 8px; background: var(--box-bg, transparent); }
.fold-head.section { font-size: 13px; padding-left: 18px; }
.fold-head .count { margin-left: auto; font-size: 11px; padding: 0 7px; border-radius: 9px; background: var(--border); color: var(--body-text); }
.fold-items { padding: 2px 0 6px 18px; }
.pick-item { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; width: 100%; text-align: left; padding: 7px 10px; margin-bottom: 4px;
  border: 1px solid var(--border); border-radius: 5px; background: var(--body-bg); color: var(--body-text); cursor: pointer; }
.pick-item:hover { border-color: var(--primary); }
.pi-title { font-weight: 600; }
.nd { margin-left: 6px; font-size: 11px; font-weight: 500; color: var(--warning); border: 1px dashed var(--warning); border-radius: 10px; padding: 0 6px; }
.cpu-badge {
  display: inline-block;
  padding: 0 6px;
  border: 1px solid var(--border);
  border-radius: 3px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: .03em;
}
</style>
