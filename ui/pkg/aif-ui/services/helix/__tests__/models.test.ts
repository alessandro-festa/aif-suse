import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  listAll, toEntityName, streamChat, streamChatAt, replyError, buildProviderRequest, providerProblem, addProvider, inferenceTargets, discoverAifEndpoints, fetchServedModels,
} from '../models';
import type { HelixInstance, HelixPage } from '../helix-client';
import type { AIWorkload } from '../../../types/aiworkload-types';

const inst: HelixInstance = {
  workloadName: 'h', workloadNamespace: 'h-system', displayName: 'h', blueprintName: 'b', blueprintVersion: '1',
  phase: 'Running', clusterId: 'local', namespace: 'nemo-helix', releaseName: 'nemo-helix', service: 'nemo-helix-api', port: 8080,
};

function streamOf(chunks: string[]): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream({
    start(c) { chunks.forEach(ch => c.enqueue(enc.encode(ch))); c.close(); },
  });
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
}

function wl(name: string, components: { componentName: string; clusterId: string; releaseName?: string }[]): AIWorkload {
  return {
    metadata: { name, namespace: `${ name }-system` },
    spec:     { displayName: name, source: { sourceType: 'Blueprint' } },
    status:   { phase: 'Running', componentStatuses: components.map(c => ({ ...c, phase: 'Ready' })) },
  } as unknown as AIWorkload;
}

afterEach(() => vi.unstubAllGlobals());

describe('listAll', () => {
  it('follows pages until total_pages', async() => {
    const load = vi.fn(async({ page }: { page?: number }): Promise<HelixPage<number>> => ({
      data:       page === 1 ? [1, 2] : [3],
      pagination: { page: page!, page_size: 2, current_page_size: 2, total_pages: 2, total_results: 3 },
    }));
    expect(await listAll(load)).toEqual([1, 2, 3]);
    expect(load).toHaveBeenCalledTimes(2);
  });
  it('stops at max', async() => {
    const load = vi.fn(async() => ({ data: [1, 2], pagination: { page: 1, page_size: 2, current_page_size: 2, total_pages: 9, total_results: 18 } }));
    expect(await listAll(load, 3)).toEqual([1, 2, 1]);
  });
});

describe('toEntityName', () => {
  it('makes a lowercase DNS-like label', () => {
    expect(toEntityName('AIF_Ollama.svc')).toBe('aif-ollama-svc');
    expect(toEntityName('--x--')).toBe('x');
  });
});

describe('streamChat', () => {
  it('posts to the model route and streams deltas and usage', async() => {
    const fetchMock = vi.fn(async() => streamOf([
      'data: {"choices":[{"delta":{"role":"assistant","content":"He"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"llo"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n',
      'data: [DONE]\n\n',
    ]));
    vi.stubGlobal('fetch', fetchMock);
    const deltas: string[] = [];
    const usage = await streamChat(inst, 'default', 'llama3-2-1b', [{ role: 'user', content: 'hi' }], { temperature: 0.2, maxTokens: 16 }, d => deltas.push(d));

    expect(deltas.join('')).toBe('Hello');
    expect(usage).toEqual({ prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/k8s/clusters/local/api/v1/namespaces/nemo-helix/services/http:nemo-helix-api:8080/proxy/apis/inference-gateway/v2/workspaces/default/model/llama3-2-1b/-/v1/chat/completions');
    expect(JSON.parse(init.body as string)).toMatchObject({ stream: true, temperature: 0.2, max_tokens: 16 });
  });
});

describe('chat errors', () => {
  const json = (body: unknown) => vi.fn(async() => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } }));
  const chat = (signal?: AbortSignal) => streamChatAt(inst, '/x', 'm', [{ role: 'user', content: 'hi' }], {}, () => {}, signal);

  it('throws the error of a 200 JSON reply', async() => {
    vi.stubGlobal('fetch', json({ error: { message: 'No VirtualModel default/x' } }));
    await expect(chat()).rejects.toThrow('No VirtualModel default/x');
    vi.stubGlobal('fetch', json({ detail: 'Adapter not ready' }));
    await expect(chat()).rejects.toThrow('Adapter not ready');
  });

  it('throws on a reply with no text', async() => {
    vi.stubGlobal('fetch', json({ choices: [] }));
    await expect(chat()).rejects.toThrow('empty response');
    vi.stubGlobal('fetch', json({ choices: [{ message: { content: null, tool_calls: [{}] }, finish_reason: 'tool_calls' }] }));
    await expect(chat()).rejects.toThrow('(finish_reason: tool_calls)');
  });

  it('throws an error sent as an SSE chunk', async() => {
    vi.stubGlobal('fetch', vi.fn(async() => streamOf(['data: {"error":{"message":"invoke timed out"}}\n\n', 'data: [DONE]\n\n'])));
    await expect(chat()).rejects.toThrow('invoke timed out');
  });

  it('throws on a stream that ends with no text', async() => {
    vi.stubGlobal('fetch', vi.fn(async() => streamOf(['data: {"choices":[{"delta":{"role":"assistant"},"finish_reason":"stop"}]}\n\n', 'data: [DONE]\n\n'])));
    await expect(chat()).rejects.toThrow('empty response (finish_reason: stop)');
  });

  it('does not throw when the user stopped the stream', async() => {
    vi.stubGlobal('fetch', vi.fn(async() => streamOf(['data: [DONE]\n\n'])));
    const ac = new AbortController();
    ac.abort();
    await expect(chat(ac.signal)).resolves.toBeNull();
  });

  it('reads OpenAI, FastAPI and plain error shapes', () => {
    expect(replyError({ error: 'boom' })).toBe('boom');
    expect(replyError({ message: 'nope' })).toBe('nope');
    expect(replyError({ choices: [], message: 'x' })).toBeNull();
    expect(replyError({ choices: [{ delta: { content: 'a' } }] })).toBeNull();
  });
});

