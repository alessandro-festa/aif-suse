// Helix agent sessions: a named conversation bound to one deployment. Chat
// requests carry the session id in X-Nemo-Session-Id; the agent's runtime then
// keeps the conversation, so each request sends only the new message. Helix
// stores no transcript, and a session expires after 30 idle minutes.
import { helixFetch, helixList, type HelixInstance, type HelixPage } from './helix-client';
import { agentsPath } from './agents';

export const SESSION_HEADER = 'X-Nemo-Session-Id';

export type SessionStatus = 'active' | 'expired' | 'lost' | 'closed';

export interface AgentSession {
  id:               string;
  name:             string;
  workspace:        string;
  deployment_id:    string;
  status:           SessionStatus;
  first_active_at?: string | null;
  last_active_at?:  string | null;
  expires_at?:      string | null; // rolling idle deadline, set on the first message
  created_at?:      string;
}

export function listSessions(inst: HelixInstance, workspace: string, deploymentId: string): Promise<HelixPage<AgentSession>> {
  return helixList<AgentSession>(inst, agentsPath(workspace, 'sessions'), { pageSize: 100, sort: '-created_at', filter: { deployment_id: deploymentId } });
}

/** Without a name Helix names it `<deployment>-<hex>`. */
export function createSession(inst: HelixInstance, workspace: string, deploymentId: string, name?: string): Promise<AgentSession> {
  const body: Record<string, string> = { deployment_id: deploymentId };
  if (name?.trim()) body.name = name.trim();

  return helixFetch<AgentSession>(inst, agentsPath(workspace, 'sessions'), { method: 'POST', body: JSON.stringify(body) });
}

export function closeSession(inst: HelixInstance, workspace: string, name: string): Promise<AgentSession> {
  return helixFetch<AgentSession>(inst, agentsPath(workspace, `sessions/${ encodeURIComponent(name) }/close`), { method: 'POST' });
}

export function deleteSession(inst: HelixInstance, workspace: string, name: string): Promise<void> {
  return helixFetch<void>(inst, agentsPath(workspace, `sessions/${ encodeURIComponent(name) }`), { method: 'DELETE' });
}

/** Active and not past its idle deadline (Helix marks expiry lazily). */
export function canChatInSession(s: Pick<AgentSession, 'status' | 'expires_at'>, now = Date.now()): boolean {
  return s.status === 'active' && (!s.expires_at || Date.parse(s.expires_at) > now);
}

export function sessionLabel(s: AgentSession, now = Date.now()): string {
  if (s.status === 'active' && !canChatInSession(s, now)) return `${ s.name } (expired)`;
  if (s.status !== 'active') return `${ s.name } (${ s.status })`;
  if (!s.expires_at) return s.name;
  const until = new Date(s.expires_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  return `${ s.name } (until ${ until })`;
}
