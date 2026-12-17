// Token Factory admin data layer (alpha).
//
// A factory is an AIWorkload of the `tf-factory` Blueprint (github.com/alessandro-festa/aif-tf).
// Its business data (tenants, keys, usage, offerings) lives in the factory's LiteLLM. The
// UI reaches LiteLLM through Rancher's authenticated service proxy and authenticates
// with the factory master key, read from Secret `tf-credentials` with the logged-in
// user's own permissions. Only users who can read that Secret see tenant data. The
// key is cached in memory for the page session only.
//
// A tenant is a LiteLLM team whose metadata carries {"tf": {"tenant": true, ...}}, the
// same contract tf-api and the tenant portal use (aif-tf docs/prd/PRD-05, ADR-0003).
// M3 replaces this direct access with the operator's /api/v1/tokenfactory/proxy and
// moves these pages into aif-ui behind Settings → Modules.
import { allClusterIds } from './clusters';
import type { AIWorkload } from '../types/aiworkload';
import { entryVendor, entryTitle, VENDOR_LABEL } from './packs';

interface Dispatchable { dispatch(action: string, payload?: any): Promise<any>; }

export const TF_FACTORY_BLUEPRINT = 'tf-factory';
/** tf-factory version for new factories (0.2.0: routed-model metering hook for the semantic router). */
export const TF_FACTORY_VERSION = '0.2.0';
export const TF_CATALOG_LABEL = 'token-factory.suse.com/catalog';
const LITELLM_SERVICE = 'http:litellm:4000';
const CREDENTIALS_SECRET = 'tf-credentials';
export const REQUEST_TIMEOUT = 20000;

// ---------- types ----------

/**
 * A tier is a tenant's plan: the rate limits of each of its keys (RPM/TPM, enforced by the
 * gateway) and the tenant's monthly token cap and budget. Tiers are per factory, kept in the
 * ConfigMap tf-tiers (data["tiers.json"]) in the factory namespace; tf-api reads the same file.
 */
export interface Tier {
  name:            string;
  rpm:             number;
  tpm:             number;
  /** Tokens per calendar month for the tenant; 0 = no cap. */
  monthlyTokenCap: number;
  /** USD per month, enforced by the gateway as the team budget; null = none. */
  monthlyBudget:   number | null;
  priorityClass:   string;
}

// Defaults for a new factory, identical to tf-api internal/tenant.DefaultTiers.
export const TIERS: Tier[] = [
  { name: 'batch', rpm: 10, tpm: 200000, monthlyTokenCap: 50_000_000, monthlyBudget: null, priorityClass: 'tf-batch' },
  { name: 'standard', rpm: 30, tpm: 50000, monthlyTokenCap: 100_000_000, monthlyBudget: null, priorityClass: 'tf-standard' },
  { name: 'interactive', rpm: 60, tpm: 100000, monthlyTokenCap: 250_000_000, monthlyBudget: null, priorityClass: 'tf-interactive' },
];

export const TIERS_CONFIGMAP = 'tf-tiers';
export const TIER_NAME_RE = /^[a-z0-9]([-a-z0-9]{0,22}[a-z0-9])?$/;
const PRIORITY_CLASSES = ['tf-interactive', 'tf-standard', 'tf-batch'];

/** Parses tiers.json; invalid entries are dropped, an empty or broken list gives the defaults. */
export function parseTiers(raw: unknown): Tier[] {
  let list: any[] = [];

  try {
    list = typeof raw === 'string' ? JSON.parse(raw) : Array.isArray(raw) ? raw : [];
  } catch {
    list = [];
  }
  const seen = new Set<string>();
  const out: Tier[] = [];

  for (const t of Array.isArray(list) ? list : []) {
    const name = String(t?.name || '');
    const rpm = Math.floor(Number(t?.rpm)), tpm = Math.floor(Number(t?.tpm));

    if (!TIER_NAME_RE.test(name) || seen.has(name) || !(rpm > 0) || !(tpm > 0)) continue;
    seen.add(name);
    const cap = Math.max(0, Math.floor(Number(t?.monthlyTokenCap) || 0));
    const budget = Number(t?.monthlyBudget);

    out.push({
      name, rpm, tpm, monthlyTokenCap: cap, monthlyBudget: budget > 0 ? budget : null,
      priorityClass: PRIORITY_CLASSES.includes(t?.priorityClass) ? t.priorityClass : 'tf-standard',
    });
  }

  return out.length ? out : TIERS.map(t => ({ ...t }));
}

/** Tiers ordered from the smallest plan to the largest (by monthly cap; no cap = largest). */
export function sortTiers(tiers: Tier[]): Tier[] {
  const size = (t: Tier) => (t.monthlyTokenCap > 0 ? t.monthlyTokenCap : Number.MAX_SAFE_INTEGER);

  return [...tiers].sort((a, b) => size(a) - size(b) || a.tpm - b.tpm || a.name.localeCompare(b.name));
}

export interface Factory {
  name:        string;
  namespace:   string;
  cluster:     string;
  displayName: string;
  phase:       string;
  version:     string;
  endpoint:    string;
  workload:    AIWorkload;
}

export interface Totals {
  promptTokens:     number;
  completionTokens: number;
  totalTokens:      number;
  requests:         number;
  failedRequests:   number;
  spend:            number;
}

export interface Day extends Totals { date: string }
export interface Slice extends Totals { id: string; label: string }

export interface Tenant {
  id:              string;
  name:            string;
  displayName:     string;
  contact:         string;
  defaultTier:     string;
  monthlyTokenCap: number;
  monthlyBudget:   number | null;
  blocked:         boolean;
  createdAt:       string;
  spend:           number;
  hasAccessCode:   boolean;
  /** Offerings the tenant may call (LiteLLM team `models`); empty = all offerings. */
  allowedModels:   string[];
  /** Tenant rate card: per-offering price overrides, USD per 1M tokens (metadata.tf.rates). */
  rates:           Record<string, Rate>;
}

export interface Rate { inputPerM: number; outputPerM: number }

export interface TenantRow extends Tenant {
  window:     Totals;   // selected window
  monthToDate: number;  // tokens since the 1st (UTC), for the cap
  projected:  number;   // month-to-date extrapolated to month end
  keyCount:   number;
}

export interface ApiKey {
  token:      string;   // hashed id, never the plaintext
  alias:      string;
  keyName:    string;   // masked, e.g. sk-...abcd
  teamId:     string;
  tier:       string;
  rpm:        number | null;
  tpm:        number | null;
  spend:      number;
  createdAt:  string;
  lastActive: string | null;
  expires:    string | null;
  blocked:    boolean;
  /** Showback in the selected window, at the tenant's rate card. */
  windowSpend: number;
}

export interface Offering {
  id:          string;
  displayName: string;
  engine:      string;
  inputPerM:   number;
  outputPerM:  number;
  upstream:    string;
  apiBase:     string;
  /** LiteLLM deployment id; needed to unpublish. */
  modelId:     string;
  /** Added at runtime (Publish); offerings from the Blueprint values cannot be removed here. */
  dbModel:     boolean;
  catalogRef:  string;
  /** Dedicated offering: the team id it serves (model_info.tf_tenant; the gateway hook refuses other keys). '' = shared. */
  dedicatedTo: string;
}

export interface FactoryUsage {
  from:     string;
  to:       string;
  totals:   Totals;
  daily:    Day[];
  byModel:  Slice[];
  byTenant: Slice[];
  byKey:    Slice[];
}

export interface FactoryData {
  tenants:   TenantRow[];
  usage:     FactoryUsage;
  keys:      ApiKey[];
  offerings: Offering[];
  /** LiteLLM teams that are not Token Factory tenants (shown for completeness). */
  otherTeams: number;
}

// ---------- factories ----------

function ingressHost(w: AIWorkload): string {
  const cv = (w.spec.componentValues || []).find(c => c.componentName === 'litellm');
  const host = cv?.values?.ingress?.enabled ? cv.values.ingress.hosts?.[0]?.host : '';

  return typeof host === 'string' ? host : '';
}

/** A factory created in the last 10 minutes that is not Running yet is still deploying, not Degraded. */
function displayPhase(w: AIWorkload): string {
  const phase = w.status?.phase || 'Pending';
  const created = Date.parse((w.metadata as any)?.creationTimestamp || '');

  if (phase !== 'Running' && phase !== 'Failed' && (!created || Date.now() - created < 10 * 60000)) return 'Deploying';

  return phase;
}

export function toFactory(w: AIWorkload): Factory {
  const host = ingressHost(w);

  return {
    name:        w.metadata.name,
    namespace:   w.spec.targetNamespace || w.metadata.namespace,
    cluster:     w.spec.targetClusters?.[0] || 'local',
    // The default displayName is the Blueprint's; the workload name is more telling then.
    displayName: w.spec.displayName && w.spec.displayName !== w.spec.source.blueprint?.name ? w.spec.displayName : w.metadata.name,
    phase:       displayPhase(w),
    version:     w.spec.source.blueprint?.version || '',
    endpoint:    host ? `http://${ host }/v1` : '',
    workload:    w,
  };
}

