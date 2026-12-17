// Router settings for the vLLM Semantic Router (vLLM-SR) of a factory, published as the offering `auto`.
// Contract: aif-tf docs/contracts/tf-router-config.md. The UI owns ConfigMap tf-router-config in the factory
// namespace: it edits tf-router.json and regenerates config.yaml (vLLM-SR v0.5) from it, keeping the previous
// `global:` section. The router hot-reloads the ConfigMap (about a minute, the kubelet sync).
import { dump as yamlDump, load as yamlLoad } from 'js-yaml';
import {
  k8sBase, litellm, REQUEST_TIMEOUT, AIF_API, type CatalogEntry, type Factory, type Offering,
} from './token-factory';
import type { Pack, PackDetect } from './packs';
import type { NgcModel } from './ngc';
import type { AimModel } from './aim';

interface Dispatchable { dispatch(action: string, payload?: any): Promise<any>; }

export const ROUTER_CONFIGMAP = 'tf-router-config';
/** ConfigMap of the tf-router Blueprint 0.1.x (Helm values); read when tf-router-config does not exist yet. */
export const LEGACY_ROUTER_CONFIGMAP = 'vllm-sr-config';
export const ROUTER_LABEL = 'token-factory.suse.com/router-config';
export const ROUTER_OFFERING = 'auto';

export const DOMAINS = [
  'math', 'physics', 'chemistry', 'biology', 'computer science', 'engineering', 'business', 'economics', 'law',
  'health', 'psychology', 'history', 'philosophy', 'other',
] as const;
export const PII_SIGNAL = 'personal_data';

// ---------- model ----------

export type Reasoning = null | { family: string; [k: string]: unknown } | { type: string; parameter: string; [k: string]: unknown };
export type ReasoningKind = 'none' | 'qwen3' | 'chat_template_kwargs' | 'custom';
export type ModelSource = 'registered' | 'ngc' | 'aim' | 'manual';

export interface RouterBackend { name: string; endpoint: string; weight: number }

export interface RouterModel {
  name:            string;
  displayName:     string;
  providerModelId: string;
  /** Accelerator vendor (pack id) or 'neutral'. */
  vendor:          string;
  accelerator:     string;
  source:          ModelSource;
  catalogRef?:     string;
  /**
   * Cluster id the model's backends run on, when it is not the factory's cluster (multi-cluster routing,
   * TF-SR-035). Its endpoints are then the catalog's external apiBase, and its hardware is checked there.
   */
  cluster?:        string;
  reasoning:       Reasoning;
  backends:        RouterBackend[];
}

export type ConditionType = 'domain' | 'keyword' | 'pii';
export interface RouterCondition { type: ConditionType; name: string }

export interface RouterRule {
  name:         string;
  description:  string;
  priority:     number;
  operator:     'OR' | 'AND';
  conditions:   RouterCondition[];
  model:        string;
  useReasoning: boolean;
}

export interface KeywordSet { name: string; operator: 'OR' | 'AND'; keywords: string[] }

export interface RouterConfig {
  version:      1;
  defaultModel: string;
  models:       RouterModel[];
  rules:        RouterRule[];
  keywords:     KeywordSet[];
  pii:          { enabled: boolean };
  updatedAt?:   string;
}

export const emptyRouter = (): RouterConfig => ({
  version: 1, defaultModel: '', models: [], rules: [], keywords: [], pii: { enabled: false },
});

// ---------- reasoning ----------

export function reasoningKind(r: Reasoning): ReasoningKind {
  if (!r) return 'none';
  if ('family' in r && r.family === 'qwen3') return 'qwen3';
  if ('type' in r && r.type === 'chat_template_kwargs') return 'chat_template_kwargs';

  return 'custom';
}

export function reasoningFor(kind: ReasoningKind, current: Reasoning = null): Reasoning {
  if (kind === 'none') return null;
  if (kind === 'qwen3') return { family: 'qwen3' };
  if (kind === 'chat_template_kwargs') return { type: 'chat_template_kwargs', parameter: 'enable_thinking' };

  return current;
}

/**
 * Reasoning control for Ollama (tf-engine-ollama): its OpenAI API takes a top-level reasoning_effort; rules with
 * reasoning off send "none" (Qwen3.5 thinks by default, which is slow on CPU).
 */
export const OLLAMA_REASONING: Reasoning = {
  type: 'top_level_reasoning_effort', parameter: 'reasoning_effort', levels: ['none', 'low', 'medium', 'high'], default: 'medium', disabled: 'none',
};

/** Default reasoning control by model family: Qwen3 → family qwen3, Nemotron 3.x → enable_thinking, else none. */
export function defaultReasoning(...names: string[]): Reasoning {
  const s = names.join(' ').toLowerCase();

  if (/qwen-?3/.test(s)) return { family: 'qwen3' };
  if (/nemotron[-_ ]?3/.test(s)) return { type: 'chat_template_kwargs', parameter: 'enable_thinking' };

  return null;
}

/**
 * Reasoning as vLLM-SR v0.5 must receive it. A chat_template_kwargs family (enable_thinking) can be switched off — the
 * router sends enable_thinking=false — but its validator only allows use_reasoning=false when the family says so
 * (modes with "disabled", a `disabled` value or an activation_parameter). Without it the family counts as
 * "always-on" and every rule or default route with reasoning off makes the router refuse the whole config.
 */
