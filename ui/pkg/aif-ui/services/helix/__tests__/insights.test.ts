import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  getAnalysisConfig, enableAnalysis, disableAnalysis, getRunStatus, startAnalysisRun, listInsights, setInsightStatus, deleteInsight,
} from '../insights';
import type { HelixInstance } from '../helix-client';

const inst: HelixInstance = {
  workloadName: 'h', workloadNamespace: 'h-system', displayName: 'h', blueprintName: 'b', blueprintVersion: '1',
  phase: 'Running', clusterId: 'local', namespace: 'nemo-helix', releaseName: 'nemo-helix', service: 'nemo-helix-api', port: 8080,
};
const BASE = '/k8s/clusters/local/api/v1/namespaces/nemo-helix/services/http:nemo-helix-api:8080/proxy/apis/insights/v2/workspaces/default';

afterEach(() => vi.unstubAllGlobals());

function stubFetch(body: unknown = {}, status = 200) {
  const fetchMock = vi.fn(async() => (status === 204 ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })));
  vi.stubGlobal('fetch', fetchMock);

  return fetchMock;
}

const call = (m: ReturnType<typeof vi.fn>) => m.mock.calls[0] as unknown as [string, RequestInit];

describe('insights', () => {
  it('treats a missing config or run status as none', async() => {
    stubFetch({ detail: 'not found' }, 404);
    expect(await getAnalysisConfig(inst, 'default', 'live-chat')).toBeNull();
    expect(await getRunStatus(inst, 'default', 'live-chat')).toBeNull();
    stubFetch({ detail: 'boom' }, 500);
    await expect(getAnalysisConfig(inst, 'default', 'live-chat')).rejects.toThrow('boom');
  });

  it('enables and disables analysis with its models', async() => {
    let fetchMock = stubFetch({ agent: 'live-chat', enabled: true });
    await enableAnalysis(inst, 'default', 'live-chat', 'default/big', 'default/small');
    expect(call(fetchMock)[0]).toBe(`${ BASE }/analysis-configs/live-chat/enable`);
    expect(JSON.parse(call(fetchMock)[1].body as string)).toEqual({ default_model: 'default/big', fast_model: 'default/small' });

    fetchMock = stubFetch({ agent: 'live-chat', enabled: false });
    await disableAnalysis(inst, 'default', 'live-chat');
    expect(call(fetchMock)[0]).toBe(`${ BASE }/analysis-configs/live-chat/disable`);
    expect(call(fetchMock)[1].method).toBe('POST');
  });

  it('starts a run by hand', async() => {
    const fetchMock = stubFetch({ run: { id: 'r1' }, job: { name: 'j1' } });
    await startAnalysisRun(inst, 'default', 'live-chat', 'default/big', 'default/small');
    expect(call(fetchMock)[0]).toBe(`${ BASE }/analysis-runs`);
    expect(JSON.parse(call(fetchMock)[1].body as string)).toEqual({ agent: 'live-chat', default_model: 'default/big', fast_model: 'default/small' });
  });

  it('lists insights by agent and status, dropping deleted ones the API still returns', async() => {
    const fetchMock = stubFetch({ data: [{ id: 'a', status: 'open' }, { id: 'b', status: 'deleted' }, { id: 'c' }] });
    const list = await listInsights(inst, 'default', 'live-chat', 'open');
    expect(call(fetchMock)[0]).toBe(`${ BASE }/insights?page_size=100&sort=-created_at&filter%5Bagent%5D=live-chat&filter%5Bstatus%5D=open`);
    expect(list.map(i => i.id)).toEqual(['a', 'c']);
  });

  it('resolves and deletes an insight', async() => {
    let fetchMock = stubFetch({ id: 'a', status: 'resolved' });
    await setInsightStatus(inst, 'default', 'a', 'resolved');
    expect(call(fetchMock)[0]).toBe(`${ BASE }/insights/a`);
    expect(call(fetchMock)[1]).toMatchObject({ method: 'PATCH', body: '{"status":"resolved"}' });

    fetchMock = stubFetch(undefined, 204);
    await deleteInsight(inst, 'default', 'a');
    expect(call(fetchMock)[1].method).toBe('DELETE');
  });
});