/** AIWorkloads live in the management cluster; read them with the user's own RBAC. */
export async function listFactories(store: Dispatchable): Promise<Factory[]> {
  const res = await store.dispatch('rancher/request', {
    url:     '/k8s/clusters/local/apis/ai-factory.suse.com/v1alpha1/aiworkloads',
    timeout: REQUEST_TIMEOUT,
  });
  const items: AIWorkload[] = Array.isArray(res?.items) ? res.items : [];

  return items
    .filter(w => w.spec?.source?.sourceType === 'Blueprint' && w.spec.source.blueprint?.name === TF_FACTORY_BLUEPRINT)
    .map(toFactory)
    .sort((a, b) => a.name.localeCompare(b.name));
}

// ---------- transport ----------

const keyCache = new Map<string, Promise<string>>();

export function k8sBase(cluster: string): string {
  return `/k8s/clusters/${ encodeURIComponent(cluster || 'local') }`;
}

/** Reads the factory master key with the current user's permissions. Memory only. */
function masterKey(store: Dispatchable, f: Pick<Factory, 'cluster' | 'namespace'>): Promise<string> {
  const id = `${ f.cluster }/${ f.namespace }`;
  let p = keyCache.get(id);

  if (!p) {
    p = store.dispatch('rancher/request', {
      url:     `${ k8sBase(f.cluster) }/api/v1/namespaces/${ encodeURIComponent(f.namespace) }/secrets/${ CREDENTIALS_SECRET }`,
      timeout: REQUEST_TIMEOUT,
    }).then((s: any) => {
      const b64 = s?.data?.PROXY_MASTER_KEY;

      if (!b64) throw new Error(`Secret ${ f.namespace }/${ CREDENTIALS_SECRET } has no PROXY_MASTER_KEY`);

      return atob(b64);
    });
    p.catch(() => keyCache.delete(id));
    keyCache.set(id, p);
  }

  return p;
}

export function forgetFactoryCredentials(): void {
  keyCache.clear();
}

export async function litellm(
  store: Dispatchable, f: Pick<Factory, 'cluster' | 'namespace'>, path: string,
  opts: { method?: string; query?: Record<string, string>; body?: unknown; timeout?: number } = {},
): Promise<any> {
  const key = await masterKey(store, f);
  const qs = opts.query ? `?${ new URLSearchParams(opts.query).toString() }` : '';
  const method = opts.method || 'GET';
  const req: Record<string, any> = {
    url:     `${ k8sBase(f.cluster) }/api/v1/namespaces/${ encodeURIComponent(f.namespace) }/services/${ LITELLM_SERVICE }/proxy${ path }${ qs }`,
    method,
    timeout: opts.timeout || REQUEST_TIMEOUT,
    // Rancher consumes Authorization; LiteLLM also accepts this header.
    headers: { Accept: 'application/json', 'x-litellm-api-key': key, ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }) },
  };

  if (method !== 'GET') req.data = opts.body ?? {};

  return store.dispatch('rancher/request', req);
}

// ---------- tenants ----------

function tfMeta(team: any): Record<string, any> | null {
  const tf = team?.metadata?.tf;

  return tf && typeof tf === 'object' && tf.tenant === true ? tf : null;
}

function toTenant(team: any): Tenant {
  const tf = tfMeta(team) || {};

  return {
    id:              team.team_id,
    name:            team.team_alias || team.team_id,
    displayName:     tf.displayName || team.team_alias || team.team_id,
    contact:         tf.contact || '',
    defaultTier:     tf.defaultTier || 'standard',
    monthlyTokenCap: Number(tf.monthlyTokenCap) || 0,
    monthlyBudget:   typeof team.max_budget === 'number' ? team.max_budget : null,
    blocked:         !!team.blocked,
    createdAt:       team.created_at || '',
    spend:           Number(team.spend) || 0,
    hasAccessCode:   !!tf.accessCodeSha256,
    allowedModels:   Array.isArray(team.models) ? team.models.filter((m: unknown) => typeof m === 'string' && m !== 'all-proxy-models') : [],
    rates:           normRates(tf.rates),
  };
}

function normRates(v: unknown): Record<string, Rate> {
  const out: Record<string, Rate> = {};

  if (v && typeof v === 'object') {
    for (const [k, r] of Object.entries<any>(v)) {
      const i = Number(r?.inputPerM), o = Number(r?.outputPerM);

      if (Number.isFinite(i) && Number.isFinite(o) && i >= 0 && o >= 0) out[k] = { inputPerM: i, outputPerM: o };
    }
  }

  return out;
}

/**
 * Sets which offerings a tenant may call and its rate card. `allowed` null or empty = all
 * offerings. Rates are showback prices; LiteLLM keeps metering at list price.
 */
export async function setTenantOfferings(
  store: Dispatchable, f: Factory, teamId: string, allowed: string[] | null, rates: Record<string, Rate>,
): Promise<void> {
  const info = await litellm(store, f, '/team/info', { query: { team_id: teamId } });
  const team = info?.team_info;
  const tf = tfMeta(team);

  if (!tf) throw new Error('Not a Token Factory tenant');
  const clean = normRates(rates);

  if (Object.keys(clean).length) tf.rates = clean;
  else delete tf.rates;
  await litellm(store, f, '/team/update', { method: 'POST', body: { team_id: teamId, models: allowed?.length ? allowed : [], metadata: team.metadata } });
}

export const TENANT_NAME_RE = /^[a-z0-9]([-a-z0-9]{0,38}[a-z0-9])?$/;

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** Same format as tf-api: tfa-XXXXX-XXXXX-XXXXX-XXXXX (100 bits, RFC 4648 base32). */
export function newAccessCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(13));
  let bits = 0, value = 0, out = '';

  for (const b of bytes) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  const s = out.slice(0, 20);

  return `tfa-${ s.slice(0, 5) }-${ s.slice(5, 10) }-${ s.slice(10, 15) }-${ s.slice(15, 20) }`;
}

/** hex(sha256(upper(trim(code)))), identical to tf-api tenant.HashAccessCode. */
export async function hashAccessCode(code: string): Promise<string> {
  const data = new TextEncoder().encode(code.trim().toUpperCase());
  const sum = await crypto.subtle.digest('SHA-256', data);

  return Array.from(new Uint8Array(sum), b => b.toString(16).padStart(2, '0')).join('');
}

export interface NewTenant {
  name:            string;
  displayName:     string;
  contact:         string;
  defaultTier:     string;
  monthlyTokenCap: number;
  monthlyBudget:   number | null;
}

export async function createTenant(store: Dispatchable, f: Factory, t: NewTenant): Promise<{ tenant: Tenant; accessCode: string }> {
  if (!TENANT_NAME_RE.test(t.name)) throw new Error('Name must be lowercase letters, digits and "-", up to 40 characters');
  const teams = await litellm(store, f, '/team/list');

  if ((Array.isArray(teams) ? teams : []).some((x: any) => x.team_alias === t.name && tfMeta(x))) {
    throw new Error(`Tenant ${ t.name } already exists`);
  }
  const accessCode = newAccessCode();
  const body: Record<string, any> = {
    team_alias: t.name,
    metadata:   {
      tf: {
        tenant:           true,
        displayName:      t.displayName || t.name,
        contact:          t.contact,
        defaultTier:      TIER_NAME_RE.test(t.defaultTier) ? t.defaultTier : 'standard',
        monthlyTokenCap:  Math.max(0, Math.floor(t.monthlyTokenCap || 0)),
        accessCodeSha256: await hashAccessCode(accessCode),
      },
    },
  };

  if (t.monthlyBudget && t.monthlyBudget > 0) {
    body.max_budget = t.monthlyBudget;
    body.budget_duration = '1mo';
  }
  const team = await litellm(store, f, '/team/new', { method: 'POST', body });

  return { tenant: toTenant(team), accessCode };
}

export async function rotateAccessCode(store: Dispatchable, f: Factory, teamId: string): Promise<string> {
  const info = await litellm(store, f, '/team/info', { query: { team_id: teamId } });
  const team = info?.team_info;
  const tf = tfMeta(team);

  if (!tf) throw new Error('Not a Token Factory tenant');
  const accessCode = newAccessCode();

  tf.accessCodeSha256 = await hashAccessCode(accessCode);
  await litellm(store, f, '/team/update', { method: 'POST', body: { team_id: teamId, metadata: team.metadata } });

  return accessCode;
}

export function setTenantBlocked(store: Dispatchable, f: Factory, teamId: string, blocked: boolean): Promise<unknown> {
  return litellm(store, f, blocked ? '/team/block' : '/team/unblock', { method: 'POST', body: { team_id: teamId } });
}

/** Deletes the tenant's team; LiteLLM deletes its keys with it. Spend logs are kept. */
export function deleteTenant(store: Dispatchable, f: Factory, teamId: string): Promise<unknown> {
  return litellm(store, f, '/team/delete', { method: 'POST', body: { team_ids: [teamId] } });
}