export function wireReasoning(r: Reasoning): Reasoning {
  if (!r || !('type' in r) || r.type !== 'chat_template_kwargs') return r;
  if (r.modes || r.disabled || r.activation_parameter) return r;

  return { ...r, modes: ['enabled', 'disabled'], default_mode: 'enabled' };
}

// ---------- parsing ----------

const str = (v: unknown, d = ''): string => (typeof v === 'string' ? v : d);
const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const op = (v: unknown): 'OR' | 'AND' => (String(v).toUpperCase() === 'AND' ? 'AND' : 'OR');

function normReasoning(r: any): Reasoning {
  if (!r || typeof r !== 'object') return null;
  if (typeof r.family === 'string' || (typeof r.type === 'string' && typeof r.parameter === 'string')) return { ...r };

  return null;
}

function normModel(m: any): RouterModel | null {
  const name = str(m?.name).trim();

  if (!name) return null;

  return {
    name,
    displayName:     str(m.displayName, name),
    providerModelId: str(m.providerModelId, name),
    vendor:          str(m.vendor, 'neutral') || 'neutral',
    accelerator:     str(m.accelerator),
    source:          (['registered', 'ngc', 'aim', 'manual'].includes(m.source) ? m.source : 'manual') as ModelSource,
    ...(m.catalogRef ? { catalogRef: str(m.catalogRef) } : {}),
    ...(str(m.cluster) ? { cluster: str(m.cluster) } : {}),
    reasoning:       normReasoning(m.reasoning),
    backends:        arr(m.backends).map((b: any) => ({ name: str(b?.name, 'default'), endpoint: str(b?.endpoint), weight: Number(b?.weight) || 0 })),
  };
}

/** Parses tf-router.json (string or object). Missing fields get defaults; unusable entries are dropped. */
export function parseRouterJson(raw: unknown): RouterConfig {
  let j: any = raw;

  if (typeof raw === 'string') j = JSON.parse(raw);
  if (!j || typeof j !== 'object') throw new Error('tf-router.json is not an object');

  return {
    version:      1,
    defaultModel: str(j.defaultModel),
    models:       arr(j.models).map(normModel).filter(Boolean) as RouterModel[],
    rules:        sortRules(arr(j.rules).map((r: any) => ({
      name:         str(r?.name),
      description:  str(r?.description),
      priority:     Number(r?.priority) || 0,
      operator:     op(r?.operator),
      conditions:   arr(r?.conditions).filter((c: any) => ['domain', 'keyword', 'pii'].includes(c?.type)).map((c: any) => ({ type: c.type, name: str(c.name) })),
      model:        str(r?.model),
      useReasoning: !!r?.useReasoning,
    }))),
    keywords: arr(j.keywords).map((k: any) => ({ name: str(k?.name), operator: op(k?.operator), keywords: arr(k?.keywords).map(String) })),
    pii:      { enabled: !!j.pii?.enabled },
    ...(j.updatedAt ? { updatedAt: str(j.updatedAt) } : {}),
  };
}

