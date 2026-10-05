// Helix model providers, model entities, virtual models and chat. A provider
// is an OpenAI-compatible endpoint; Helix's controller turns its served models
// into model entities and autoprovisioned virtual models, which the inference
// gateway then routes chat to.
import type { AIWorkload } from '../../types/aiworkload-types';
import { TIMEOUT_VALUES } from '../../utils/constants';
import {
  HelixError, helixFetch, helixList, helixRawFetch, readSse,
  type HelixInstance, type HelixListParams, type HelixPage,
} from './helix-client';

interface Dispatchable { dispatch(action: string, payload?: any): Promise<any>; }

export type ProviderStatus = 'UNKNOWN' | 'CREATED' | 'PENDING' | 'READY' | 'ERROR' | 'DELETING' | 'DELETED' | 'LOST';

export interface HelixProvider {
  name:                 string;
  workspace:            string;
  host_url:             string;
  description?:         string;
  status?:              ProviderStatus;
  status_message?:      string;
  api_key_secret_name?: string;
  enabled_models?:      string[] | null;
  served_models?:       string[] | null;
  created_at?:          string;
}

export interface CreateProviderRequest {
  name:                 string;
  host_url:             string;
  description?:         string;
  api_key_secret_name?: string;
  enabled_models?:      string[];
}

export interface HelixModel {
  name:             string;
  workspace:        string;
  base_model?:      string;
  backend_format?:  string;
  model_providers?: string[];
  api_endpoint?:    { url?: string; model_id?: string; format?: string };
  created_at?:      string;
}

export interface HelixVirtualModel {
  name:                  string;
  workspace:             string;
  default_model_entity?: string;
  autoprovisioned?:      boolean;
  models?:               unknown[];
  guardrail_config_ids?: string[];
  description?:          string;
  request_middleware?:   { name: string; config_type?: string; config?: Record<string, any> }[];
  created_at?:           string;
}

export interface ChatMessage {
  role:    'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatOptions {
  temperature?: number;
  maxTokens?:   number;
  headers?:     Record<string, string>;
}

export interface ChatUsage {
  prompt_tokens:     number;
  completion_tokens: number;
  total_tokens:      number;
}

const ws = (workspace: string) => encodeURIComponent(workspace);
const providersPath = (workspace: string) => `/apis/models/v2/workspaces/${ ws(workspace) }/providers`;
const modelsPath = (workspace: string) => `/apis/models/v2/workspaces/${ ws(workspace) }/models`;
const gatewayPath = (workspace: string) => `/apis/inference-gateway/v2/workspaces/${ ws(workspace) }`;

export function listProviders(inst: HelixInstance, workspace: string, params?: HelixListParams): Promise<HelixPage<HelixProvider>> {
  return helixList<HelixProvider>(inst, providersPath(workspace), params);
}

export function createProvider(inst: HelixInstance, workspace: string, body: CreateProviderRequest): Promise<HelixProvider> {
  return helixFetch<HelixProvider>(inst, providersPath(workspace), { method: 'POST', body: JSON.stringify(body) });
}

export function deleteProvider(inst: HelixInstance, workspace: string, name: string): Promise<void> {
  return helixFetch<void>(inst, `${ providersPath(workspace) }/${ encodeURIComponent(name) }`, { method: 'DELETE' });
}

export function providerReady(inst: HelixInstance, workspace: string, name: string): Promise<{ ready: boolean }> {
  return helixFetch<{ ready: boolean }>(inst, `${ gatewayPath(workspace) }/provider/${ encodeURIComponent(name) }/ready`);
}

export function listModels(inst: HelixInstance, workspace: string, params?: HelixListParams): Promise<HelixPage<HelixModel>> {
  return helixList<HelixModel>(inst, modelsPath(workspace), params);
}

export function listVirtualModels(inst: HelixInstance, workspace: string, params?: HelixListParams): Promise<HelixPage<HelixVirtualModel>> {
  return helixList<HelixVirtualModel>(inst, `${ gatewayPath(workspace) }/virtual-models`, params);
}

