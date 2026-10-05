// Helix agent deployments: an agent running in a mode (subprocess, docker on
// OpenShell, k8s), its logs (a REST tail, then an SSE stream resumed by
// Last-Event-ID) and chat through its OpenAI-compatible route.
import { helixFetch, helixList, helixRawFetch, readSse, type HelixInstance, type HelixListParams, type HelixPage } from './helix-client';
import { streamChatAt, type ChatMessage, type ChatOptions, type ChatUsage } from './models';
import { agentsPath } from './agents';

export interface AgentDeployment {
  id?:              string; // sessions bind to the id, not the name
  name:             string;
  workspace:        string;
  agent:            string;
  status:           string;
  deployment_mode?: string;
  image?:           string | null;
  endpoints?:       { name: string; url: string; protocol?: string }[];
  error?:           string;
  created_at?:      string;
  environment?:     string | Record<string, unknown> | null;
  use_image_entrypoint?: boolean;
  spec_revision?:   string; // the agent fileset revision it staged (GitHub commit)
  executor?:        string | null; // deployments-plugin executor it runs on (Helix patch 0006)
}

export interface DeploymentMode { mode: string; enabled: boolean; requires_image: boolean }

export interface DeploymentLogLine { timestamp?: string; message: string; offset?: number }

export interface CreateDeploymentRequest {
  agent:            string;
  name?:            string;
  deployment_mode?: string;
  image?:           string;
  use_image_entrypoint?: boolean;
  environment?:     string; // "workspace/name"
  executor?:        string; // run on this executor, e.g. a runtime cluster's gateway (Helix patch 0006)
}

// The agents controller moves a deployment through pending, starting, running,
// failed and deleting (then it is gone)
const LIVE_TRANSITIONS = ['pending', 'starting', 'deleting'];

export function isSettledDeployment(status: string | undefined): boolean {
  return !LIVE_TRANSITIONS.includes(status || 'pending');
}

export type AgentStatus = 'Healthy' | 'Deploying' | 'Deleting' | 'Failed' | 'No deployments';

/** One status for an agent from its deployments: any running one makes it healthy. */
export function agentStatus(deployments: Pick<AgentDeployment, 'status'>[]): AgentStatus {
  const has = (...s: string[]) => deployments.some(d => s.includes(d.status));

  if (has('running')) return 'Healthy';
  if (has('pending', 'starting')) return 'Deploying';
  if (has('deleting')) return 'Deleting';
  if (deployments.length) return 'Failed';

  return 'No deployments';
}

export function agentStatusColor(status: AgentStatus): string {
  switch (status) {
    case 'Healthy':        return 'bg-success';
    case 'Failed':         return 'bg-error';
    case 'No deployments': return 'bg-darker';
    default:               return 'bg-info';
  }
}

export function listDeployments(inst: HelixInstance, workspace: string, params?: HelixListParams): Promise<HelixPage<AgentDeployment>> {
  return helixList<AgentDeployment>(inst, agentsPath(workspace, 'deployments'), params);
}

export function createDeployment(inst: HelixInstance, workspace: string, body: CreateDeploymentRequest): Promise<AgentDeployment> {
  return helixFetch<AgentDeployment>(inst, agentsPath(workspace, 'deployments'), { method: 'POST', body: JSON.stringify(body) });
}

export function deleteDeployment(inst: HelixInstance, workspace: string, name: string): Promise<void> {
  return helixFetch<void>(inst, agentsPath(workspace, `deployments/${ encodeURIComponent(name) }`), { method: 'DELETE' });
}

export async function listDeploymentModes(inst: HelixInstance, workspace: string): Promise<DeploymentMode[]> {
  const res = await helixFetch<{ data: DeploymentMode[] }>(inst, agentsPath(workspace, 'deployment-modes'));
  return res.data || [];
}

/** The last `tail` lines and the offset to resume the stream from. */
export function deploymentLogs(inst: HelixInstance, workspace: string, name: string, tail = 200): Promise<{ data: DeploymentLogLine[]; next_offset?: number }> {
  return helixFetch(inst, `${ agentsPath(workspace, `deployments/${ encodeURIComponent(name) }/logs`) }?tail=${ tail }`);
}

/** Follow new log lines from `offset` until the signal aborts or the stream ends. */
export async function followDeploymentLogs(
  inst: HelixInstance, workspace: string, name: string, offset: number | undefined,
  onLine: (line: DeploymentLogLine) => void, signal: AbortSignal,
): Promise<void> {
  const res = await helixRawFetch(inst, agentsPath(workspace, `deployments/${ encodeURIComponent(name) }/logs/stream`), {
    signal,
    headers: { Accept: 'text/event-stream', ...(offset !== undefined ? { 'Last-Event-ID': String(offset) } : {}) },
  });
  await readSse(res, (ev) => {
    try {
      onLine(JSON.parse(ev.data));
    } catch {
      // Keepalives and malformed lines
    }
  }, signal);
}

export function chatWithDeployment(
  inst: HelixInstance, workspace: string, deployment: string, messages: ChatMessage[], opts: ChatOptions,
  onDelta: (text: string) => void, signal?: AbortSignal,
): Promise<ChatUsage | null> {
  return streamChatAt(inst, agentsPath(workspace, `deployments/${ encodeURIComponent(deployment) }/-/v1/chat/completions`), deployment, messages, opts, onDelta, signal);
}
