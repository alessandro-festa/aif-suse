// Helix model providers, model entities, virtual models and chat. A provider
// is an OpenAI-compatible endpoint; Helix's controller turns its served models
// into model entities and autoprovisioned virtual models, which the inference
// gateway then routes chat to.
import type { AIWorkload } from '../../types/aiworkload-types';
import { TIMEOUT_VALUES } from '../../utils/constants';
import {
  helixFetch, helixList, helixRawFetch, readSse,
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
  if (!(res.headers.get('content-type') || '').includes('text/event-stream')) {
    const reply = await res.json();
    const text = reply.choices?.[0]?.message?.content;
    if (text) onDelta(text);
    return reply.usage || null;
  }
  let usage: ChatUsage | null = null;
  await readSse(res, (ev) => {
    const chunk = JSON.parse(ev.data);
    if (chunk.usage) usage = chunk.usage;
    const text = chunk.choices?.[0]?.delta?.content;
    if (text) onDelta(text);
  }, signal);
  return usage;
}

// ── AIF inference endpoints ─────────────────────────────────────────────────
// AIF workloads whose component is an OpenAI-compatible server can be
// registered as Helix providers by their in-cluster Service URL.

const INFERENCE_COMPONENT = /ollama|vllm|litellm|llama|sglang|nim|tgi|text-generation|triton/i;

export interface AifEndpoint {
  workloadName: string;
  component:    string;
  namespace:    string;
  service:      string;
  port:         number;
  // What Helix calls; providers take the base URL without /v1
  hostUrl:      string;
}

interface RawService {
  metadata?: { name?: string; namespace?: string; labels?: Record<string, string> };
  spec?:     { ports?: { name?: string; port?: number }[] };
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

export async function discoverAifEndpoints(store: Dispatchable, workloads: AIWorkload[], clusterId: string): Promise<AifEndpoint[]> {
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
      out.push({
        workloadName: t.workloadName, component: t.component, namespace, service: name, port,
        hostUrl: `http://${ name }.${ namespace }.svc.cluster.local:${ port }`,
      });
    }
  }
  return out;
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