/** host:port of an OpenAI base URL (no scheme, no /v1). */
export function endpointOf(apiBase: string): string {
  return (apiBase || '').trim().replace(/^[a-z]+:\/\//i, '').replace(/\/+$/, '').replace(/\/v1$/, '').replace(/\/+$/, '');
}

/** host:port with the short service form expanded, for matching backends to catalog entries. */
function endpointKey(ep: string): string {
  const [host, port = ''] = endpointOf(ep).toLowerCase().split(':');
  const parts = host.split('.');
  const svc = parts.length >= 2 ? `${ parts[0] }.${ parts[1] }` : host;

  return `${ svc }:${ port }`;
}

function guessVendor(endpoint: string): string {
  return /(^|[.-])aim-|ns-models-amd|rocm/.test(endpoint.toLowerCase()) ? 'amd' : 'nvidia';
}

/**
 * Builds an editable model from a vLLM-SR v0.5 config.yaml (no tf-router.json yet): providers.models,
 * recipes[0].decisions without default-route, signals.keywords and pii, providers.defaults.model. Vendor and
 * accelerator come from the catalog entry with the same endpoint, else a guess from the endpoint.
 */
export function deriveFromConfigYaml(configYaml: string, entries: CatalogEntry[] = []): RouterConfig {
  const c: any = yamlLoad(configYaml || '') || {};
  const byEndpoint = new Map(entries.filter(e => e.data.apiBase).map(e => [endpointKey(e.data.apiBase), e]));
  const models: RouterModel[] = arr(c.providers?.models).map((m: any) => {
    const backends = arr(m?.backend_refs).map((b: any) => ({ name: str(b?.name, 'default'), endpoint: str(b?.endpoint), weight: Number(b?.weight) || 100 }));
    const entry = backends.map(b => byEndpoint.get(endpointKey(b.endpoint))).find(Boolean);
    const name = str(m?.name);

    return {
      name,
      displayName:     entry?.data.displayName || name,
      providerModelId: str(m?.provider_model_id, name),
      vendor:          entry ? (entry.vendor || 'neutral') : guessVendor(backends[0]?.endpoint || ''),
      accelerator:     entry?.data.accelerator || '',
      source:          entry ? 'registered' : 'manual',
      ...(entry ? { catalogRef: entry.data.name || entry.name } : {}),
      ...(entry && entry.cluster !== 'local' && endpointKey(entry.data.apiBase) === endpointKey(backends[0]?.endpoint || '') && entry.data.apiBaseInCluster ? { cluster: entry.cluster } : {}),
      reasoning:       normReasoning(m?.reasoning),
      backends,
    } as RouterModel;
  }).filter(m => m.name);
  const recipe = arr(c.recipes)[0] || {};
  const rules: RouterRule[] = arr(recipe.decisions).filter((d: any) => d?.name !== 'default-route').map((d: any) => ({
    name:         str(d?.name),
    description:  str(d?.description),
    priority:     Number(d?.priority) || 0,
    operator:     op(d?.rules?.operator),
    conditions:   arr(d?.rules?.conditions).filter((x: any) => ['domain', 'keyword', 'pii'].includes(x?.type)).map((x: any) => ({ type: x.type, name: str(x.name) })),
    model:        str(d?.modelRefs?.[0]?.model),
    useReasoning: !!d?.modelRefs?.[0]?.use_reasoning,
  }));
  const keywords: KeywordSet[] = arr(recipe.signals?.keywords).map((k: any) => ({ name: str(k?.name), operator: op(k?.operator), keywords: arr(k?.keywords).map(String) }));
  const defaultModel = str(c.providers?.defaults?.model) || models[0]?.name || '';

  return {
    version: 1, defaultModel, models, rules: sortRules(rules), keywords, pii: { enabled: arr(recipe.signals?.pii).length > 0 },
  };
}

// ---------- generation ----------

export function sortRules(rules: RouterRule[]): RouterRule[] {
  return [...rules].sort((a, b) => b.priority - a.priority);
}

/** Priorities from the list order: the first rule is the highest; all above default-route (1). */
export function renumber(rules: RouterRule[]): RouterRule[] {
  return rules.map((r, i) => ({ ...r, priority: (rules.length - i) * 10 }));
}

/** vLLM-SR v0.5 config.yaml from tf-router.json, per the contract. The previous `global:` is kept. */
export function generateConfigYaml(model: RouterConfig, previousConfigYaml = ''): string {
  let prevGlobal: unknown;

  try {
    prevGlobal = (yamlLoad(previousConfigYaml || '') as any)?.global;
  } catch {
    prevGlobal = undefined;
  }
  const rules = sortRules(model.rules);
  const used = new Set(rules.flatMap(r => r.conditions.filter(c => c.type === 'domain').map(c => c.name)));
  const domains = DOMAINS.filter(d => used.has(d));
  const signals: Record<string, unknown> = {};

  if (domains.length) signals.domains = domains.map(d => ({ name: d, description: d, labels: [d] }));
  if (model.keywords.length) signals.keywords = model.keywords.map(k => ({ name: k.name, operator: k.operator, keywords: [...k.keywords] }));
  if (model.pii.enabled) signals.pii = [{ name: PII_SIGNAL, description: 'Personal data', predicate: { gte: 0.5 } }];

  const out: Record<string, unknown> = {
    version:   'v0.5',
    listeners: [{ name: 'http-8899', address: '0.0.0.0', port: 8899, timeout: '300s' }],
    providers: {
      defaults: { model: model.defaultModel },
      models:   model.models.map(m => ({
        name:              m.name,
        provider_model_id: m.providerModelId,
        ...(m.reasoning ? { reasoning: wireReasoning(m.reasoning) } : {}),
        backend_refs:      m.backends.map(b => ({ name: b.name, provider: 'vllm', endpoint: b.endpoint, protocol: 'http', weight: b.weight })),
      })),
    },
    recipes: [{
      name:      'default',
      signals,
      decisions: [
        ...rules.map(r => ({
          name:        r.name,
          description: r.description,
          priority:    r.priority,
          rules:       { operator: r.operator, conditions: r.conditions.map(c => ({ type: c.type, name: c.name })) },
          modelRefs:   [{ model: r.model, use_reasoning: r.useReasoning }],
        })),
        {
          name: 'default-route', description: 'Default model', priority: 1, rules: { operator: 'AND', conditions: [] }, modelRefs: [{ model: model.defaultModel, use_reasoning: false }],
        },
      ],
    }],
    entrypoints: [{ model_names: [ROUTER_OFFERING], recipe: 'default', default: true }],
  };

  if (prevGlobal !== undefined && prevGlobal !== null) out.global = prevGlobal;

  return yamlDump(out, { lineWidth: -1, noRefs: true });
}

// ---------- validation ----------

const NAME_RE = /^[a-z0-9]([-a-z0-9._]{0,61}[a-z0-9])?$/;

/** Problems that block Apply; empty when the model is valid. */
export function validate(model: RouterConfig): string[] {
  const errs: string[] = [];
  const dup = (names: string[]) => [...new Set(names.filter((n, i) => names.indexOf(n) !== i))];

  if (!model.models.length) errs.push('Add at least one model.');
  for (const m of model.models) {
    if (!NAME_RE.test(m.name)) errs.push(`Model name "${ m.name }": lowercase letters, digits, ".", "_" and "-".`);
    if (!m.providerModelId) errs.push(`Model ${ m.name }: the provider model id is empty.`);
    if (!m.backends.length) errs.push(`Model ${ m.name }: add at least one backend.`);
    for (const b of m.backends) {
      if (!(b.weight > 0)) errs.push(`Model ${ m.name }: backend ${ b.name || '?' } needs a weight above 0.`);
      if (!b.endpoint) errs.push(`Model ${ m.name }: backend ${ b.name || '?' } has no endpoint.`);
    }
    for (const n of dup(m.backends.map(b => b.name))) errs.push(`Model ${ m.name }: backend name ${ n } is used twice.`);
  }
  for (const n of dup(model.models.map(m => m.name))) errs.push(`Model name ${ n } is used twice.`);
  const models = new Set(model.models.map(m => m.name));

  if (model.models.length && !models.has(model.defaultModel)) errs.push('Choose a default model from the router models.');
  const kw = new Set(model.keywords.map(k => k.name));

  for (const k of model.keywords) {
    if (!NAME_RE.test(k.name)) errs.push(`Keyword set name "${ k.name }": lowercase letters, digits, ".", "_" and "-".`);
    if (!k.keywords.length) errs.push(`Keyword set ${ k.name }: add at least one keyword.`);
  }
  for (const n of dup(model.keywords.map(k => k.name))) errs.push(`Keyword set ${ n } is defined twice.`);
  for (const r of model.rules) {
    const label = r.name || '(unnamed)';

    if (!NAME_RE.test(r.name)) errs.push(`Rule name "${ r.name }": lowercase letters, digits, ".", "_" and "-".`);
    if (r.name === 'default-route') errs.push('Rule name default-route is reserved.');
    if (!models.has(r.model)) errs.push(`Rule ${ label }: choose a target model from the router models.`);
    if (!(r.priority > 1)) errs.push(`Rule ${ label }: priority must be above 1 (default-route).`);
    for (const c of r.conditions) {
      if (c.type === 'domain' && !(DOMAINS as readonly string[]).includes(c.name)) errs.push(`Rule ${ label }: unknown domain ${ c.name }.`);
      if (c.type === 'keyword' && !kw.has(c.name)) errs.push(`Rule ${ label }: keyword set ${ c.name } is not defined.`);
      if (c.type === 'pii' && !model.pii.enabled) errs.push(`Rule ${ label }: turn on PII detection to use the PII condition.`);
    }
  }
  for (const n of dup(model.rules.map(r => r.name))) errs.push(`Rule name ${ n } is used twice.`);

  return errs;
}

// ---------- model edits ----------

/** Drops models; rules that pointed at them go to the default model (the first remaining one if it was dropped). */
export function withoutModels(model: RouterConfig, names: string[]): RouterConfig {
  const drop = new Set(names);
  const models = model.models.filter(m => !drop.has(m.name));
  const defaultModel = drop.has(model.defaultModel) ? (models[0]?.name || '') : model.defaultModel;

  return {
    ...model,
    models,
    defaultModel,
    rules: model.rules.map(r => (drop.has(r.model) ? { ...r, model: defaultModel } : r)),
  };
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-._]+|[-._]+$/g, '').slice(0, 63);
const dns = (s: string) => s.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);

