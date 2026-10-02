import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  helixBaseUrl, listQuery, helixFetch, helixJobs, createSseParser, createNdjsonParser,
  readSse, readNdjson, isTerminalJobStatus, HelixError, type HelixInstance,
} from '../helix-client';

const inst: HelixInstance = {
  workloadName: 'nemo-helix-dev-local', workloadNamespace: 'nemo-helix-dev-system', displayName: 'Helix',
  blueprintName: 'nemo-helix-dev', blueprintVersion: '0.4.2', phase: 'Running',
  clusterId: 'local', namespace: 'nemo-helix-dev-system', releaseName: 'nemo-helix', service: 'nemo-helix-api', port: 8080,
};
const BASE = '/k8s/clusters/local/api/v1/namespaces/nemo-helix-dev-system/services/http:nemo-helix-api:8080/proxy';

function streamOf(chunks: string[]): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream({
    start(c) { chunks.forEach(ch => c.enqueue(enc.encode(ch))); c.close(); },
  });
  return new Response(body);
}

afterEach(() => vi.unstubAllGlobals());

describe('helixBaseUrl', () => {
  it('builds the Rancher service proxy path', () => {
    expect(helixBaseUrl(inst)).toBe(BASE);
  });
  it('defaults an empty cluster id to local', () => {
    expect(helixBaseUrl({ ...inst, clusterId: '' })).toBe(BASE);
  });
});

describe('listQuery', () => {
  it('encodes page, page_size, sort and filters', () => {
    expect(listQuery({ page: 2, pageSize: 50, sort: '-created_at', filter: { status: 'active' } }))
      .toBe('?page=2&page_size=50&sort=-created_at&filter%5Bstatus%5D=active');
  });
  it('is empty without params', () => {
    expect(listQuery()).toBe('');
  });
});

describe('helixFetch', () => {
  it('returns the JSON body', async () => {
    const f = vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: 'ready' }), { status: 200 }));
    vi.stubGlobal('fetch', f);
    await expect(helixFetch(inst, '/health/ready')).resolves.toEqual({ status: 'ready' });
    expect(f.mock.calls[0][0]).toBe(`${ BASE }/health/ready`);
  });
  it('throws a HelixError with the FastAPI detail', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ detail: 'Workspace not found' }), { status: 404 })));
    const err = await helixFetch(inst, '/x').catch((e: HelixError) => e) as HelixError;
    expect(err).toBeInstanceOf(HelixError);
    expect(err.message).toBe('Workspace not found');
    expect(err.status).toBe(404);
  });
});

describe('helixFetch error bodies', () => {
  it('reads an OpenAI-style error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { message: 'No VirtualModel' } }), { status: 404 })));
    await expect(helixFetch(inst, '/x')).rejects.toThrow('No VirtualModel');
  });
  it('falls back to a plain-text body', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('upstream connect error', { status: 503 })));
    await expect(helixFetch(inst, '/x')).rejects.toThrow('upstream connect error');
  });
});

describe('helixJobs', () => {
  it('addresses the shared job template', async () => {
    const f = vi.fn().mockImplementation(() => Promise.resolve(new Response('{}', { status: 200 })));
    vi.stubGlobal('fetch', f);
    const jobs = helixJobs(inst, 'evaluator', 'default');
    await jobs.status('j1');
    await jobs.cancel('j1');
    await jobs.logs('j1', 'abc');
    expect(f.mock.calls[0][0]).toBe(`${ BASE }/apis/evaluator/v2/workspaces/default/jobs/j1/status`);
    expect(f.mock.calls[1][0]).toBe(`${ BASE }/apis/evaluator/v2/workspaces/default/jobs/j1/cancel`);
    expect(f.mock.calls[1][1].method).toBe('POST');
    expect(f.mock.calls[2][0]).toBe(`${ BASE }/apis/evaluator/v2/workspaces/default/jobs/j1/logs?page_cursor=abc`);
  });
  it('knows terminal statuses', () => {
    expect(isTerminalJobStatus('completed')).toBe(true);
    expect(isTerminalJobStatus('active')).toBe(false);
    expect(isTerminalJobStatus(undefined)).toBe(false);
  });
});

describe('SSE parser', () => {
  it('handles events split across chunks, ids, event names and comments', () => {
    const parse = createSseParser();
    expect(parse(': keepalive\n\nid: 1\nevent: log\ndata: hel')).toEqual([]);
    expect(parse('lo\ndata: world\r\n\r\ndata: {"a":1}\n\n')).toEqual([
      { event: 'log', id: '1', data: 'hello\nworld' },
      { event: 'message', data: '{"a":1}' },
    ]);
  });

  it('readSse stops at [DONE]', async () => {
    const seen: string[] = [];
    await readSse(streamOf(['data: a\n\ndata: [DO', 'NE]\n\ndata: late\n\n']), ev => seen.push(ev.data));
    expect(seen).toEqual(['a']);
  });
});

describe('NDJSON parser', () => {
  it('emits complete lines only', async () => {
    const items: unknown[] = [];
    await readNdjson(streamOf(['{"i":1}\n{"i"', ':2}\n']), i => items.push(i));
    expect(items).toEqual([{ i: 1 }, { i: 2 }]);
    const parse = createNdjsonParser();
    expect(parse('{"x":1}')).toEqual([]);
  });
});
