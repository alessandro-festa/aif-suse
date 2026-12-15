<script setup lang="ts">
// One factory, as its Factory Admin sees it: tenants (create, access codes, suspend, delete,
// cap tracking), usage (daily tokens, by tenant / model / key), keys and offerings.
import { computed, getCurrentInstance, onMounted, reactive, ref, watch } from 'vue';
import { Banner } from '@components/Banner';
import { BadgeState } from '@components/BadgeState';
import { LabeledInput } from '@components/Form/LabeledInput';
import LabeledSelect from '@shell/components/form/LabeledSelect';
import AppModal from '@shell/components/AppModal';
import Loading from '@shell/components/Loading';
import StackedBars from '../components/StackedBars.vue';
import CapMeter from '../components/CapMeter.vue';
import SecretOnce from '../components/SecretOnce.vue';
import {
  TIERS, TENANT_NAME_RE, listFactories, loadFactoryData, createTenant, rotateAccessCode, setTenantBlocked,
  deleteTenant, revokeKey, setTenantOfferings, unpublishOffering,
  type Factory, type FactoryData, type TenantRow, type ApiKey, type Slice, type Offering, type Rate,
} from '../services/token-factory';
import {
  fmtAgo, fmtDate, fmtInt, fmtMoney, fmtPrice, fmtTokens, phaseColor, phaseIcon
} from '../utils/format';
import { BLANK_CLUSTER, PAGES, routeName } from '../config';

const vm = getCurrentInstance()!.proxy as any;
const store = vm.$store;

type TabId = 'tenants' | 'usage' | 'keys' | 'models';
const TABS: { id: TabId; label: string }[] = [
  { id: 'tenants', label: 'Tenants' }, { id: 'usage', label: 'Usage' }, { id: 'keys', label: 'API keys' }, { id: 'models', label: 'Offerings' },
];

const factory = ref<Factory | null>(null);
const data = ref<FactoryData | null>(null);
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
    data.value = await loadFactoryData(store, factory.value, days.value);
  } catch (e: any) {
    error.value = errMsg(e, 'Cannot load factory data');
  } finally {
    loading.value = false;
    refreshing.value = false;
  }
}

watch(days, () => load());
onMounted(() => load(true));

const tenantById = computed(() => new Map((data.value?.tenants || []).map(t => [t.id, t])));
const selectedTenant = computed(() => (selected.value ? tenantById.value.get(selected.value) || null : null));
const keysOf = (teamId: string) => (data.value?.keys || []).filter(k => k.teamId === teamId);
const maxSlice = (s: Slice[]) => Math.max(1, ...s.map(x => x.totalTokens));
const tierOf = (name: string) => TIERS.find(t => t.name === name);

// ---------- create tenant ----------
const create = reactive({
  show: false, busy: false, error: '', code: '', portalName: '',
  form: { name: '', displayName: '', contact: '', defaultTier: 'standard', cap: '1000000', budget: '' },
});
const tierOptions = TIERS.map(t => ({ label: `${ t.name } · ${ t.rpm } req/min, ${ fmtInt(t.tpm) } tok/min`, value: t.name }));
const nameValid = computed(() => TENANT_NAME_RE.test(create.form.name));

function openCreate() {
  Object.assign(create, { show: true, busy: false, error: '', code: '', portalName: '' });
  Object.assign(create.form, { name: '', displayName: '', contact: '', defaultTier: 'standard', cap: '1000000', budget: '' });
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

const priceOk = (v: string) => v.trim() === '' || (Number.isFinite(Number(v)) && Number(v) >= 0);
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
type Action = { kind: 'rotate' | 'suspend' | 'resume' | 'delete' | 'revoke' | 'unpublish'; tenant?: TenantRow; key?: ApiKey; offering?: Offering };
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
  case 'unpublish': return { title: 'Unpublish offering', body: `Removes “${ a.offering?.id }” from this factory now. Tenants calling it get an error; their keys keep working for other offerings. The catalog entry is kept.`, button: 'Unpublish', danger: true };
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
            <span>Cluster <b>{{ factory.cluster }}</b></span>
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
                    <div
                      v-if="Object.keys(t.rates).length || t.allowedModels.length"
                      class="text-muted small"
                    >
                      {{ [Object.keys(t.rates).length ? 'custom rates' : '', t.allowedModels.length ? `${ t.allowedModels.length } offering(s)` : ''].filter(Boolean).join(' · ') }}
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
                            <td><code>{{ o.id }}</code></td>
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
                <tr
                  v-for="s in data.usage.byModel"
                  :key="s.id"
                >
                  <td class="lbl">
                    {{ s.label }}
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
              </table>
            </div>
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
                </td><td><code>{{ o.id }}</code></td><td>{{ o.engine || '—' }}</td>
                <td class="num">
                  {{ fmtPrice(o.inputPerM) }}
                </td><td class="num">
                  {{ fmtPrice(o.outputPerM) }}
                </td>
                <td class="text-muted small">
                  {{ o.dbModel ? 'Published from the catalog' : 'Blueprint values' }}
                </td>
                <td class="num">
                  <button
                    v-if="o.dbModel"
                    class="btn btn-sm role-link danger"
                    type="button"
                    @click="ask({ kind: 'unpublish', offering: o })"
                  >
                    Unpublish
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
          <p class="text-muted small mt-10">
            Tier limits: <span
              v-for="t in TIERS"
              :key="t.name"
              class="mr-10"
            ><b>{{ t.name }}</b> {{ t.rpm }} req/min · {{ fmtInt(t.tpm) }} tok/min</span>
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
.rates-head { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; }
.rates-head h4 { margin: 0; }
.all-toggle { display: inline-flex; gap: 6px; align-items: center; font-size: 13px; cursor: pointer; }
.all-toggle input, .rates input[type=checkbox] { width: auto; }
.rates input.price { width: 96px; height: 30px; padding: 4px 8px; text-align: right; }
.rates input.price.invalid { border-color: var(--error); }
.rates-foot { display: flex; align-items: center; gap: 12px; justify-content: flex-end; margin-top: 8px; }
.rates-foot .text-muted { flex: 1; }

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
.modal-body { padding: 20px 24px; }
.modal-body h3 { margin-bottom: 12px; }
.form { display: flex; flex-direction: column; gap: 26px; margin: 10px 0 6px; }
.phase { font-size: 13px; }
.row2 { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.modal-buttons { display: flex; justify-content: flex-end; gap: 10px; margin-top: 32px; }
</style>