/**
 * A registered Platform Catalog entry (it has an endpoint). With the factory's cluster given, an entry from another
 * cluster keeps its cluster and uses apiBase (reachable from outside); one on the factory's cluster prefers
 * apiBaseInCluster when the engine publishes both.
 */
export function modelFromEntry(e: CatalogEntry, factoryCluster?: string): RouterModel {
  const name = slug(e.data.name || e.name);
  const remote = !!factoryCluster && e.cluster !== 'local' && e.cluster !== factoryCluster;
  const apiBase = remote ? e.data.apiBase : (e.data.apiBaseInCluster || e.data.apiBase);

  return {
    name,
    displayName:     e.data.displayName || name,
    providerModelId: e.data.servedModel || name,
    vendor:          e.vendor || 'neutral',
    accelerator:     e.data.accelerator || '',
    source:          'registered',
    catalogRef:      e.data.name || e.name,
    ...(remote ? { cluster: e.cluster } : {}),
    reasoning:       e.data.engine === 'ollama' ? { ...OLLAMA_REASONING as object } as Reasoning : defaultReasoning(e.data.servedModel || '', e.data.name || '', e.data.displayName || ''),
    backends:        [{ name: slug(e.data.engine || 'default') || 'default', endpoint: endpointOf(apiBase || ''), weight: 100 }],
  };
}

/** An NGC NIM card (not deployed): the endpoint is where a NIM of that name would answer in ns-models. */
export function modelFromNgc(m: NgcModel): RouterModel {
  const name = slug(m.name);

  return {
    name,
    displayName:     m.displayName || m.name,
    providerModelId: `${ m.publisherTeam }/${ m.name }`,
    vendor:          'nvidia',
    accelerator:     'nvidia-gpu',
    source:          'ngc',
    catalogRef:      m.id,
    reasoning:       defaultReasoning(m.name, m.displayName),
    backends:        [{ name: 'nim', endpoint: `${ dns(m.name) }.ns-models.svc.cluster.local:8000`, weight: 100 }],
  };
}

/** Accelerator id of an AIM from its supported GPUs (MI300X preferred). */
export function aimAccelerator(m: Pick<AimModel, 'gpus' | 'family'>): string {
  if (m.family === 'epyc') return 'amd-epyc';
  const gpus = (m.gpus || []).map(g => g.toLowerCase().replace(/\s+/g, '-'));
  const pick = gpus.find(g => g === 'mi300x') || gpus[0];

  if (!pick) return m.family === 'radeon' ? 'amd-radeon' : 'amd-instinct';

  return m.family === 'radeon' ? `amd-${ pick.startsWith('radeon') ? pick : `radeon-${ pick }` }` : `amd-instinct-${ pick }`;
}