export function revokeKey(store: Dispatchable, f: Factory, token: string): Promise<unknown> {
  return litellm(store, f, '/key/delete', { method: 'POST', body: { keys: [token] } });
}

// ---------- tiers ----------

function tiersUrl(f: Pick<Factory, 'cluster' | 'namespace'>, named = true): string {
  return `${ k8sBase(f.cluster) }/api/v1/namespaces/${ encodeURIComponent(f.namespace) }/configmaps${ named ? `/${ TIERS_CONFIGMAP }` : '' }`;
}

/** The factory's tiers; the defaults when tf-tiers does not exist yet. */
export async function loadTiers(store: Dispatchable, f: Pick<Factory, 'cluster' | 'namespace'>): Promise<Tier[]> {
  try {
    const cm = await store.dispatch('rancher/request', { url: tiersUrl(f), timeout: REQUEST_TIMEOUT });

    return sortTiers(parseTiers(cm?.data?.['tiers.json']));
  } catch (e: any) {
    if ((e?._status || e?.status) === 404) return sortTiers(TIERS.map(t => ({ ...t })));
    throw e;
  }
}

export function tiersConfigMap(tiers: Tier[], factoryName?: string): Record<string, any> {
  return {
    apiVersion: 'v1',
    kind:       'ConfigMap',
    metadata:   { name: TIERS_CONFIGMAP, labels: { 'token-factory.suse.com/tiers': 'true', ...(factoryName ? { 'token-factory.suse.com/factory': factoryName } : {}) } },
    data:       { 'tiers.json': JSON.stringify(sortTiers(tiers), null, 1) },
  };
}

/** Writes the factory's tiers (creates tf-tiers on first save). */
export async function saveTiers(store: Dispatchable, f: Pick<Factory, 'cluster' | 'namespace' | 'name'>, tiers: Tier[]): Promise<void> {
  const json = { 'Content-Type': 'application/json', Accept: 'application/json' };
  const body = tiersConfigMap(tiers, f.name);

  try {
    const cur = await store.dispatch('rancher/request', { url: tiersUrl(f), timeout: REQUEST_TIMEOUT });

    body.metadata = { ...cur.metadata, labels: { ...(cur.metadata?.labels || {}), ...body.metadata.labels } };
    await store.dispatch('rancher/request', { url: tiersUrl(f), method: 'PUT', headers: json, data: body, timeout: REQUEST_TIMEOUT });
  } catch (e: any) {
    if ((e?._status || e?.status) !== 404) throw e;
    await store.dispatch('rancher/request', { url: tiersUrl(f, false), method: 'POST', headers: json, data: body, timeout: REQUEST_TIMEOUT });
  }
}

export interface TierChange {
  tier:            Tier;
  monthlyTokenCap: number;
  monthlyBudget:   number | null;
  /** Also give the tenant's existing keys the tier's RPM/TPM. */
  applyToKeys:     boolean;
}

/**
 * Moves a tenant to another tier: default tier, monthly cap and budget on the team; optionally
 * the tier's rate limits on each of its keys. Returns how many keys were updated.
 */
export async function changeTenantTier(store: Dispatchable, f: Factory, teamId: string, c: TierChange): Promise<number> {
  const info = await litellm(store, f, '/team/info', { query: { team_id: teamId } });
  const team = info?.team_info;
  const tf = tfMeta(team);

  if (!tf) throw new Error('Not a Token Factory tenant');
  tf.defaultTier = c.tier.name;
  tf.monthlyTokenCap = Math.max(0, Math.floor(c.monthlyTokenCap || 0));
  const body: Record<string, any> = { team_id: teamId, metadata: team.metadata, max_budget: c.monthlyBudget && c.monthlyBudget > 0 ? c.monthlyBudget : null };

  if (body.max_budget) body.budget_duration = '1mo';
  await litellm(store, f, '/team/update', { method: 'POST', body });
  if (!c.applyToKeys) return 0;
  const keys = (await listKeys(store, f)).filter(k => k.teamId === teamId);

  for (const k of keys) {
    const ki = await litellm(store, f, '/key/info', { query: { key: k.token } });
    const metadata = { ...(ki?.info?.metadata || {}), tf_tier: c.tier.name };

    await litellm(store, f, '/key/update', { method: 'POST', body: { key: k.token, rpm_limit: c.tier.rpm, tpm_limit: c.tier.tpm, metadata } });
  }

  return keys.length;
}

// ---------- usage ----------

const emptyTotals = (): Totals => ({ promptTokens: 0, completionTokens: 0, totalTokens: 0, requests: 0, failedRequests: 0, spend: 0 });

function add(t: Totals, m: any): void {
  if (!m) return;
  t.promptTokens += Number(m.prompt_tokens) || 0;
  t.completionTokens += Number(m.completion_tokens) || 0;
  t.totalTokens += Number(m.total_tokens) || 0;
  t.requests += Number(m.api_requests) || 0;
  t.failedRequests += Number(m.failed_requests) || 0;
  t.spend += Number(m.spend) || 0;
}

const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/** Cost of a metrics bucket at a rate (USD per 1M tokens), or LiteLLM's list-price spend. */
export function ratedCost(m: any, r?: Rate): number {
  if (!r) return Number(m?.spend) || 0;

  return ((Number(m?.prompt_tokens) || 0) * r.inputPerM + (Number(m?.completion_tokens) || 0) * r.outputPerM) / 1e6;
}

