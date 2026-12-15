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
import type { AIWorkload } from '../types/aiworkload';

interface Dispatchable { dispatch(action: string, payload?: any): Promise<any>; }

export const TF_FACTORY_BLUEPRINT = 'tf-factory';
export const TF_CATALOG_LABEL = 'token-factory.suse.com/catalog';
const LITELLM_SERVICE = 'http:litellm:4000';
const CREDENTIALS_SECRET = 'tf-credentials';
const REQUEST_TIMEOUT = 20000;

// ---------- types ----------

export interface Tier { name: string; rpm: number; tpm: number; priorityClass: string }

// Alpha defaults, identical to tf-api internal/tenant.Tiers.
export const TIERS: Tier[] = [
  { name: 'interactive', rpm: 60, tpm: 100000, priorityClass: 'tf-interactive' },
  { name: 'standard', rpm: 30, tpm: 50000, priorityClass: 'tf-standard' },
  { name: 'batch', rpm: 10, tpm: 200000, priorityClass: 'tf-batch' },
];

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
}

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
}

export interface Offering {
  id:          string;
  displayName: string;
  engine:      string;
  inputPerM:   number;
  outputPerM:  number;
  upstream:    string;
  apiBase:     string;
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

export function toFactory(w: AIWorkload): Factory {
  const host = ingressHost(w);

  return {
    name:        w.metadata.name,
    namespace:   w.spec.targetNamespace || w.metadata.namespace,
    cluster:     w.spec.targetClusters?.[0] || 'local',
    // The default displayName is the Blueprint's; the workload name is more telling then.
    displayName: w.spec.displayName && w.spec.displayName !== w.spec.source.blueprint?.name ? w.spec.displayName : w.metadata.name,
    phase:       w.status?.phase || 'Pending',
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

function k8sBase(cluster: string): string {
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

async function litellm(
  store: Dispatchable, f: Pick<Factory, 'cluster' | 'namespace'>, path: string,
  opts: { method?: string; query?: Record<string, string>; body?: unknown } = {},
): Promise<any> {
  const key = await masterKey(store, f);
  const qs = opts.query ? `?${ new URLSearchParams(opts.query).toString() }` : '';
  const method = opts.method || 'GET';
  const req: Record<string, any> = {
    url:     `${ k8sBase(f.cluster) }/api/v1/namespaces/${ encodeURIComponent(f.namespace) }/services/${ LITELLM_SERVICE }/proxy${ path }${ qs }`,
    method,
    timeout: REQUEST_TIMEOUT,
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
  };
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
        defaultTier:      TIERS.some(x => x.name === t.defaultTier) ? t.defaultTier : 'standard',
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
      });
    }
    if (keys.length < 100) break;
  }

  return out;
}

const perMillion = (perToken: unknown): number => Math.round((Number(perToken) || 0) * 1e12) / 1e6;

async function listOfferings(store: Dispatchable, f: Factory): Promise<Offering[]> {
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
export async function loadFactorySummary(store: Dispatchable, f: Factory, days = 30): Promise<{ tenants: number; totals: Totals; daily: Day[] }> {
  const to = utcToday();
  const from = addDays(to, -(days - 1));
  const [teams, activity] = await Promise.all([
    litellm(store, f, '/team/list'),
    teamActivity(store, f, isoDay(from), isoDay(to)),
  ]);
  const totals = emptyTotals();
  const daily: Day[] = [];

  for (let d = from; d <= to; d = addDays(d, 1)) daily.push({ date: isoDay(d), ...emptyTotals() });
  const byDate = new Map(daily.map(d => [d.date, d]));

  for (const day of activity) {
    add(totals, day.metrics);
    const p = byDate.get(day.date);

    if (p) add(p, day.metrics);
  }

  return { tenants: (Array.isArray(teams) ? teams : []).filter(tfMeta).length, totals, daily };
}

// ---------- platform catalog ----------

export interface CatalogEntry {
  cluster:   string;
  namespace: string;
  name:      string;
  data:      Record<string, string>;
}

/** Engine offerings registered by tf-engine-* Blueprints (labelled ConfigMaps). */
export async function listPlatformCatalog(store: Dispatchable, clusters: string[]): Promise<CatalogEntry[]> {
  const sel = encodeURIComponent(`${ TF_CATALOG_LABEL }=platform`);
  const settled = await Promise.allSettled(clusters.map(async (c) => {
    const res = await store.dispatch('rancher/request', { url: `${ k8sBase(c) }/api/v1/configmaps?labelSelector=${ sel }`, timeout: REQUEST_TIMEOUT });

    return (res?.items || []).map((cm: any) => ({ cluster: c, namespace: cm.metadata?.namespace, name: cm.metadata?.name, data: cm.data || {} }));
  }));

  return settled.flatMap(r => (r.status === 'fulfilled' ? r.value : []));
}

// ---------- catalog (Apps-style) ----------

export interface CatalogOffer {
  factory:    Factory;
  offeringId: string;
  inputPerM:  number;
  outputPerM: number;
}

export interface CatalogItem extends CatalogEntry {
  title:       string;
  vendor:      string;
  description: string;
  offers:      CatalogOffer[];
  /** Factories whose offerings could not be read (no access or gateway down). */
  unknown:     number;
}

const normUrl = (u: string) => u.trim().replace(/\/+$/, '').toLowerCase();

function describe(e: CatalogEntry): string {
  const d = e.data;

  if (d.description) return d.description;
  const engine = d.engine === 'nim-pool' ? 'an NVIDIA NIM in the shared engine pool' : d.engine === 'dynamo' ? 'NVIDIA Dynamo' : d.engine || 'a shared engine';
  const ctx = d.maxModelLen ? `, ${ Number(d.maxModelLen).toLocaleString('en') }-token context` : '';

  return `${ d.servedModel || d.name } served by ${ engine }${ ctx }. Factories publish it to their tenants as a priced, token-metered offering.`;
}

/** Catalog entries with the factories that offer each one (matched on the upstream api_base). */
export async function loadCatalog(store: Dispatchable): Promise<{ items: CatalogItem[]; factories: Factory[] }> {
  const factories = await listFactories(store);
  const clusters = [...new Set(['local', ...factories.map(f => f.cluster)])];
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
        if (base && normUrl(off.apiBase) === base) offers.push({ factory: f, offeringId: off.id, inputPerM: off.inputPerM, outputPerM: off.outputPerM });
      }
    }

    return {
      ...e,
      title:       e.data.displayName || e.data.name || e.name,
      vendor:      e.data.vendor || (e.data.engine === 'nim-pool' || e.data.engine === 'dynamo' ? 'NVIDIA' : ''),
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