/** An AMD AIM card (not deployed): the endpoint tf-engine-aim creates (Service tf-aim in ns-models-amd, one AIM per cluster in 0.1.0). */
export function modelFromAim(m: AimModel): RouterModel {
  const name = slug(m.name);

  return {
    name,
    displayName:     m.displayName || m.name,
    providerModelId: m.model,
    vendor:          'amd',
    accelerator:     aimAccelerator(m),
    source:          'aim',
    catalogRef:      m.id,
    reasoning:       defaultReasoning(m.model, m.name),
    backends:        [{ name: 'aim', endpoint: 'tf-aim.ns-models-amd.svc.cluster.local:8000', weight: 100 }],
  };
}

/** A name that is not used yet by the router models (adds -2, -3…). */
export function uniqueName(model: RouterConfig, name: string): string {
  const used = new Set(model.models.map(m => m.name));

  if (!used.has(name)) return name;
  for (let i = 2; ; i++) if (!used.has(`${ name }-${ i }`)) return `${ name }-${ i }`;
}

// ---------- hardware ----------

export type Detected = Record<string, boolean | 'unknown'>;

export interface HardwareInfo {
  detected: Detected;
  /** e.g. "NVIDIA GB10 (gpu.nvidia.com)"; "no GPUs detected" when nothing matched. */
  summary:  string;
  /** Per-vendor description of what was found. */
  found:    Record<string, string>;
}

/** Evaluates one pack's detect rules against nodes and ResourceSlices; returns what matched, or null. */
export function matchDetect(d: PackDetect, nodes: any[], slices: any[]): { via: string; products: string[] } | null {
  const products = new Set<string>();
  let via = '';

  for (const s of slices) {
    const driver = s?.spec?.driver;

    if (!driver || !d.draDrivers.includes(driver)) continue;
    via = via || driver;
    for (const dev of arr(s.spec.devices)) {
      const attrs = dev?.attributes || dev?.basic?.attributes || {};
      const p = attrs.productName?.string || attrs.productName?.stringValue || attrs.productName;

      if (typeof p === 'string' && p) products.add(p);
    }
  }
  for (const n of nodes) {
    const labels = n?.metadata?.labels || {};
    const alloc = n?.status?.allocatable || {};

    for (const rule of d.nodeLabels) {
      const [k, ...rest] = rule.split('=');
      const v = rest.join('=');

      if (k in labels && (!rest.length || labels[k] === v)) via = via || rule;
    }
    for (const key of d.allocatable) {
      if (alloc[key] !== undefined && Number(alloc[key]) !== 0) via = via || key;
    }
    for (const [k, v] of Object.entries<any>(labels)) {
      if (/(^|\/)gpu\.product(-name)?$/.test(k) && typeof v === 'string' && d.allocatable.some(a => a.split('/')[0] === k.split('/')[0])) products.add(v.replace(/-/g, ' '));
    }
  }

  return via ? { via, products: [...products] } : null;
}

/**
 * Detection from listed nodes and slices. `slices` null = ResourceSlices could not be read: a vendor that only
 * has DRA rules and no node match is then 'unknown'.
 */
export function evaluateHardware(packs: Pick<Pack, 'vendor' | 'displayName' | 'detect'>[], nodes: any[] | null, slices: any[] | null): HardwareInfo {
  const detected: Detected = {}, found: Record<string, string> = {};

  for (const p of packs) {
    if (!nodes) { detected[p.vendor] = 'unknown'; continue; }
    const m = matchDetect(p.detect, nodes, slices || []);

    if (m) {
      detected[p.vendor] = true;
      const names = m.products.map(x => (x.toLowerCase().startsWith(p.displayName.toLowerCase()) ? x : `${ p.displayName } ${ x }`));

      found[p.vendor] = `${ names.join(', ') || `${ p.displayName } GPUs` } (${ m.via })`;
    } else {
      detected[p.vendor] = slices === null && p.detect.draDrivers.length ? 'unknown' : false;
    }
  }
  const parts = Object.values(found);
  const summary = parts.length ? parts.join(', ') : !nodes ? 'unknown hardware (nodes not readable)' : 'no GPUs detected by the vendor packs';

  return { detected, summary, found };
}

/** Reads nodes and ResourceSlices of a cluster and evaluates the packs' detect rules. */
export async function detectHardware(store: Dispatchable, cluster: string, packs: Pick<Pack, 'vendor' | 'displayName' | 'detect'>[]): Promise<HardwareInfo> {
  const base = k8sBase(cluster);
  const nodes = await store.dispatch('rancher/request', { url: `${ base }/api/v1/nodes`, timeout: REQUEST_TIMEOUT })
    .then((r: any) => arr(r?.items), () => null);
  let slices: any[] | null = null;

  for (const v of ['v1', 'v1beta2', 'v1beta1']) {
    try {
      const r = await store.dispatch('rancher/request', { url: `${ base }/apis/resource.k8s.io/${ v }/resourceslices`, timeout: REQUEST_TIMEOUT });

      slices = arr(r?.items);
      break;
    } catch {
      // next API version
    }
  }

  return evaluateHardware(packs, nodes, slices);
}

export interface Mismatch { model: string; displayName: string; vendor: string; accelerator: string; cluster?: string }