function utcToday(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

function addDays(d: Date, n: number): Date {
  return new Date(d.getTime() + n * 86400000);
}

function sortedSlices(m: Map<string, Slice>): Slice[] {
  return [...m.values()]
    .filter(s => s.totalTokens > 0 || s.requests > 0)
    .sort((a, b) => b.totalTokens - a.totalTokens || a.id.localeCompare(b.id));
}

function slice(m: Map<string, Slice>, id: string, label: string): Slice {
  let s = m.get(id);

  if (!s) { s = { id, label, ...emptyTotals() }; m.set(id, s); }

  return s;
}

async function teamActivity(store: Dispatchable, f: Factory, from: string, to: string, teamIds?: string[]): Promise<any[]> {
  const query: Record<string, string> = { start_date: from, end_date: to, page_size: '1000' };

  if (teamIds?.length) query.team_ids = teamIds.join(',');
  const res = await litellm(store, f, '/team/daily/activity', { query });

  return Array.isArray(res?.results) ? res.results : [];
}

async function listKeys(store: Dispatchable, f: Factory): Promise<ApiKey[]> {
  const out: ApiKey[] = [];

  for (let page = 1; page <= 50; page++) {
    const res = await litellm(store, f, '/key/list', { query: { return_full_object: 'true', size: '100', page: String(page) } });
    const keys: any[] = Array.isArray(res?.keys) ? res.keys : [];

    for (const k of keys) {
      out.push({
        token:      k.token,
        alias:      k.key_alias || '',
        keyName:    k.key_name || '',
        teamId:     k.team_id || '',
        tier:       k.metadata?.tf_tier || '',
        rpm:        k.rpm_limit ?? null,
        tpm:        k.tpm_limit ?? null,
        spend:      Number(k.spend) || 0,
        createdAt:  k.created_at || '',
        lastActive: k.last_active || null,
        expires:    k.expires || null,
        blocked:    !!k.blocked,
        windowSpend: 0,
      });
    }
    if (keys.length < 100) break;
  }

  return out;
}

const perMillion = (perToken: unknown): number => Math.round((Number(perToken) || 0) * 1e12) / 1e6;

export async function listOfferings(store: Dispatchable, f: Factory): Promise<Offering[]> {
  const res = await litellm(store, f, '/model/info');
  const data: any[] = Array.isArray(res?.data) ? res.data : [];

  return data.map((m) => {
    const p = m.litellm_params || {};
    const info = m.model_info || {};

    return {
      id:          m.model_name,
      displayName: info.display_name || m.model_name,
      engine:      info.engine || '',
      inputPerM:   perMillion(p.input_cost_per_token ?? info.input_cost_per_token),
      outputPerM:  perMillion(p.output_cost_per_token ?? info.output_cost_per_token),
      upstream:    typeof p.model === 'string' ? p.model : '',
      apiBase:     typeof p.api_base === 'string' ? p.api_base : '',
      modelId:     info.id || '',
      dbModel:     info.db_model === true,
      catalogRef:  typeof info.tf_catalog === 'string' ? info.tf_catalog : '',
      dedicatedTo: typeof info.tf_tenant === 'string' ? info.tf_tenant : '',
    };
  });
}

/**
 * Everything the factory detail page needs, in four LiteLLM calls: teams, daily
 * activity (one call; `breakdown.entities` is per team), keys and offerings.
 */
export async function loadFactoryData(store: Dispatchable, f: Factory, days = 30, now = new Date()): Promise<FactoryData> {
  const to = utcToday(now);
  const from = addDays(to, -(days - 1));
  const monthStart = new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), 1));
  const fetchFrom = monthStart < from ? monthStart : from;

  const [teams, activity, keys, offerings] = await Promise.all([
    litellm(store, f, '/team/list'),
    teamActivity(store, f, isoDay(fetchFrom), isoDay(to)),
    listKeys(store, f),
    listOfferings(store, f),
  ]);

  const allTeams: any[] = Array.isArray(teams) ? teams : [];
  const tenants = allTeams.filter(tfMeta).map(toTenant);
  const tenantIds = new Set(tenants.map(t => t.id));
  const fromS = isoDay(from), monthS = isoDay(monthStart);

  const daily: Day[] = [];

  for (let d = from; d <= to; d = addDays(d, 1)) daily.push({ date: isoDay(d), ...emptyTotals() });
  const byDate = new Map(daily.map(d => [d.date, d]));
  const totals = emptyTotals();
  const models = new Map<string, Slice>(), byTenant = new Map<string, Slice>(), byKey = new Map<string, Slice>();
  const windowByTeam = new Map<string, Totals>(), mtdByTeam = new Map<string, number>();
  const label = new Map(tenants.map(t => [t.id, t.displayName]));

  for (const day of activity) {
    const ents = day.breakdown?.entities || {};

    if (day.date >= monthS) {
      for (const [id, e] of Object.entries<any>(ents)) {
        mtdByTeam.set(id, (mtdByTeam.get(id) || 0) + (Number(e?.metrics?.total_tokens) || 0));
      }
    }
    if (day.date < fromS) continue;
    const point = byDate.get(day.date);

    if (point) add(point, day.metrics);
    add(totals, day.metrics);
    for (const [m, b] of Object.entries<any>(day.breakdown?.model_groups || {})) add(slice(models, m, m), b?.metrics);
    for (const [id, e] of Object.entries<any>(ents)) {
      const tenant = tenantIds.has(id);

      add(slice(byTenant, tenant ? id : 'other', tenant ? label.get(id) || id : 'Not a tenant'), e?.metrics);
      if (tenant) {
        const w = windowByTeam.get(id) || emptyTotals();

        add(w, e?.metrics);
        windowByTeam.set(id, w);
      }
    }
    for (const [k, b] of Object.entries<any>(day.breakdown?.api_keys || {})) {
      add(slice(byKey, k, b?.metadata?.key_alias || `${ k.slice(0, 8) }…`), b?.metrics);
    }
  }

  // Rate card: re-price the overridden offerings of tenants that have rates. One activity
  // call per such tenant gives its tokens per day, per offering and per key.
  const rated = tenants.filter(t => Object.keys(t.rates).length);
  const perTenant = await Promise.all(rated.map(t => teamActivity(store, f, fromS, isoDay(to), [t.id]).then(a => ({ t, a }))));

  for (const { t, a } of perTenant) {
    for (const day of a) {
      if (day.date < fromS) continue;
      for (const [m, b] of Object.entries<any>(day.breakdown?.model_groups || {})) {
        const r = t.rates[m];

        if (!r) continue;
        const delta = ratedCost(b?.metrics, r) - ratedCost(b?.metrics);
        const point = byDate.get(day.date);

        if (point) point.spend += delta;
        totals.spend += delta;
        slice(models, m, m).spend += delta;
        slice(byTenant, t.id, t.displayName).spend += delta;
        const w = windowByTeam.get(t.id) || emptyTotals();

        w.spend += delta;
        windowByTeam.set(t.id, w);
        for (const [k, kb] of Object.entries<any>(b?.api_key_breakdown || {})) {
          slice(byKey, k, kb?.metadata?.key_alias || `${ k.slice(0, 8) }…`).spend += ratedCost(kb?.metrics, r) - ratedCost(kb?.metrics);
        }
      }
    }
  }
  for (const k of keys) k.windowSpend = byKey.get(k.token)?.spend || 0;

  const dayOfMonth = to.getUTCDate();
  const daysInMonth = new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth() + 1, 0)).getUTCDate();
  const keyCount = new Map<string, number>();

  for (const k of keys) keyCount.set(k.teamId, (keyCount.get(k.teamId) || 0) + 1);

  const rows: TenantRow[] = tenants.map((t) => {
    const mtd = mtdByTeam.get(t.id) || 0;

    return {
      ...t,
      window:      windowByTeam.get(t.id) || emptyTotals(),
      monthToDate: mtd,
      projected:   Math.round((mtd / dayOfMonth) * daysInMonth),
      keyCount:    keyCount.get(t.id) || 0,
    };
  }).sort((a, b) => b.window.totalTokens - a.window.totalTokens || a.name.localeCompare(b.name));

  return {
    tenants:    rows,
    usage:      { from: fromS, to: isoDay(to), totals, daily, byModel: sortedSlices(models), byTenant: sortedSlices(byTenant), byKey: sortedSlices(byKey) },
    keys:       keys.filter(k => tenantIds.has(k.teamId)),
    offerings,
    otherTeams: allTeams.length - tenants.length,
  };
}

/** Light summary for the factories list: tenants and window totals (two calls). */
/** Summary for the factories list: tenants and window totals, at tenant rates (same numbers as the detail page). */
export async function loadFactorySummary(store: Dispatchable, f: Factory, days = 30): Promise<{ tenants: number; totals: Totals; daily: Day[] }> {
  const d = await loadFactoryData(store, f, days);

  return { tenants: d.tenants.length, totals: d.usage.totals, daily: d.usage.daily };
}

// ---------- platform catalog ----------

/**
 * Engine values of catalog entries. NVIDIA: nim-pool, dynamo, vllm. AMD: aim-pool (AIMs registered as a shared
 * pool), aim (one AIM), vllm-rocm, sglang-rocm, ollama-rocm. Vendor-neutral: vllm-sr (the semantic router, offering "auto").
 */
export type CatalogEngine = 'nim-pool' | 'dynamo' | 'vllm' | 'aim-pool' | 'aim' | 'vllm-rocm' | 'sglang-rocm' | 'ollama-rocm' | 'vllm-sr' | 'other';

export const ENGINE_LABELS: Record<string, string> = {
  'nim-pool':    'NIM pool',
  dynamo:        'Dynamo',
  vllm:          'vLLM',
  'aim-pool':    'AIM pool',
  aim:           'AIM',
  'vllm-rocm':   'vLLM (ROCm)',
  'sglang-rocm': 'SGLang (ROCm)',
  'ollama-rocm': 'Ollama (ROCm)',
  'vllm-sr':     'vLLM Semantic Router',
};

export interface CatalogEntry {
  cluster:   string;
  namespace: string;
  name:      string;
  /** ConfigMap data: name, displayName, engine, servedModel, apiBase, vendor (model publisher in alpha entries), accelerator… */
  data:      Record<string, string>;
  labels:    Record<string, string>;
  /** Accelerator vendor (pack id: nvidia, amd); '' for vendor-neutral engines (vllm-sr). See entryVendor. */
  vendor:    string;
  /** Created by a Blueprint (Fleet/Helm), not by the UI; cannot be unregistered here. */
  managed:   boolean;
}

function isManaged(meta: any): boolean {
  const l = meta?.labels || {}, a = meta?.annotations || {};

  return l['token-factory.suse.com/registered-by'] !== 'ui' &&
    !!(a['objectset.rio.cattle.io/hash'] || a['meta.helm.sh/release-name'] || l['app.kubernetes.io/managed-by'] || l['objectset.rio.cattle.io/hash']);
}

/** Engine offerings registered by tf-engine-* Blueprints (labelled ConfigMaps). */
export async function listPlatformCatalog(store: Dispatchable, clusters: string[]): Promise<CatalogEntry[]> {
  const sel = encodeURIComponent(`${ TF_CATALOG_LABEL }=platform`);
  const settled = await Promise.allSettled(clusters.map(async (c) => {
    const res = await store.dispatch('rancher/request', { url: `${ k8sBase(c) }/api/v1/configmaps?labelSelector=${ sel }`, timeout: REQUEST_TIMEOUT });

    return (res?.items || []).map((cm: any) => {
      const data = cm.data || {}, labels = cm.metadata?.labels || {};

      return {
        cluster: c, namespace: cm.metadata?.namespace, name: cm.metadata?.name, data, labels, vendor: entryVendor(data, labels), managed: isManaged(cm.metadata)
      };
    });
  }));

  return settled.flatMap(r => (r.status === 'fulfilled' ? r.value : []));
}

// ---------- catalog (Apps-style) ----------

export interface CatalogOffer {
  factory:    Factory;
  offeringId: string;
  inputPerM:  number;
  outputPerM: number;
  offering:   Offering;
}

export interface CatalogItem extends CatalogEntry {
  title:       string;
  /** Model publisher (data.vendor in alpha entries), not the accelerator vendor. */
  publisher:   string;
  description: string;
  offers:      CatalogOffer[];
  /** Factories whose offerings could not be read (no access or gateway down). */
  unknown:     number;
}

const AMD_PUBLISHER_ENGINES = new Set(['aim-pool', 'aim']);
const normUrl = (u: string) => u.trim().replace(/\/+$/, '').toLowerCase();