/** Stores an API key in Helix's secret store; providers reference it by name. */
export function createSecret(inst: HelixInstance, workspace: string, name: string, value: string, description?: string): Promise<unknown> {
  return helixFetch(inst, `/apis/secrets/v2/workspaces/${ ws(workspace) }/secrets`, { method: 'POST', body: JSON.stringify({ name, value, ...(description ? { description } : {}) }) });
}

// ── Add provider ────────────────────────────────────────────────────────────

export interface ProviderForm {
  name:        string;
  hostUrl:     string;
  apiKey:      string;
  description: string;
}

/** Why the provider form can't be saved yet, or null. */
export function providerProblem(f: ProviderForm): string | null {
  if (!toEntityName(f.name)) return 'Enter a name.';
  if (!/^https?:\/\/\S+$/.test(f.hostUrl.trim())) return 'The URL must start with http:// or https://.';

  return null;
}

/**
 * The provider body. An API key becomes the secret `<name>-api-key`. No
 * enabled_models means every served model; it is only sent when the user
 * narrowed the served list.
 */
export function buildProviderRequest(f: ProviderForm, served: string[] = [], enabled: string[] = []): CreateProviderRequest {
  const name = toEntityName(f.name);

  return {
    name,
    host_url: f.hostUrl.trim().replace(/\/+$/, ''),
    ...(f.description.trim() ? { description: f.description.trim() } : {}),
    ...(f.apiKey ? { api_key_secret_name: `${ name }-api-key` } : {}),
    ...(served.length && enabled.length < served.length ? { enabled_models: enabled } : {}),
  };
}

/**
 * Creates the API key secret (if any), then the provider. When the provider
 * fails, the secret is deleted again, so a retry under the same name works.
 */
export async function addProvider(inst: HelixInstance, workspace: string, f: ProviderForm, served: string[] = [], enabled: string[] = []): Promise<HelixProvider> {
  const body = buildProviderRequest(f, served, enabled);
  const secret = body.api_key_secret_name;
  if (secret) await createSecret(inst, workspace, secret, f.apiKey);
  try {
    return await createProvider(inst, workspace, body);
  } catch (e) {
    if (secret) await helixFetch(inst, `/apis/secrets/v2/workspaces/${ ws(workspace) }/secrets/${ encodeURIComponent(secret) }`, { method: 'DELETE' }).catch(() => {});
    throw e;
  }
}

/** Every page of a Helix list, up to `max` items. */
export async function listAll<T>(load: (params: HelixListParams) => Promise<HelixPage<T>>, max = 1000): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; out.length < max; page++) {
    const res = await load({ page, pageSize: 100 });
    out.push(...(res.data || []));
    if (!res.pagination || page >= res.pagination.total_pages) break;
  }
  return out.slice(0, max);
}

// Helix entity names are lowercase DNS-like labels.
export function toEntityName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);
}

/**
 * Streams a chat through the inference gateway; the path selects the model, so
 * the body's `model` is ignored. Calls onDelta per content chunk and resolves
 * with the usage when the server reports it.
 */
export function streamChat(
  inst: HelixInstance,
  workspace: string,
  model: string,
  messages: ChatMessage[],
  opts: ChatOptions,
  onDelta: (text: string) => void,
  signal?: AbortSignal,
): Promise<ChatUsage | null> {
  return streamChatAt(inst, `${ gatewayPath(workspace) }/model/${ encodeURIComponent(model) }/-/v1/chat/completions`, model, messages, opts, onDelta, signal);
}

/**
 * Chat completion against any OpenAI-compatible Helix route. Asks for a
 * stream, but also takes a plain JSON reply (agents may not stream).
 */