/** Models whose vendor's GPUs were not detected (false, not 'unknown'). Vendor-neutral models are never flagged. */
export function hardwareMismatches(model: RouterConfig, detected: Detected): Mismatch[] {
  return model.models
    .filter(m => m.vendor && m.vendor !== 'neutral' && detected[m.vendor] === false)
    .map(m => ({ model: m.name, displayName: m.displayName, vendor: m.vendor, accelerator: m.accelerator }));
}

/** Clusters the router's models run on: the factory's cluster plus each model's own cluster (TF-SR-035). */
export function modelClusters(model: RouterConfig, factoryCluster: string): string[] {
  return [...new Set([factoryCluster, ...model.models.map(m => m.cluster || factoryCluster)])];
}

/**
 * Per-cluster hardware check: each model is checked against what was detected on the cluster it runs on (its
 * `cluster`, else the factory's). CPU and vendor-neutral models are never flagged; clusters not in `byCluster`
 * count as unknown.
 */
export function hardwareMismatchesByCluster(model: RouterConfig, factoryCluster: string, byCluster: Record<string, Detected>): Mismatch[] {
  return model.models
    .filter((m) => {
      const d = byCluster[m.cluster || factoryCluster];

      return !!d && m.vendor && m.vendor !== 'neutral' && m.accelerator !== 'cpu' && d[m.vendor] === false;
    })
    .map(m => ({
      model: m.name, displayName: m.displayName, vendor: m.vendor, accelerator: m.accelerator, cluster: m.cluster || factoryCluster,
    }));
}

// ---------- load / save ----------

export interface LoadedRouter {
  config:     RouterConfig;
  /** config.yaml as read (for the preserved `global:`). */
  configYaml: string;
  toolsDb:    string;
  /** Where the model came from. */
  from:       'tf-router.json' | 'config.yaml' | 'legacy' | 'empty';
}

function cmUrl(f: Pick<Factory, 'cluster' | 'namespace'>, name?: string): string {
  return `${ k8sBase(f.cluster) }/api/v1/namespaces/${ encodeURIComponent(f.namespace) }/configmaps${ name ? `/${ name }` : '' }`;
}

const is404 = (e: any) => (e?._status || e?.status) === 404;

/** Reads tf-router-config; without tf-router.json the model is derived from config.yaml (or the 0.1.x vllm-sr-config). */
export async function loadRouter(store: Dispatchable, f: Pick<Factory, 'cluster' | 'namespace'>, entries: CatalogEntry[] = []): Promise<LoadedRouter> {
  const get = (name: string) => store.dispatch('rancher/request', { url: cmUrl(f, name), timeout: REQUEST_TIMEOUT }).catch((e: any) => {
    if (is404(e)) return null;
    throw e;
  });
  const cm = await get(ROUTER_CONFIGMAP);

  if (cm?.data?.['tf-router.json']) {
    return {
      config: parseRouterJson(cm.data['tf-router.json']), configYaml: cm.data['config.yaml'] || '', toolsDb: cm.data['tools_db.json'] || '[]', from: 'tf-router.json',
    };
  }
  if (cm?.data?.['config.yaml']) {
    return {
      config: deriveFromConfigYaml(cm.data['config.yaml'], entries), configYaml: cm.data['config.yaml'], toolsDb: cm.data['tools_db.json'] || '[]', from: 'config.yaml',
    };
  }
  const legacy = await get(LEGACY_ROUTER_CONFIGMAP);

  if (legacy?.data?.['config.yaml']) {
    return {
      config: deriveFromConfigYaml(legacy.data['config.yaml'], entries), configYaml: legacy.data['config.yaml'], toolsDb: legacy.data['tools_db.json'] || '[]', from: 'legacy',
    };
  }

  return {
    config: emptyRouter(), configYaml: '', toolsDb: '[]', from: 'empty',
  };
}

export function routerConfigMap(model: RouterConfig, previousConfigYaml: string, toolsDb: string | null, factoryName?: string, now = new Date()): Record<string, any> {
  const stamped: RouterConfig = { ...model, rules: sortRules(model.rules), updatedAt: now.toISOString().replace(/\.\d{3}Z$/, 'Z') };

  return {
    apiVersion: 'v1',
    kind:       'ConfigMap',
    metadata:   { name: ROUTER_CONFIGMAP, labels: { [ROUTER_LABEL]: 'true', ...(factoryName ? { 'token-factory.suse.com/factory': factoryName } : {}) } },
    data:       {
      'tf-router.json': JSON.stringify(stamped, null, 2),
      'config.yaml':    generateConfigYaml(stamped, previousConfigYaml),
      'tools_db.json':  toolsDb || '[]',
    },
  };
}