function describe(e: CatalogEntry): string {
  const d = e.data;

  if (d.description) return d.description;
  const engine = ({
    'nim-pool':    'an NVIDIA NIM in the shared engine pool',
    dynamo:        'NVIDIA Dynamo',
    'aim-pool':    'an AMD AIM in the shared engine pool',
    aim:           'an AMD Inference Microservice (AIM)',
    'vllm-rocm':   'vLLM on AMD ROCm',
    'sglang-rocm': 'SGLang on AMD ROCm',
    'ollama-rocm': 'Ollama on AMD ROCm',
  } as Record<string, string>)[d.engine] || d.engine || 'a shared engine';

  if (d.engine === 'vllm-sr') return 'Semantic router: picks the best model for each request (math, code and reasoning to the large model, chat to the small one). Factories publish it as the offering "auto".';
  const ctx = d.maxModelLen ? `, ${ Number(d.maxModelLen).toLocaleString('en') }-token context` : '';

  return `${ d.servedModel || d.name } served by ${ engine }${ ctx }. Factories publish it to their tenants as a priced, token-metered offering.`;
}

/** The catalog entry behind an offering: its tf_catalog reference, else the same engine endpoint. */
export function catalogEntryFor(o: Pick<Offering, 'catalogRef' | 'apiBase'>, entries: CatalogEntry[]): CatalogEntry | null {
  if (o.catalogRef) {
    const byRef = entries.find(e => (e.data.name || e.name) === o.catalogRef || e.name === o.catalogRef);

    if (byRef) return byRef;
  }
  const base = normUrl(o.apiBase || '');

  return (base && entries.find(e => normUrl(e.data.apiBase || '') === base)) || null;
}

/** Catalog entries with the factories that offer each one (matched on the upstream api_base). */
export async function loadCatalog(store: Dispatchable): Promise<{ items: CatalogItem[]; factories: Factory[] }> {
  const factories = await listFactories(store);
  // every cluster, not only factory clusters: engines on edge clusters serve factories elsewhere (TF-SR-035)
  const clusters = await allClusterIds(store, factories.map(f => f.cluster));
  const [entries, offerSets] = await Promise.all([
    listPlatformCatalog(store, clusters),
    Promise.all(factories.map(f => listOfferings(store, f).then(o => ({ f, o }), () => ({ f, o: null as Offering[] | null })))),
  ]);
  const unknown = offerSets.filter(x => !x.o).length;

  const items = entries.map((e) => {
    const base = normUrl(e.data.apiBase || '');
    const offers: CatalogOffer[] = [];

    for (const { f, o } of offerSets) {
      for (const off of o || []) {
        if (base && normUrl(off.apiBase) === base) offers.push({
          factory: f, offeringId: off.id, inputPerM: off.inputPerM, outputPerM: off.outputPerM, offering: off
        });
      }
    }

    return {
      ...e,
      title:       entryTitle(e.data, e.name),
      publisher:   e.data.vendor || (e.data.engine === 'nim-pool' || e.data.engine === 'dynamo' ? 'NVIDIA' : AMD_PUBLISHER_ENGINES.has(e.data.engine) ? 'AMD' : ''),
      description: describe(e),
      offers,
      unknown,
    };
  }).sort((a, b) => a.title.localeCompare(b.title));

  return { items, factories };
}

// ---------- tenants across factories ----------

export interface TenantAcross extends TenantRow { factory: Factory }

export async function loadAllTenants(store: Dispatchable, days = 30): Promise<{ tenants: TenantAcross[]; failed: Factory[] }> {
  const factories = await listFactories(store);
  const res = await Promise.all(factories.map(f => loadFactoryData(store, f, days).then(d => ({ f, d }), () => ({ f, d: null }))));

  return {
    tenants: res.flatMap(({ f, d }) => (d ? d.tenants.map(t => ({ ...t, factory: f })) : []))
      .sort((a, b) => b.window.totalTokens - a.window.totalTokens),
    failed: res.filter(r => !r.d).map(r => r.f),
  };
}

// ---------- publish offerings ----------

export const OFFERING_ID_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;

export interface PublishRequest {
  id:          string;
  displayName: string;
  engine:      string;
  apiBase:     string;
  servedModel: string;
  inputPerM:   number;
  outputPerM:  number;
  catalogRef:  string;
  /** Dedicated offering for one tenant (team id + alias); needs the tf-factory hook (0.2.0) to be enforced. */
  tenant?:     { id: string; alias: string };
}

/** Adds an offering to a factory at runtime (LiteLLM /model/new, stored in its database). */
export async function publishOffering(store: Dispatchable, f: Factory, r: PublishRequest): Promise<void> {
  if (!OFFERING_ID_RE.test(r.id)) throw new Error('Offering id: lowercase letters, digits, ".", "_" and "-", up to 63 characters');
  if (!r.apiBase || !r.servedModel) throw new Error('The catalog entry has no engine endpoint or served model');
  if (!(r.inputPerM >= 0 && r.outputPerM >= 0)) throw new Error('Prices must be zero or more');
  const existing = await listOfferings(store, f);

  if (existing.some(o => o.id === r.id)) throw new Error(`${ f.displayName } already has an offering named ${ r.id }`);
  await litellm(store, f, '/model/new', {
    method: 'POST',
    body:   {
      model_name:     r.id,
      litellm_params: {
        model:                 `openai/${ r.servedModel }`,
        api_base:              r.apiBase,
        api_key:               'none',
        input_cost_per_token:  r.inputPerM / 1e6,
        output_cost_per_token: r.outputPerM / 1e6,
      },
      model_info: {
        engine: r.engine, display_name: r.displayName || r.id, tf_catalog: r.catalogRef, ...(r.tenant ? { tf_tenant: r.tenant.id, tf_tenant_alias: r.tenant.alias } : {}),
      },
    },
  });
}

/** Removes a runtime-published offering. Keys keep working for other offerings. */
export async function unpublishOffering(store: Dispatchable, f: Factory, o: Offering): Promise<void> {
  if (!o.dbModel || !o.modelId) throw new Error('This offering comes from the factory Blueprint values; change it there');
  await litellm(store, f, '/model/delete', { method: 'POST', body: { id: o.modelId } });
}

export const AIF_API = '/k8s/clusters/local/apis/ai-factory.suse.com/v1alpha1';

/** The litellm `model_list` the factory runs now: its own override, else the Blueprint default. */
export function effectiveModelList(w: AIWorkload, blueprint: any): any[] {
  const own = (w.spec.componentValues || []).find(c => c.componentName === 'litellm')?.values?.proxy_config?.model_list;

  if (Array.isArray(own)) return own;
  const comp = (blueprint?.spec?.components || []).find((c: any) => c.chartName === 'litellm' || c.releaseName === 'litellm');

  return Array.isArray(comp?.values?.proxy_config?.model_list) ? comp.values.proxy_config.model_list : [];
}

/**
 * componentValues with `id` dropped from the litellm `model_list`. Helm replaces lists, so the
 * override carries the full remaining list; other litellm values (ingress, ...) are kept.
 */
export function componentValuesWithoutModel(w: AIWorkload, blueprint: any, id: string): NonNullable<AIWorkload['spec']['componentValues']> {
  const list = effectiveModelList(w, blueprint);

  if (!list.some((m: any) => m?.model_name === id)) throw new Error(`“${ id }” is not in the factory Blueprint values`);
  const cvs = [...(w.spec.componentValues || [])];
  const i = cvs.findIndex(c => c.componentName === 'litellm');
  const cur = i >= 0 ? cvs[i] : { componentName: 'litellm', values: {} };
  const values = { ...(cur.values || {}) };

  values.proxy_config = { ...(values.proxy_config || {}), model_list: list.filter((m: any) => m?.model_name !== id) };
  const next = { ...cur, values };

  if (i >= 0) cvs[i] = next; else cvs.push(next);

  return cvs;
}

/**
 * Removes an offering that comes from the factory Blueprint values (LiteLLM cannot delete config
 * models). Writes a `model_list` override into the factory AIWorkload; the gateway restarts (about 30 s).
 */
export async function removeBlueprintOffering(store: Dispatchable, f: Factory, o: Offering): Promise<void> {
  const { name, namespace } = f.workload.metadata;
  const url = `${ AIF_API }/namespaces/${ namespace }/aiworkloads/${ name }`;
  const w: AIWorkload = await store.dispatch('rancher/request', { url, timeout: REQUEST_TIMEOUT });
  const ref = w?.spec?.source?.blueprint;

  if (!ref) throw new Error('The factory is not deployed from a Blueprint');
  const bps = await store.dispatch('rancher/request', { url: `${ AIF_API }/blueprints`, timeout: REQUEST_TIMEOUT });
  const want = `${ ref.name }-${ ref.version.replace(/\./g, '-') }`;
  const bp = (bps?.items || []).find((b: any) => b.metadata?.name === want) ||
    (bps?.items || []).find((b: any) => b.spec?.version === ref.version && String(b.metadata?.name || '').startsWith(`${ ref.name }-`));

  if (!bp) throw new Error(`Blueprint ${ ref.name } ${ ref.version } not found`);
  await store.dispatch('rancher/request', {
    url,
    method:  'PATCH',
    headers: { 'Content-Type': 'application/merge-patch+json' },
    timeout: REQUEST_TIMEOUT,
    data:    { spec: { componentValues: componentValuesWithoutModel(w, bp, o.id) } },
  });
}