export async function streamChatAt(
  inst: HelixInstance,
  path: string,
  model: string,
  messages: ChatMessage[],
  opts: ChatOptions,
  onDelta: (text: string) => void,
  signal?: AbortSignal,
): Promise<ChatUsage | null> {
  const body: Record<string, unknown> = {
    model, messages, stream: true, stream_options: { include_usage: true },
  };
  if (opts.temperature !== undefined) body.temperature = opts.temperature;
  if (opts.maxTokens) body.max_tokens = opts.maxTokens;

  const res = await helixRawFetch(inst, path, {
    method: 'POST', body: JSON.stringify(body), signal, headers: { Accept: 'text/event-stream, application/json', ...opts.headers },
  });
  let gotText = false;
  let finish: string | undefined;
  const emit = (text: unknown) => {
    if (typeof text === 'string' && text) {
      gotText = true;
      onDelta(text);
    }
  };
  const checkError = (obj: any) => {
    const err = replyError(obj);
    if (err) throw new HelixError(err, res.status);
    finish = obj?.choices?.[0]?.finish_reason || finish;
  };
  const noText = () => new HelixError(`The model returned an empty response${ finish ? ` (finish_reason: ${ finish })` : '' }`, res.status);

  if (!(res.headers.get('content-type') || '').includes('text/event-stream')) {
    const reply = await res.json();
    checkError(reply);
    emit(reply.choices?.[0]?.message?.content);
    if (!gotText) throw noText();
    return reply.usage || null;
  }
  let usage: ChatUsage | null = null;
  await readSse(res, (ev) => {
    const chunk = JSON.parse(ev.data);
    checkError(chunk);
    if (chunk.usage) usage = chunk.usage;
    emit(chunk.choices?.[0]?.delta?.content);
  }, signal);
  if (!gotText && !signal?.aborted) throw noText();
  return usage;
}

/** The error message in an OpenAI-, FastAPI- or plain-style error body, if any. */
export function replyError(obj: any): string | null {
  if (!obj || typeof obj !== 'object') return null;
  const e = obj.error;
  if (typeof e === 'string' && e) return e;
  if (e && typeof e === 'object') return e.message || JSON.stringify(e);
  if (typeof obj.detail === 'string' && obj.detail) return obj.detail;
  if (!obj.choices && typeof obj.message === 'string' && obj.message) return obj.message;
  return null;
}

// ── AIF inference endpoints ─────────────────────────────────────────────────
// AIF workloads whose component is an OpenAI-compatible server can be
// registered as Helix providers by their in-cluster Service URL.

const INFERENCE_COMPONENT = /ollama|vllm|litellm|llama|sglang|nim|tgi|text-generation|triton/i;

export interface AifEndpoint {
  workloadName: string;
  component:    string;
  clusterId:    string;
  namespace:    string;
  service:      string;
  port:         number;
  // What Helix calls; providers take the base URL without /v1. Empty for an
  // engine on another cluster that is not exposed yet (see exposeCommand).
  hostUrl:      string;
  // For a remote engine behind a ClusterIP Service: how to expose it (lab).
  exposeCommand?: string;
}

interface RawService {
  metadata?: { name?: string; namespace?: string; labels?: Record<string, string> };
  spec?:     { type?: string; ports?: { name?: string; port?: number; nodePort?: number }[] };
}

function pickPort(svc: RawService): number | undefined {
  const ports = svc.spec?.ports || [];
  return (ports.find(p => p.name === 'http') || ports[0])?.port;
}

/** Inference components of AIF workloads installed on `clusterId`. */
export function inferenceTargets(workloads: AIWorkload[], clusterId: string): { workloadName: string; component: string; release: string }[] {
  const out: { workloadName: string; component: string; release: string }[] = [];
  for (const w of workloads) {
    for (const cs of w.status?.componentStatuses || []) {
      if ((cs.clusterId || 'local') !== clusterId || !INFERENCE_COMPONENT.test(cs.componentName)) continue;
      out.push({ workloadName: w.spec.displayName || w.metadata.name, component: cs.componentName, release: cs.releaseName || cs.componentName });
    }
  }
  return out;
}