describe('AIF endpoints', () => {
  const workloads = [
    wl('ollama-helix', [{ componentName: 'ollama', clusterId: 'local', releaseName: 'ollama' }, { componentName: 'open-webui', clusterId: 'local' }]),
    wl('remote', [{ componentName: 'vllm', clusterId: 'c-abc' }]),
    wl('helix', [{ componentName: 'nemo-helix', clusterId: 'local' }]),
  ];

  it('keeps inference components on the cluster', () => {
    expect(inferenceTargets(workloads, 'local')).toEqual([{ workloadName: 'ollama-helix', component: 'ollama', release: 'ollama' }]);
  });

  it('maps Services by instance label to in-cluster URLs, skipping headless ones', async() => {
    const store = {
      dispatch: vi.fn(async(_action: string, _payload: { url: string }) => ({
        items: [
          { metadata: { name: 'ollama', namespace: 'ollama', labels: { 'app.kubernetes.io/instance': 'ollama' } }, spec: { ports: [{ name: 'http', port: 11434 }] } },
          { metadata: { name: 'ollama-headless', namespace: 'ollama', labels: { 'app.kubernetes.io/instance': 'ollama' } }, spec: { ports: [{ port: 11434 }] } },
        ],
      })),
    };
    const eps = await discoverAifEndpoints(store, workloads, 'local');
    expect(eps).toEqual([{
      workloadName: 'ollama-helix', component: 'ollama', namespace: 'ollama', service: 'ollama', port: 11434,
      hostUrl: 'http://ollama.ollama.svc.cluster.local:11434',
    }]);
    expect(decodeURIComponent(store.dispatch.mock.calls[0][1].url)).toContain('labelSelector=app.kubernetes.io/instance in (ollama)');
  });

  it('skips the lookup when nothing matches', async() => {
    const store = { dispatch: vi.fn() };
    expect(await discoverAifEndpoints(store, workloads, 'c-none')).toEqual([]);
    expect(store.dispatch).not.toHaveBeenCalled();
  });

  it('reads served models through the service proxy', async() => {
    const fetchMock = vi.fn(async() => new Response(JSON.stringify({ data: [{ id: 'qwen2.5:3b' }, { id: 'llama3.2:1b' }] })));
    vi.stubGlobal('fetch', fetchMock);
    expect(await fetchServedModels('local', { namespace: 'ollama', service: 'ollama', port: 11434 })).toEqual(['qwen2.5:3b', 'llama3.2:1b']);
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe('/k8s/clusters/local/api/v1/namespaces/ollama/services/http:ollama:11434/proxy/v1/models');
  });
});

describe('add provider', () => {
  const f = { name: 'AIF Ollama', hostUrl: 'http://ollama.ollama.svc:11434/v1/ ', apiKey: '', description: ' ' };

  it('builds the body, narrowing models only when asked', () => {
    expect(buildProviderRequest(f)).toEqual({ name: 'aif-ollama', host_url: 'http://ollama.ollama.svc:11434/v1' });
    expect(buildProviderRequest({ ...f, apiKey: 'k' }, ['a', 'b'], ['a'])).toEqual({
      name: 'aif-ollama', host_url: 'http://ollama.ollama.svc:11434/v1', api_key_secret_name: 'aif-ollama-api-key', enabled_models: ['a'],
    });
    expect(buildProviderRequest(f, ['a', 'b'], ['a', 'b']).enabled_models).toBeUndefined();
  });

  it('checks the name and URL', () => {
    expect(providerProblem(f)).toBeNull();
    expect(providerProblem({ ...f, name: '--' })).toMatch('name');
    expect(providerProblem({ ...f, hostUrl: 'ollama:11434' })).toMatch('http');
  });

  it('deletes the API key secret when the provider fails', async() => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ name: 'aif-ollama-api-key' }), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'Provider already exists' }), { status: 409 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(addProvider(inst, 'default', { ...f, apiKey: 'k' })).rejects.toThrow('Provider already exists');
    const [url, init] = fetchMock.mock.calls[2] as unknown as [string, RequestInit];
    expect(url).toMatch(/secrets\/v2\/workspaces\/default\/secrets\/aif-ollama-api-key$/);
    expect(init.method).toBe('DELETE');
  });
});