// ---------- register catalog entries ----------

export interface EngineCandidate {
  service:     string;
  apiBase:     string;
  servedModel: string;
  maxModelLen: number;
  running:     boolean;
  registered:  boolean;
}

/** Services in a namespace that answer the OpenAI /v1/models API (NIM, vLLM, Dynamo frontends). */
export async function discoverEngines(store: Dispatchable, cluster: string, namespace: string, registered: CatalogEntry[]): Promise<EngineCandidate[]> {
  const res = await store.dispatch('rancher/request', { url: `${ k8sBase(cluster) }/api/v1/namespaces/${ encodeURIComponent(namespace) }/services`, timeout: REQUEST_TIMEOUT });
  const svcs: any[] = (res?.items || []).filter((s: any) => s.spec?.clusterIP && s.spec.clusterIP !== 'None' && (s.spec.ports || []).some((p: any) => p.port === 8000));
  const known = new Set(registered.map(e => normUrl(e.data.apiBase || '')));

  return Promise.all(svcs.map(async (s) => {
    const name = s.metadata.name;
    const apiBase = `http://${ name }.${ namespace }.svc.cluster.local:8000/v1`;
    const out: EngineCandidate = { service: name, apiBase, servedModel: '', maxModelLen: 0, running: false, registered: known.has(normUrl(apiBase)) };

    try {
      const m = await store.dispatch('rancher/request', { url: `${ k8sBase(cluster) }/api/v1/namespaces/${ encodeURIComponent(namespace) }/services/http:${ name }:8000/proxy/v1/models`, timeout: 8000 });
      const first = m?.data?.[0];

      if (first?.id) Object.assign(out, { servedModel: first.id, maxModelLen: Number(first.max_model_len) || 0, running: true });
    } catch {
      // scaled to zero or not an OpenAI-compatible server
    }

    return out;
  }));
}

export interface NewCatalogEntry {
  cluster:     string;
  namespace:   string;
  name:        string;
  displayName: string;
  engine:      string;
  modality:    string;
  servedModel: string;
  apiBase:     string;
  maxModelLen: number;
  vendor:      string;
  description: string;
  ngcResource: string;
}

export const CATALOG_NAME_RE = /^[a-z0-9]([-a-z0-9.]{0,50}[a-z0-9])?$/;

/** Registers a running model in the Token Factory catalog (a labelled ConfigMap next to the engine). */
export async function registerCatalogEntry(store: Dispatchable, e: NewCatalogEntry): Promise<void> {
  if (!CATALOG_NAME_RE.test(e.name)) throw new Error('Name: lowercase letters, digits, "-" and ".", up to 52 characters');
  if (!e.servedModel || !e.apiBase) throw new Error('Served model and endpoint are required');
  const data: Record<string, string> = {
    name: e.name, displayName: e.displayName || e.name, engine: e.engine, modality: e.modality || 'chat', servedModel: e.servedModel, apiBase: e.apiBase,
  };

  if (e.maxModelLen) data.maxModelLen = String(e.maxModelLen);
  if (e.vendor) data.vendor = e.vendor;
  if (e.description) data.description = e.description;
  if (e.ngcResource) data.ngcResource = e.ngcResource;
  const vendor = entryVendor({ engine: e.engine });

  await store.dispatch('rancher/request', {
    url:     `${ k8sBase(e.cluster) }/api/v1/namespaces/${ encodeURIComponent(e.namespace) }/configmaps`,
    method:  'POST',
    timeout: REQUEST_TIMEOUT,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    data:    {
      apiVersion: 'v1',
      kind:       'ConfigMap',
      metadata:   {
        name:   `tf-catalog-${ e.name.replace(/\./g, '-') }`,
        labels: {
          [TF_CATALOG_LABEL]: 'platform', 'token-factory.suse.com/engine': e.engine || 'other', 'token-factory.suse.com/registered-by': 'ui', ...(vendor ? { [VENDOR_LABEL]: vendor } : {}),
        },
      },
      data,
    },
  });
}

export async function unregisterCatalogEntry(store: Dispatchable, e: CatalogEntry): Promise<void> {
  if (e.managed) throw new Error('This entry is managed by a Blueprint; remove it there');
  await store.dispatch('rancher/request', {
    url:     `${ k8sBase(e.cluster) }/api/v1/namespaces/${ encodeURIComponent(e.namespace) }/configmaps/${ encodeURIComponent(e.name) }`,
    method:  'DELETE',
    timeout: REQUEST_TIMEOUT,
  });
}

// ---------- live metering ----------

/** Offering (LiteLLM model group) of the vLLM Semantic Router. Same value as router.ts ROUTER_OFFERING. */
export const ROUTER_MODEL_GROUP = 'auto';
/** Effective model of `auto` requests logged before the routing hook (tf-factory < 0.2.0). */
export const UNRECORDED_ROUTE = 'auto (not recorded)';

const spendFmt = (d: Date) => d.toISOString().slice(0, 19).replace('T', ' ');

function asObject(v: unknown): Record<string, any> | null {
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v);
    } catch {
      return null;
    }
  }

  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : null;
}

/** metadata.spend_logs_metadata of a spend-log row (object or JSON string), or {}. */
function spendLogsMeta(row: any): Record<string, any> {
  return asObject(asObject(row?.metadata)?.spend_logs_metadata) || {};
}

/** The model the semantic router chose for a request (tf-factory >= 0.2.0 hook), or ''. */
export function routedModelOf(row: any): string {
  const v = spendLogsMeta(row).tf_routed_model;

  return typeof v === 'string' ? v.trim() : '';
}

/** The router rule (decision) that picked the model, or ''. */
export function routedDecisionOf(row: any): string {
  const v = spendLogsMeta(row).tf_routed_decision;

  return typeof v === 'string' ? v.trim() : '';
}