/**
 * Inference endpoints of AIF workloads on `clusterId`. On Helix's own cluster
 * Helix calls the in-cluster Service; for a remote cluster (`remote` set) it
 * needs a NodePort on a node address, otherwise the endpoint carries the
 * command that exposes it.
 */
export async function discoverAifEndpoints(store: Dispatchable, workloads: AIWorkload[], clusterId: string, remote?: { nodeAddress?: string }): Promise<AifEndpoint[]> {
  const targets = inferenceTargets(workloads, clusterId);
  if (!targets.length) return [];
  const releases = [...new Set(targets.map(t => t.release))];
  const selector = `app.kubernetes.io/instance in (${ releases.join(',') })`;
  const url = `/k8s/clusters/${ encodeURIComponent(clusterId) }/api/v1/services?labelSelector=${ encodeURIComponent(selector) }`;
  const res = await store.dispatch('rancher/request', { url, timeout: TIMEOUT_VALUES.CLUSTER });
  const services: RawService[] = res?.items ?? res?.data?.items ?? [];

  const out: AifEndpoint[] = [];
  for (const t of targets) {
    for (const svc of services) {
      const port = pickPort(svc);
      const name = svc.metadata?.name || '';
      const namespace = svc.metadata?.namespace || '';
      // Headless and metrics Services carry the same instance label
      if (svc.metadata?.labels?.['app.kubernetes.io/instance'] !== t.release || !port || /headless|metrics/.test(name)) continue;
      const nodePort = (svc.spec?.ports || []).find(p => p.port === port)?.nodePort;
      const ep: AifEndpoint = {
        workloadName: t.workloadName, component: t.component, clusterId, namespace, service: name, port,
        hostUrl: `http://${ name }.${ namespace }.svc.cluster.local:${ port }`,
      };
      if (remote) {
        ep.hostUrl = svc.spec?.type === 'NodePort' && nodePort && remote.nodeAddress ? `http://${ remote.nodeAddress }:${ nodePort }` : '';
        if (!ep.hostUrl) ep.exposeCommand = `kubectl --context <context of ${ clusterId }> -n ${ namespace } expose svc ${ name } --type=NodePort --name=${ name }-mc --port=${ port }`;
      }
      out.push(ep);
    }
  }
  return out;
}

/** Engines on every cluster that runs one: Helix's own first, then remote ones. */
export async function discoverAllAifEndpoints(store: Dispatchable, workloads: AIWorkload[], helixClusterId: string, nodeAddress: (clusterId: string) => Promise<string | undefined>): Promise<AifEndpoint[]> {
  const clusters = new Set<string>();
  for (const w of workloads) {
    for (const cs of w.status?.componentStatuses || []) {
      if (INFERENCE_COMPONENT.test(cs.componentName)) clusters.add(cs.clusterId || 'local');
    }
  }
  const ordered = [...clusters].sort((a, b) => Number(b === helixClusterId) - Number(a === helixClusterId) || a.localeCompare(b));
  const all = await Promise.all(ordered.map(async c => (c === helixClusterId
    ? discoverAifEndpoints(store, workloads, c)
    : discoverAifEndpoints(store, workloads, c, { nodeAddress: await nodeAddress(c).catch(() => undefined) })).catch(() => [] as AifEndpoint[])));

  return all.flat();
}

/** Model ids the endpoint serves, read through Rancher's service proxy. */
export async function fetchServedModels(clusterId: string, ep: Pick<AifEndpoint, 'namespace' | 'service' | 'port'>): Promise<string[]> {
  const url = `/k8s/clusters/${ encodeURIComponent(clusterId) }/api/v1/namespaces/${ encodeURIComponent(ep.namespace) }`
    + `/services/http:${ encodeURIComponent(ep.service) }:${ ep.port }/proxy/v1/models`;
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`${ ep.service } /v1/models: HTTP ${ res.status }`);
  const body = await res.json();
  return (body?.data || []).map((m: { id: string }) => m.id).filter(Boolean);
}
