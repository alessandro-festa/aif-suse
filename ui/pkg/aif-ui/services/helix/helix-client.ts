// Calls the NeMo Helix REST API through Rancher's service proxy. Helix auth is
// off in v1 (no ingress), so Rancher's services/proxy RBAC is the access gate.
// Streams are read with fetch + ReadableStream, not EventSource, because
// Helix's SSE endpoints are POSTs (chat completions) and resume via
// Last-Event-ID, as Studio does.

export interface HelixInstance {
  // AIWorkload that installed this Helix
  workloadName:      string;
  workloadNamespace: string;
  displayName:       string;
  blueprintName:     string;
  blueprintVersion:  string;
  phase:             string;
  // Where the Helix API Service lives
  clusterId:         string;
  namespace:         string;
  releaseName:       string;
  service:           string;
  port:              number;
}

export interface HelixPagination {
  page:              number;
  page_size:         number;
  current_page_size: number;
  total_pages:       number;
  total_results:     number;
}

export interface HelixPage<T> {
  data:       T[];
  pagination: HelixPagination;
}

export interface HelixListParams {
  page?:     number;
  pageSize?: number;
  sort?:     string;
  filter?:   Record<string, string>;
}

export class HelixError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export function helixInstanceKey(inst: Pick<HelixInstance, 'clusterId' | 'namespace' | 'service'>): string {
  return `${ inst.clusterId }/${ inst.namespace }/${ inst.service }`;
}

export function helixBaseUrl(inst: Pick<HelixInstance, 'clusterId' | 'namespace' | 'service' | 'port'>): string {
  return `/k8s/clusters/${ encodeURIComponent(inst.clusterId || 'local') }`
    + `/api/v1/namespaces/${ encodeURIComponent(inst.namespace) }`
    + `/services/http:${ encodeURIComponent(inst.service) }:${ inst.port }/proxy`;
}

export function listQuery(params: HelixListParams = {}): string {
  const q = new URLSearchParams();
  if (params.page) q.set('page', String(params.page));
  if (params.pageSize) q.set('page_size', String(params.pageSize));
  if (params.sort) q.set('sort', params.sort);
  for (const [k, v] of Object.entries(params.filter || {})) q.set(`filter[${ k }]`, v);
  const s = q.toString();
  return s ? `?${ s }` : '';
}

/** Raw fetch against a Helix path; the caller owns the Response (streams). */
export async function helixRawFetch(inst: HelixInstance, path: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(`${ helixBaseUrl(inst) }${ path }`, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init.body && typeof init.body === 'string' ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers || {}),
    },
  });
  if (!res.ok) {
    const raw = await res.text().catch(() => '');
    let body: any = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {}
    // FastAPI puts errors in `detail` (a string, or a validation list); OpenAI-style routes in `error`
    const detail = body?.detail;
    const list = Array.isArray(detail) ? detail.map((d: any) => [d?.loc?.slice(1).join('.'), d?.msg].filter(Boolean).join(': ')).join('; ') : '';
    const err = typeof body?.error === 'string' ? body.error : body?.error?.message;
    const text = !body && raw.trim() ? raw.trim().slice(0, 300) : '';
    const msg = typeof detail === 'string' ? detail : (list || err || body?.message || text || res.statusText || `HTTP ${ res.status }`);
    throw new HelixError(msg, res.status);
  }
  return res;
}

export async function helixFetch<T = unknown>(inst: HelixInstance, path: string, init: RequestInit = {}): Promise<T> {
  const res = await helixRawFetch(inst, path, init);
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

export function helixList<T>(inst: HelixInstance, path: string, params?: HelixListParams): Promise<HelixPage<T>> {
  return helixFetch<HelixPage<T>>(inst, `${ path }${ listQuery(params) }`);
}

// ── Jobs ────────────────────────────────────────────────────────────────────
// Every Helix job kind shares one template under
// /apis/<svc>/v2/workspaces/<ws>/<collection>.

export const TERMINAL_JOB_STATUSES = ['completed', 'error', 'cancelled'];

export function isTerminalJobStatus(status: string | undefined): boolean {
  return !!status && TERMINAL_JOB_STATUSES.includes(status.toLowerCase());
}

export function helixJobs(inst: HelixInstance, service: string, workspace: string, collection = 'jobs') {
  const base = `/apis/${ service }/v2/workspaces/${ encodeURIComponent(workspace) }/${ collection }`;
  const job = (name: string) => `${ base }/${ encodeURIComponent(name) }`;
  return {
    list:    <T = any>(params?: HelixListParams) => helixList<T>(inst, base, params),
    create:  <T = any>(body: unknown) => helixFetch<T>(inst, base, { method: 'POST', body: JSON.stringify(body) }),
    get:     <T = any>(name: string) => helixFetch<T>(inst, job(name)),
    status:  <T = any>(name: string) => helixFetch<T>(inst, `${ job(name) }/status`),
    logs:    <T = any>(name: string, pageCursor?: string) => helixFetch<T>(inst, `${ job(name) }/logs${ pageCursor ? `?page_cursor=${ encodeURIComponent(pageCursor) }` : '' }`),
    results: <T = any>(name: string) => helixFetch<T>(inst, `${ job(name) }/results`),
    cancel:  <T = any>(name: string) => helixFetch<T>(inst, `${ job(name) }/cancel`, { method: 'POST' }),
  };
}

// ── Streams ─────────────────────────────────────────────────────────────────

export interface SseEvent {
  event: string;
  data:  string;
  id?:   string;
}

/**
 * Incremental SSE parser. Feed it decoded text chunks; it returns the events
 * completed so far and keeps the partial tail for the next chunk.
 */
export function createSseParser() {
  let buf = '';
  return (chunk: string): SseEvent[] => {
    buf += chunk.replace(/\r\n?/g, '\n');
    const events: SseEvent[] = [];
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const ev: SseEvent = { event: 'message', data: '' };
      const data: string[] = [];
      for (const line of block.split('\n')) {
        if (!line || line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'data') data.push(value);
        else if (field === 'event') ev.event = value;
        else if (field === 'id') ev.id = value;
      }
      if (data.length) {
        ev.data = data.join('\n');
        events.push(ev);
      }
    }
    return events;
  };
}

/** Incremental NDJSON parser: returns each complete JSON line. */
export function createNdjsonParser() {
  let buf = '';
  return (chunk: string): unknown[] => {
    buf += chunk;
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    return lines.map(l => l.trim()).filter(Boolean).map(l => JSON.parse(l));
  };
}

async function readText(res: Response, onText: (text: string) => void, signal?: AbortSignal): Promise<void> {
  if (!res.body) throw new HelixError('Response has no body to stream', res.status);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  try {
    while (!signal?.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      onText(decoder.decode(value, { stream: true }));
    }
  } finally {
    reader.releaseLock();
  }
}

/** Reads an SSE response until it ends; stops at the OpenAI `[DONE]` sentinel. */
export async function readSse(res: Response, onEvent: (ev: SseEvent) => void, signal?: AbortSignal): Promise<void> {
  const parse = createSseParser();
  let done = false;
  await readText(res, (text) => {
    for (const ev of parse(text)) {
      if (done) return;
      if (ev.data === '[DONE]') { done = true; return; }
      onEvent(ev);
    }
  }, signal);
}

export async function readNdjson(res: Response, onItem: (item: unknown) => void, signal?: AbortSignal): Promise<void> {
  const parse = createNdjsonParser();
  await readText(res, text => parse(text).forEach(onItem), signal);
}