/** The model that served a request: the routed model when recorded, else the offering (model group). */
export function effectiveModelOf(row: any): string {
  const routed = routedModelOf(row);

  if (routed) return routed;
  const group = String(row?.model_group || '') || String(row?.model || '').replace(/^openai\//, '');

  if (group === ROUTER_MODEL_GROUP) return UNRECORDED_ROUTE;

  return group || 'unknown';
}

function addRow(t: Totals, r: any): void {
  t.promptTokens += Number(r?.prompt_tokens) || 0;
  t.completionTokens += Number(r?.completion_tokens) || 0;
  t.totalTokens += Number(r?.total_tokens) || 0;
  t.requests += 1;
  if (r?.status && r.status !== 'success') t.failedRequests += 1;
  t.spend += Number(r?.spend) || 0;
}

function addTo(m: Record<string, Totals>, k: string, r: any): void {
  if (!m[k]) m[k] = emptyTotals();
  addRow(m[k], r);
}

/** Pages through LiteLLM's request log (/spend/logs/ui, UTC dates). `truncated` when more than `maxPages`. */
async function spendLogRows(
  store: Dispatchable, f: Factory, start: Date, end: Date, extra: Record<string, string> = {}, maxPages = 20,
): Promise<{ rows: any[]; truncated: boolean }> {
  const rows: any[] = [];

  for (let page = 1; page <= maxPages; page++) {
    const res = await litellm(store, f, '/spend/logs/ui', {
      query: {
        start_date: spendFmt(start), end_date: spendFmt(end), page: String(page), page_size: '100', ...extra,
      }
    });
    const data: any[] = Array.isArray(res?.data) ? res.data : [];

    rows.push(...data);
    const pages = Number(res?.total_pages) || 1;

    if (page >= pages || !data.length) return { rows, truncated: false };
    if (page === maxPages) return { rows, truncated: true };
  }

  return { rows, truncated: false };
}

/** A metering point with its split by effective model (routed model for `auto` traffic). */
export interface ModelPoint extends Day { byModel: Record<string, Totals> }

/** Models of a series of points, the busiest first (by total tokens). */
export function modelsOf(points: { byModel?: Record<string, Totals> }[]): string[] {
  const sum = new Map<string, number>();

  for (const p of points) {
    for (const [m, t] of Object.entries(p.byModel || {})) sum.set(m, (sum.get(m) || 0) + t.totalTokens + t.requests * 1e-9);
  }

  return [...sum.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([m]) => m);
}

/**
 * Tokens per minute over the last `minutes`, from the factory's request log (LiteLLM spend logs,
 * no prompts). `date` of each point is a UTC minute, "YYYY-MM-DDTHH:MM"; `byModel` splits it by
 * effective model, so semantic-router traffic shows as the models it was routed to.
 */
export async function loadLiveMinutes(store: Dispatchable, f: Factory, minutes = 60, now = new Date()): Promise<ModelPoint[]> {
  const start = new Date(now.getTime() - minutes * 60000);
  const out: ModelPoint[] = [];

  for (let i = minutes - 1; i >= 0; i--) {
    out.push({ date: new Date(now.getTime() - i * 60000).toISOString().slice(0, 16), ...emptyTotals(), byModel: {} });
  }
  const by = new Map(out.map(d => [d.date, d]));
  const { rows } = await spendLogRows(store, f, start, new Date(now.getTime() + 60000));

  for (const r of rows) {
    const t = new Date(r.startTime);
    const m = isNaN(+t) ? undefined : by.get(t.toISOString().slice(0, 16));

    if (!m) continue;
    addRow(m, r);
    addTo(m.byModel, effectiveModelOf(r), r);
  }

  return out;
}

// ---------- semantic router usage ----------

export interface RoutedModelUsage extends Totals {
  model:        string;
  /** False for the "auto (not recorded)" bucket. */
  recorded:     boolean;
  /** Share of the router's requests / tokens, 0..1. */
  requestShare: number;
  tokenShare:   number;
}

export interface RouteDecisionUsage {
  decision:    string;
  model:       string;
  requests:    number;
  totalTokens: number;
}

export interface RouterTenantUsage {
  id:      string;
  label:   string;
  totals:  Totals;
  byModel: Record<string, Totals>;
}

export interface RouterUsage {
  from:       string;
  to:         string;
  totals:     Totals;
  byModel:    RoutedModelUsage[];
  byDecision: RouteDecisionUsage[];
  byTenant:   RouterTenantUsage[];
  daily:      ModelPoint[];
  /** Models in byModel order (busiest first), for legends and colours. */
  models:     string[];
  /** `auto` requests without a recorded route (before tf-factory 0.2.0). */
  unrecorded: number;
  /** More rows than the page cap (ROUTER_MAX_PAGES x 100): the figures cover only the rows read. */
  truncated:  boolean;
}

export const ROUTER_MAX_PAGES = 50;
/** Decision label of routed requests whose rule is not recorded (router default model). */
export const DEFAULT_DECISION = '(default)';

/**
 * How the semantic router (offering `auto`) spread the factory's traffic over the window: by routed
 * model, by rule, by tenant and per day. Reads the request log (spend logs, model_group=auto); the
 * daily activity API only knows "auto". `teams` gives tenant names (else read from /team/list).
 */
export async function loadRouterUsage(
  store: Dispatchable, f: Factory, days = 30, now = new Date(), teams?: { id: string; displayName: string }[],
): Promise<RouterUsage> {
  const to = utcToday(now);
  const from = addDays(to, -(days - 1));
  const [{ rows, truncated }, teamList] = await Promise.all([
    spendLogRows(store, f, from, new Date(now.getTime() + 60000), { model_group: ROUTER_MODEL_GROUP }, ROUTER_MAX_PAGES),
    teams ? Promise.resolve(null) : litellm(store, f, '/team/list').catch(() => []),
  ]);
  const tenants = teams || (Array.isArray(teamList) ? teamList : []).filter(tfMeta).map(toTenant);
  const label = new Map(tenants.map(t => [t.id, t.displayName]));

  const daily: ModelPoint[] = [];

  for (let d = from; d <= to; d = addDays(d, 1)) daily.push({ date: isoDay(d), ...emptyTotals(), byModel: {} });
  const byDate = new Map(daily.map(d => [d.date, d]));
  const totals = emptyTotals();
  const models: Record<string, Totals> = {};
  const decisions = new Map<string, RouteDecisionUsage>();
  const tenantsUsage = new Map<string, RouterTenantUsage>();
  let unrecorded = 0;

  for (const r of rows) {
    if (r?.model_group && r.model_group !== ROUTER_MODEL_GROUP) continue;
    const t = new Date(r.startTime);

    if (isNaN(+t) || t < from) continue;
    const model = effectiveModelOf(r);
    const routed = model !== UNRECORDED_ROUTE;

    addRow(totals, r);
    addTo(models, model, r);
    const point = byDate.get(isoDay(t));

    if (point) {
      addRow(point, r);
      addTo(point.byModel, model, r);
    }
    if (!routed) unrecorded++;
    else {
      const decision = routedDecisionOf(r) || DEFAULT_DECISION;
      const k = `${ decision }\u0000${ model }`;
      const d = decisions.get(k) || { decision, model, requests: 0, totalTokens: 0 };

      d.requests += 1;
      d.totalTokens += Number(r.total_tokens) || 0;
      decisions.set(k, d);
    }
    const teamId = String(r.team_id || asObject(r.metadata)?.user_api_key_team_id || '');
    const tenant = label.has(teamId);
    const id = tenant ? teamId : 'other';
    let tu = tenantsUsage.get(id);

    if (!tu) {
      tu = { id, label: tenant ? label.get(teamId) || teamId : 'Not a tenant', totals: emptyTotals(), byModel: {} };
      tenantsUsage.set(id, tu);
    }
    addRow(tu.totals, r);
    addTo(tu.byModel, model, r);
  }

  const byModel: RoutedModelUsage[] = Object.entries(models).map(([model, t]) => ({
    ...t,
    model,
    recorded:     model !== UNRECORDED_ROUTE,
    requestShare: totals.requests ? t.requests / totals.requests : 0,
    tokenShare:   totals.totalTokens ? t.totalTokens / totals.totalTokens : 0,
  })).sort((a, b) => Number(b.recorded) - Number(a.recorded) || b.requests - a.requests || b.totalTokens - a.totalTokens || a.model.localeCompare(b.model));

  return {
    from:       isoDay(from),
    to:         isoDay(to),
    totals,
    byModel,
    byDecision: [...decisions.values()].sort((a, b) => b.requests - a.requests || a.decision.localeCompare(b.decision)),
    byTenant:   [...tenantsUsage.values()].sort((a, b) => b.totals.requests - a.totals.requests || a.label.localeCompare(b.label)),
    daily,
    models:     byModel.map(m => m.model),
    unrecorded,
    truncated,
  };
}

// ---------- create factory ----------

export const FACTORY_NAME_RE = /^[a-z0-9]([-a-z0-9]{0,18}[a-z0-9])?$/;

export interface NewFactory {
  name:        string;
  displayName: string;
  cluster:     string;
  /** tf-factory Blueprint version */
  version:     string;
}

export interface ClusterOption { id: string; name: string }

/** Downstream clusters the user can see (management clusters, without local). */
export async function listClusters(store: Dispatchable): Promise<ClusterOption[]> {
  const res = await store.dispatch('rancher/request', { url: '/v1/management.cattle.io.clusters', timeout: REQUEST_TIMEOUT });

  return (res?.data || [])
    .filter((c: any) => c.id !== 'local')
    .map((c: any) => ({ id: c.id, name: c.spec?.displayName || c.id }));
}

function randomHex(bytes: number): string {
  const b = new Uint8Array(bytes);

  crypto.getRandomValues(b);

  return [...b].map(x => x.toString(16).padStart(2, '0')).join('');
}

/**
 * Creates a Token Factory, as hack/deploy-factory.sh does: the namespace tf-<name> on the target
 * cluster, a Secret tf-credentials with random credentials (never shown), then the tf-factory
 * AIWorkload through the SAIF operator API with an sslip.io ingress on the node IP.
 */
export async function createFactory(store: Dispatchable, nf: NewFactory): Promise<Factory> {
  if (!FACTORY_NAME_RE.test(nf.name)) throw new Error('Name: lowercase letters, digits and "-", up to 20 characters');
  const ns = `tf-${ nf.name }`;
  const base = k8sBase(nf.cluster);
  const json = { 'Content-Type': 'application/json', Accept: 'application/json' };
  const existing = await listFactories(store);

  if (existing.some(f => f.name === nf.name || f.namespace === ns)) throw new Error(`A factory named ${ nf.name } already exists`);

  const ignoreConflict = (e: any) => {
    if ((e?._status || e?.status) !== 409) throw e;
  };

  await store.dispatch('rancher/request', {
    url: `${ base }/api/v1/namespaces`, method: 'POST', headers: json, timeout: REQUEST_TIMEOUT,
    data: { apiVersion: 'v1', kind: 'Namespace', metadata: { name: ns, labels: { 'token-factory.suse.com/factory': nf.name } } },
  }).catch(ignoreConflict);

  const sk = () => `sk-${ randomHex(24) }`;

  await store.dispatch('rancher/request', {
    url: `${ base }/api/v1/namespaces/${ ns }/secrets`, method: 'POST', headers: json, timeout: REQUEST_TIMEOUT,
    data: {
      apiVersion: 'v1',
      kind:       'Secret',
      metadata:   { name: CREDENTIALS_SECRET, labels: { 'token-factory.suse.com/factory': nf.name } },
      type:       'Opaque',
      stringData: {
        PROXY_MASTER_KEY: sk(), LITELLM_SALT_KEY: sk(), UI_USERNAME: 'admin', UI_PASSWORD: randomHex(12),
        PG_USER: 'litellm', PG_PASSWORD: randomHex(16), PG_ADMIN_PASSWORD: randomHex(16), PG_REPL_PASSWORD: randomHex(16), REDIS_PASSWORD: randomHex(16),
      },
    },
  }).catch(ignoreConflict);

  await store.dispatch('rancher/request', {
    url: `${ base }/api/v1/namespaces/${ ns }/configmaps`, method: 'POST', headers: json, timeout: REQUEST_TIMEOUT, data: tiersConfigMap(TIERS, nf.name),
  }).catch(ignoreConflict);

  const nodes = await store.dispatch('rancher/request', { url: `${ base }/api/v1/nodes`, timeout: REQUEST_TIMEOUT });
  const ip = (nodes?.items?.[0]?.status?.addresses || []).find((a: any) => a.type === 'InternalIP' && /^[0-9.]+$/.test(a.address))?.address;
  const host = ip ? `${ nf.name }.${ ip }.sslip.io` : '';
  // A new factory offers nothing until models are published from the Catalog: the Blueprint's default model_list
  // (the lab NIM pool) is overridden with an empty list. Published models live in LiteLLM's database.
  const componentValues = [{
    componentName: 'litellm',
    values:        {
      proxy_config: { model_list: [] },
      ...(host ? { ingress: { enabled: true, className: 'traefik', hosts: [{ host, paths: [{ path: '/', pathType: 'Prefix' }] }] } } : {}),
    },
  }];

  const w = await store.dispatch('rancher/request', {
    url:     `/v1/aif-operator/api/v1/namespaces/${ ns }/aiworkloads`,
    method:  'POST',
    headers: json,
    timeout: REQUEST_TIMEOUT,
    data:    {
      metadata: { name: nf.name },
      spec:     {
        displayName:     nf.displayName || nf.name,
        deployStrategy:  'FleetBundle',
        targetNamespace: ns,
        targetClusters:  [nf.cluster],
        source:          { sourceType: 'Blueprint', blueprint: { name: TF_FACTORY_BLUEPRINT, version: nf.version } },
        componentValues,
      },
    },
  });

  return toFactory(w?.metadata ? w : {
    metadata: { name: nf.name, namespace: ns },
    spec:     { displayName: nf.displayName, targetNamespace: ns, targetClusters: [nf.cluster], source: { sourceType: 'Blueprint', blueprint: { name: TF_FACTORY_BLUEPRINT, version: nf.version } }, componentValues },
  } as any);
}

/**
 * Can a factory on `cluster` call this catalog entry's endpoint? Yes on the entry's own cluster; from another cluster
 * only when apiBase is an external address (IP or a DNS name outside the cluster), not a Service name (*.svc,
 * *.cluster.local or a bare name). Used to warn on Publish and when installing a router (TF-SR-035).
 */
export function endpointReachableFrom(e: Pick<CatalogEntry, 'cluster' | 'data'>, cluster: string): boolean {
  if (!cluster || e.cluster === cluster) return true;
  let host = '';

  try {
    host = new URL(e.data.apiBase || '').hostname;
  } catch {
    return false;
  }

  return !!host && host.includes('.') && !/\.svc(\.|$)/.test(host) && !host.endsWith('.local');
}

// ---------- delete a factory (cascade) ----------

export type DeleteStepState = 'pending' | 'running' | 'done' | 'skipped' | 'error';
export interface DeleteStep { id: string; label: string; state: DeleteStepState; detail?: string }

export function deleteSteps(f: Pick<Factory, 'namespace' | 'cluster'>): DeleteStep[] {
  return [
    { id: 'workloads', label: `Delete the factory's AIWorkloads (gateway, router, other modules) in ${ f.namespace }`, state: 'pending' },
    { id: 'uninstall', label: 'Wait for Fleet to uninstall them (LiteLLM, PostgreSQL, policies, router)', state: 'pending' },
    { id: 'namespace', label: `Delete namespace ${ f.namespace } on the factory's cluster (database and router volumes, credentials, tiers, router config)`, state: 'pending' },
    { id: 'mgmt', label: `Delete namespace ${ f.namespace } on the management cluster`, state: 'pending' },
  ];
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/**
 * Deletes a factory and everything it owns, in order: its AIWorkloads (the SAIF operator's cleanup finalizer removes
 * their Fleet bundles, which uninstall the Helm releases), then the factory namespace on its cluster (what Helm
 * leaves: PVCs, Secret tf-credentials, ConfigMaps tf-tiers and tf-router-config, UI-registered catalog entries), then
 * the namespace that held the AIWorkloads on the management cluster. Tenants, keys, offerings and spend logs live in
 * the factory's PostgreSQL and go with it. Engines and models (ns-models) are shared and untouched.
 * `onStep` is called on every change; `opts.pollMs` / `opts.timeoutMs` for tests.
 */
export async function deleteFactory(
  store: Dispatchable, f: Pick<Factory, 'name' | 'namespace' | 'cluster'>, onStep: (s: DeleteStep[]) => void = () => {},
  opts: { pollMs?: number; timeoutMs?: number } = {},
): Promise<void> {
  if (!/^tf-[a-z0-9-]+$/.test(f.namespace) || f.namespace !== `tf-${ f.name }`) throw new Error(`Refusing to delete ${ f.namespace }: not a factory namespace`);
  const pollMs = opts.pollMs ?? 5000;
  const timeoutMs = opts.timeoutMs ?? 6 * 60 * 1000;
  const steps = deleteSteps(f);
  const set = (id: string, state: DeleteStepState, detail?: string) => {
    const s = steps.find(x => x.id === id)!;

    Object.assign(s, { state, detail });
    onStep(steps.map(x => ({ ...x })));
  };
  const req = (url: string, method = 'GET') => store.dispatch('rancher/request', { url, method, timeout: REQUEST_TIMEOUT });
  const gone = (e: any) => (e?._status || e?.status) === 404;
  const wlUrl = `${ AIF_API }/namespaces/${ f.namespace }/aiworkloads`;
  const list = async(): Promise<string[]> => {
    try {
      return ((await req(wlUrl))?.items || []).map((w: any) => String(w?.metadata?.name));
    } catch (e: any) {
      if (gone(e)) return [];
      throw e;
    }
  };
  const until = async(id: string, check: () => Promise<boolean>, what: string) => {
    const end = Date.now() + timeoutMs;

    while (!(await check())) {
      if (Date.now() > end) {
        set(id, 'error', `${ what } did not finish within ${ Math.round(timeoutMs / 60000) } minutes. Check it in Rancher and run Delete again.`);
        throw new Error(`${ what } is taking too long`);
      }
      await sleep(pollMs);
    }
  };
  const step = async(id: string, fn: () => Promise<string | void>) => {
    set(id, 'running');
    try {
      const detail = await fn();

      if (steps.find(x => x.id === id)!.state === 'running') set(id, 'done', detail || undefined);
    } catch (e: any) {
      if (steps.find(x => x.id === id)!.state !== 'error') set(id, 'error', e?.message || String(e));
      throw e;
    }
  };

  // 1. AIWorkloads: modules first (router…), the factory gateway last
  await step('workloads', async() => {
    const names = await list();

    if (!names.length) return 'none left';
    const ordered = [...names.filter(n => n !== f.name), ...names.filter(n => n === f.name)];

    for (const n of ordered) {
      await req(`${ wlUrl }/${ n }`, 'DELETE').catch((e: any) => {
        if (!gone(e)) throw e;
      });
    }

    return ordered.join(', ');
  });
  // 2. the operator's finalizer removes the Fleet bundles (Helm uninstall on the cluster)
  await step('uninstall', () => until('uninstall', async() => !(await list()).length, 'Uninstalling the AIWorkloads'));
  // 3. the factory namespace on its cluster
  const nsUrl = (c: string) => `${ k8sBase(c) }/api/v1/namespaces/${ f.namespace }`;
  const nsGone = (c: string) => async() => {
    try {
      await req(nsUrl(c));

      return false;
    } catch (e: any) {
      if (gone(e)) return true;
      throw e;
    }
  };

  await step('namespace', async() => {
    try {
      await req(nsUrl(f.cluster), 'DELETE');
    } catch (e: any) {
      if (gone(e)) return 'already gone';
      throw e;
    }
    await until('namespace', nsGone(f.cluster), `Deleting namespace ${ f.namespace }`);
  });
  // 4. the management-cluster namespace that held the AIWorkloads (same namespace when the factory runs on local)
  if (f.cluster === 'local') {
    set('mgmt', 'skipped', 'the factory runs on the management cluster (done in the previous step)');

    return;
  }
  await step('mgmt', async() => {
    try {
      await req(nsUrl('local'), 'DELETE');
    } catch (e: any) {
      if (gone(e)) return 'already gone';
      throw e;
    }
    await until('mgmt', nsGone('local'), `Deleting namespace ${ f.namespace } on the management cluster`);
  });
}