/** Writes tf-router-config (creates it on first save). The previous config.yaml's `global:` is kept. */
export async function saveRouter(store: Dispatchable, f: Pick<Factory, 'cluster' | 'namespace' | 'name'>, model: RouterConfig, previousConfigYaml = ''): Promise<void> {
  const json = { 'Content-Type': 'application/json', Accept: 'application/json' };
  let cur: any = null;

  try {
    cur = await store.dispatch('rancher/request', { url: cmUrl(f, ROUTER_CONFIGMAP), timeout: REQUEST_TIMEOUT });
  } catch (e: any) {
    if (!is404(e)) throw e;
  }
  const prev = cur?.data?.['config.yaml'] || previousConfigYaml;
  const body = routerConfigMap(model, prev, cur?.data?.['tools_db.json'] || null, f.name);

  if (cur) {
    body.metadata = { ...cur.metadata, labels: { ...(cur.metadata?.labels || {}), ...body.metadata.labels } };
    body.data = { ...(cur.data || {}), ...body.data };
    await store.dispatch('rancher/request', {
      url: cmUrl(f, ROUTER_CONFIGMAP), method: 'PUT', headers: json, data: body, timeout: REQUEST_TIMEOUT,
    });
  } else {
    await store.dispatch('rancher/request', {
      url: cmUrl(f), method: 'POST', headers: json, data: body, timeout: REQUEST_TIMEOUT,
    });
  }
}

// ---------- offering `auto` ----------

/** The router offering: engine vllm-sr, a catalog entry with engine vllm-sr, or an api_base on vllm-sr. */
export function isRouterOffering(o: Pick<Offering, 'engine' | 'apiBase'>, entry?: CatalogEntry | null): boolean {
  return o.engine === 'vllm-sr' || entry?.data.engine === 'vllm-sr' || /vllm-sr/.test(o.apiBase || '');
}

/** Sets the blended price of the router offering (LiteLLM /model/update; model and api_base unchanged). */
export async function saveRouterPrice(store: Dispatchable, f: Factory, o: Offering, inputPerM: number, outputPerM: number): Promise<void> {
  if (!o.dbModel || !o.modelId) throw new Error('This offering comes from the factory Blueprint values; change its price there');
  if (!(inputPerM >= 0 && outputPerM >= 0)) throw new Error('Prices must be zero or more');
  await litellm(store, f, '/model/update', {
    method: 'POST',
    body:   {
      model_name:     o.id,
      litellm_params: {
        ...(o.upstream ? { model: o.upstream } : {}),
        ...(o.apiBase ? { api_base: o.apiBase } : {}),
        input_cost_per_token:  inputPerM / 1e6,
        output_cost_per_token: outputPerM / 1e6,
      },
      model_info: { id: o.modelId },
    },
  });
}

// ---------- test a prompt ----------

export interface PromptResult { model: string; decision: string; content: string; status: number }

/** Reads a header from axios headers (AxiosHeaders or a plain object, any case). */
export function header(h: any, name: string): string {
  if (!h) return '';
  const n = name.toLowerCase();
  const v = typeof h.get === 'function' ? h.get(n) : (h[n] ?? Object.entries(h).find(([k]) => k.toLowerCase() === n)?.[1]);

  return Array.isArray(v) ? String(v[0] ?? '') : v === undefined || v === null ? '' : String(v);
}

/** Routing result from a LiteLLM chat completion (headers forwarded with the llm_provider- prefix). */
export function routingFrom(res: any): PromptResult {
  const h = res?._headers;
  const pick = (n: string) => header(h, `llm_provider-${ n }`) || header(h, n);

  return {
    model:    pick('x-vsr-selected-model') || str(res?.model),
    decision: pick('x-vsr-selected-decision'),
    content:  str(res?.choices?.[0]?.message?.content).slice(0, 200),
    status:   Number(res?._status) || 0,
  };
}

/**
 * Sends a prompt to the offering `auto` through the factory gateway (same service-proxy path as the other LiteLLM
 * calls, factory admin key) and returns the router's choice from the response headers.
 */
export async function testPrompt(store: Dispatchable, f: Factory, text: string): Promise<PromptResult> {
  const res = await litellm(store, f, '/v1/chat/completions', {
    method:  'POST',
    timeout: 120000,
    body:    { model: ROUTER_OFFERING, max_tokens: 16, messages: [{ role: 'user', content: text }] },
  });

  return routingFrom(res);
}

// ---------- install a router in a factory (TF-SR-030) ----------

export const ROUTER_BLUEPRINT = { name: 'tf-router', version: '0.2.0' };
const AIWL = (ns: string) => `/v1/aif-operator/api/v1/namespaces/${ encodeURIComponent(ns) }/aiworkloads`;

/** Starter config: one model (the default) from a catalog entry; rules are added later in Router settings. */
export function starterRouter(entry: CatalogEntry, factoryCluster: string): RouterConfig {
  const m = modelFromEntry(entry, factoryCluster);

  return { ...emptyRouter(), defaultModel: m.name, models: [m] };
}

/** Does the factory have its own router (AIWorkload tf-router-<factory>, or the router's catalog entry in its namespace)? */
export async function hasRouter(store: Dispatchable, f: Pick<Factory, 'cluster' | 'namespace' | 'name'>): Promise<boolean> {
  try {
    // the operator API has no GET for one item (405); read the AIWorkload from the management cluster
    await store.dispatch('rancher/request', { url: `${ AIF_API }/namespaces/${ encodeURIComponent(f.namespace) }/aiworkloads/tf-router-${ f.name }`, timeout: REQUEST_TIMEOUT });

    return true;
  } catch (e: any) {
    if (!is404(e)) throw e;
  }
  try {
    await store.dispatch('rancher/request', { url: cmUrl(f, 'tf-catalog-auto'), timeout: REQUEST_TIMEOUT });

    return true;
  } catch (e: any) {
    if (!is404(e)) throw e;
  }

  return false;
}

