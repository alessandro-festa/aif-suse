// Helix agents: agent definitions (e.g. NAT workflows), their deployments,
// deployment logs (a REST tail, then an SSE stream resumed by Last-Event-ID)
// and chat through the deployment's OpenAI-compatible route.
import { helixFetch, helixList, helixRawFetch, readSse, type HelixInstance, type HelixListParams, type HelixPage } from './helix-client';
import { streamChatAt, type ChatMessage, type ChatOptions, type ChatUsage } from './models';

export interface HelixAgent {
  name:           string;
  workspace:      string;
  description?:   string | null;
  config:         Record<string, unknown>;
  config_format?: string | null;
  created_at?:    string;
}

export interface AgentDeployment {
  name:             string;
  workspace:        string;
  agent:            string;
  status:           string;
  deployment_mode?: string;
  image?:           string | null;
  endpoints?:       { name: string; url: string; protocol?: string }[];
  error?:           string;
  created_at?:      string;
}

export interface DeploymentMode { mode: string; enabled: boolean; requires_image: boolean }

export interface DeploymentLogLine { timestamp?: string; message: string; offset?: number }

export interface CreateDeploymentRequest {
  agent:            string;
  name?:            string;
  deployment_mode?: string;
  image?:           string;
}

// The agents backend maps runtime states onto pending | starting | running | failed
const LIVE_TRANSITIONS = ['pending', 'starting'];

export function isSettledDeployment(status: string | undefined): boolean {
  return !LIVE_TRANSITIONS.includes(status || 'pending');
}

function agentsPath(workspace: string, rest: string): string {
  return `/apis/agents/v2/workspaces/${ encodeURIComponent(workspace) }/${ rest }`;
}

export function listAgents(inst: HelixInstance, workspace: string, params?: HelixListParams): Promise<HelixPage<HelixAgent>> {
  return helixList<HelixAgent>(inst, agentsPath(workspace, 'agents'), params);
}

export function createAgent(inst: HelixInstance, workspace: string, body: { name: string; description?: string; config: Record<string, unknown>; config_format?: string }): Promise<HelixAgent> {
  return helixFetch<HelixAgent>(inst, agentsPath(workspace, 'agents'), { method: 'POST', body: JSON.stringify(body) });
}

export function deleteAgent(inst: HelixInstance, workspace: string, name: string): Promise<void> {
  return helixFetch<void>(inst, agentsPath(workspace, `agents/${ encodeURIComponent(name) }`), { method: 'DELETE' });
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

/** Tools and LLMs a NAT workflow config declares, for the list summary. */
export function natSummary(config: Record<string, any> | undefined): { workflow?: string; tools: string[]; models: string[] } {
  const workflow = config?.workflow?._type;
  const tools = Object.keys(config?.functions || {});
  const models = Object.values(config?.llms || {}).map((l: any) => l?.model_name).filter(Boolean);
  return { workflow, tools, models };
}
