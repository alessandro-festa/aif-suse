import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  listSessions, createSession, closeSession, deleteSession, canChatInSession, sessionLabel, SESSION_HEADER, type AgentSession,
} from '../agent-sessions';
import { chatWithDeployment } from '../agent-deployments';
import type { HelixInstance } from '../helix-client';

const inst: HelixInstance = {
  workloadName: 'h', workloadNamespace: 'h-system', displayName: 'h', blueprintName: 'b', blueprintVersion: '1',
  phase: 'Running', clusterId: 'local', namespace: 'nemo-helix', releaseName: 'nemo-helix', service: 'nemo-helix-api', port: 8080,
};
const BASE = '/k8s/clusters/local/api/v1/namespaces/nemo-helix/services/http:nemo-helix-api:8080/proxy/apis/agents/v2/workspaces/default';

afterEach(() => vi.unstubAllGlobals());

function stubFetch(body: unknown = {}, status = 200) {
  const fetchMock = vi.fn(async() => (status === 204 ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })));
  vi.stubGlobal('fetch', fetchMock);

  return fetchMock;
}

const call = (m: ReturnType<typeof vi.fn>, i = 0) => m.mock.calls[i] as unknown as [string, RequestInit];

const session = (over: Partial<AgentSession> = {}): AgentSession => ({
  id: 'agent-session-1', name: 'triage', workspace: 'default', deployment_id: 'agent-deployment-1', status: 'active', ...over,
});

describe('agent sessions', () => {
  it('lists a deployment\'s sessions by its id, newest first', async() => {
    const fetchMock = stubFetch({ data: [session()] });
    const page = await listSessions(inst, 'default', 'agent-deployment-1');
    expect(page.data[0].name).toBe('triage');
    expect(call(fetchMock)[0]).toBe(`${ BASE }/sessions?page_size=100&sort=-created_at&filter%5Bdeployment_id%5D=agent-deployment-1`);
  });

  it('creates a session, named only when a name is given', async() => {
    const fetchMock = stubFetch(session());
    await createSession(inst, 'default', 'agent-deployment-1', ' triage ');
    await createSession(inst, 'default', 'agent-deployment-1', '  ');
    expect(call(fetchMock)[0]).toBe(`${ BASE }/sessions`);
    expect(call(fetchMock)[1].method).toBe('POST');
    expect(JSON.parse(call(fetchMock)[1].body as string)).toEqual({ deployment_id: 'agent-deployment-1', name: 'triage' });
    expect(JSON.parse(call(fetchMock, 1)[1].body as string)).toEqual({ deployment_id: 'agent-deployment-1' });
  });

  it('closes and deletes by name', async() => {
    let fetchMock = stubFetch(session({ status: 'closed' }));
    expect((await closeSession(inst, 'default', 'triage')).status).toBe('closed');
    expect(call(fetchMock)[0]).toBe(`${ BASE }/sessions/triage/close`);
    expect(call(fetchMock)[1].method).toBe('POST');

    fetchMock = stubFetch(undefined, 204);
    await deleteSession(inst, 'default', 'triage');
    expect(call(fetchMock)[0]).toBe(`${ BASE }/sessions/triage`);
    expect(call(fetchMock)[1].method).toBe('DELETE');
  });

  it('allows chat only in an active session before its idle deadline', () => {
    const now = Date.parse('2026-10-01T16:00:00Z');
    expect(canChatInSession(session(), now)).toBe(true);
    expect(canChatInSession(session({ expires_at: '2026-10-01T16:30:00Z' }), now)).toBe(true);
    expect(canChatInSession(session({ expires_at: '2026-10-01T15:59:00Z' }), now)).toBe(false);
    expect(canChatInSession(session({ status: 'closed' }), now)).toBe(false);
    expect(sessionLabel(session({ expires_at: '2026-10-01T15:59:00Z' }), now)).toBe('triage (expired)');
    expect(sessionLabel(session({ status: 'lost' }), now)).toBe('triage (lost)');
    expect(sessionLabel(session(), now)).toBe('triage');
  });

  it('sends the session id with a chat message', async() => {
    const fetchMock = stubFetch({ choices: [{ message: { content: 'Teal.' } }] });
    const out: string[] = [];
    await chatWithDeployment(inst, 'default', 'chat-os', [{ role: 'user', content: 'colour?' }], { headers: { [SESSION_HEADER]: 'agent-session-1' } }, d => out.push(d));
    expect(out).toEqual(['Teal.']);
    expect((call(fetchMock)[1].headers as Record<string, string>)['X-Nemo-Session-Id']).toBe('agent-session-1');
  });
});