/**
 * Installs the vLLM-SR router in a factory: writes tf-router-config with a starter config (unless one exists; the
 * router waits for it), then the tf-router AIWorkload (SAIF operator API). The router registers its catalog entry
 * `auto` in the factory namespace; publish it as an offering once the gateway is up.
 */
export async function installRouter(store: Dispatchable, f: Pick<Factory, 'cluster' | 'namespace' | 'name'>, defaultEntry: CatalogEntry): Promise<void> {
  let exists = false;

  try {
    await store.dispatch('rancher/request', { url: cmUrl(f, ROUTER_CONFIGMAP), timeout: REQUEST_TIMEOUT });
    exists = true;
  } catch (e: any) {
    if (!is404(e)) throw e;
  }
  if (!exists) {
    const cfg = starterRouter(defaultEntry, f.cluster);
    const errs = validate(cfg);

    if (errs.length) throw new Error(errs.join(' '));
    await saveRouter(store, f, cfg);
  }
  await store.dispatch('rancher/request', {
    url:     AIWL(f.namespace),
    method:  'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    timeout: REQUEST_TIMEOUT,
    data:    {
      metadata: { name: `tf-router-${ f.name }` },
      spec:     {
        displayName: ROUTER_BLUEPRINT.name, deployStrategy: 'FleetBundle', targetNamespace: f.namespace, targetClusters: [f.cluster],
        source:      { sourceType: 'Blueprint', blueprint: { ...ROUTER_BLUEPRINT } }, componentValues: [],
      },
    },
  }).catch((e: any) => {
    if ((e?._status || e?.status) !== 409) throw e;
  });
}

// ---------- router and model health (shown in Router settings) ----------

export interface RouterHealth {
  state:   'running' | 'starting' | 'failing' | 'missing';
  /** Why it is failing: the router's fatal log line (e.g. a config it rejected), or the container state. */
  message: string;
}

/** Is the factory's vLLM-SR running? On a crash loop, the reason from the last run's fatal log line. */
export async function routerHealth(store: Dispatchable, f: Pick<Factory, 'cluster' | 'namespace'>): Promise<RouterHealth> {
  const base = `${ k8sBase(f.cluster) }/api/v1/namespaces/${ encodeURIComponent(f.namespace) }/pods`;
  const res = await store.dispatch('rancher/request', { url: `${ base }?labelSelector=${ encodeURIComponent('app.kubernetes.io/name=semantic-router') }`, timeout: REQUEST_TIMEOUT });
  const pods: any[] = (res?.items || []).filter((p: any) => !p?.metadata?.deletionTimestamp);

  if (!pods.length) return { state: 'missing', message: 'No router pod in this factory (is tf-router installed?)' };
  if (pods.some(p => (p?.status?.containerStatuses || [])[0]?.ready)) return { state: 'running', message: '' };
  const p = pods[0];
  const cs = (p?.status?.containerStatuses || [])[0] || {};
  const waiting = cs.state?.waiting?.reason || '';

  if (!(cs.restartCount > 0) && waiting !== 'CrashLoopBackOff') {
    return { state: 'starting', message: waiting || 'Starting (the first start downloads the classifier models)' };
  }
  let reason = cs.lastState?.terminated?.reason || waiting || 'Restarting';

  try {
    const log: string = await store.dispatch('rancher/request', {
      url: `${ base }/${ p.metadata.name }/log?previous=true&tailLines=40`, timeout: REQUEST_TIMEOUT, headers: { Accept: 'text/plain' }, responseType: 'text',
    });

    reason = fatalFromLog(typeof log === 'string' ? log : String((log as any)?.data ?? '')) || reason;
  } catch { /* no previous log */ }

  return { state: 'failing', message: reason };
}

/** The error of the last `"level":"fatal"` JSON log line of vLLM-SR, if any. */
export function fatalFromLog(log: string): string {
  const lines = log.split('\n').filter(l => l.includes('"level":"fatal"'));

  for (const l of lines.reverse()) {
    try {
      const j = JSON.parse(l.slice(l.indexOf('{')));

      return [j.msg, j.error].filter(Boolean).join(': ');
    } catch { /* not JSON */ }
  }

  return '';
}

/**
 * Models whose backends have no ready endpoints on the factory's cluster (e.g. a NIM scaled to 0): requests the
 * router sends there fail with a connection error. Only Service endpoints (<svc>.<ns>.svc…) are checked; external
 * addresses (other clusters) are not. Returns model name -> message.
 */
export async function unavailableModels(store: Dispatchable, cfg: RouterConfig, factoryCluster: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};

  await Promise.all(cfg.models.map(async(m) => {
    if (m.cluster && m.cluster !== factoryCluster) return;
    const results = await Promise.all(m.backends.map(async(b) => {
      const mt = b.endpoint.match(/^([a-z0-9-]+)\.([a-z0-9-]+)\.svc(\.|:|$)/);

      if (!mt) return true;
      try {
        const ep = await store.dispatch('rancher/request', { url: `${ k8sBase(factoryCluster) }/api/v1/namespaces/${ mt[2] }/endpoints/${ mt[1] }`, timeout: REQUEST_TIMEOUT });

        return (ep?.subsets || []).some((s: any) => (s?.addresses || []).length);
      } catch (e: any) {
        return !is404(e) && true;
      }
    }));

    if (results.length && !results.some(Boolean)) out[m.name] = 'not running (no ready replicas): requests routed here fail';
  }));

  return out;
}
