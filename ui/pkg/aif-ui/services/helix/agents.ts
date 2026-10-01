// Helix agents: agent definitions (Fabric `nemo-agents-spec-v1`, legacy NAT
// workflows), their deployments,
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

/** Harness (or NAT workflow), tools (NAT functions or Fabric MCP servers) and models of an agent of either format, for the list summary. */
export function agentSummary(a: Pick<HelixAgent, 'config' | 'config_format'>): { kind?: string; tools: string[]; models: string[] } {
  const c: Record<string, any> = a.config || {};

  if ((a.config_format || c.config_format) === FABRIC_FORMAT) {
    return {
      kind:   c.default_harness,
      tools:  Object.keys(c.mcp?.servers || {}).map(n => `mcp:${ n }`),
      models: Object.values(c.models || {}).map((m: any) => m?.model).filter(Boolean),
    };
  }
  const nat = natSummary(c);

  return { kind: nat.workflow, tools: nat.tools, models: nat.models };
}

// ── Guided agent form ───────────────────────────────────────────────────────
// New agents are NeMo Fabric agents; Helix validates the spec on create and
// compiles it to a Fabric config at deploy time

export const FABRIC_FORMAT = 'nemo-agents-spec-v1';

export type AgentHarness = 'deepagents' | 'claude' | 'codex' | 'hermes';

/** `unavailable` says why a harness can't be picked yet. */
export const AGENT_HARNESSES: { value: AgentHarness; label: string; description: string; unavailable?: string }[] = [
  { value: 'deepagents', label: 'Deep Agents', description: 'LangChain Deep Agents: plans, keeps notes in files and calls tools. Runs on any OpenAI-compatible model.' },
  {
    value: 'claude', label: 'Claude Code', description: 'Anthropic\'s Claude Code CLI.', unavailable: 'Needs an Anthropic API key from an environment, which is not supported here yet.',
  },
  {
    value: 'codex', label: 'Codex', description: 'OpenAI\'s Codex CLI.', unavailable: 'Needs an OpenAI API key from an environment, which is not supported here yet.',
  },
  {
    value: 'hermes', label: 'Hermes', description: 'Nous Research Hermes agent.', unavailable: 'Needs the Hermes runtime, which the agent image does not include yet.',
  },
];

export interface AgentForm {
  name:         string;
  description:  string;
  harness:      AgentHarness;
  model:        string; // `<workspace>/<model entity>`, as the inference gateway names it
  temperature:  number;
  instructions: string;
}

/**
 * Fabric agent spec for the guided form. `inference.local` is the OpenShell
 * sandbox's route to the Helix inference gateway, which needs no key; the
 * harness still wants one in the named variable.
 */
export function buildFabricConfig(f: AgentForm): Record<string, unknown> {
  const instructions = f.instructions.trim();

  return {
    config_format:   FABRIC_FORMAT,
    name:            f.name,
    ...(f.description.trim() ? { description: f.description.trim() } : {}),
    default_harness: f.harness,
    harnesses:       { [f.harness]: { kind: f.harness, settings: { [f.harness]: {} } } },
    models:          {
      default: {
        provider: 'openai', model: f.model, base_url: 'https://inference.local/v1', api_key_env: 'INFERENCE_LOCAL_API_KEY', temperature: f.temperature,
      },
    },
    ...(instructions ? { instructions: { system: { content: instructions, mode: 'replace' } } } : {}),
    environment: { env: { INFERENCE_LOCAL_API_KEY: 'not-used' } },
  };
}

/** Client-side checks that mirror Helix's spec validator; the first problem found, or null. */
export function fabricConfigProblem(c: Record<string, any> | undefined): string | null {
  if (!c || typeof c !== 'object') return 'The config must be a YAML mapping.';
  if (c.config_format !== FABRIC_FORMAT) return `config_format must be ${ FABRIC_FORMAT }.`;
  if (!c.name) return 'name is required.';
  if (!c.default_harness) return 'default_harness is required.';
  if (!c.harnesses?.[c.default_harness]) return `default_harness ${ c.default_harness } is not one of the harnesses.`;
  if (c.instructions?.system && !String(c.instructions.system.content || '').trim()) return 'instructions.system.content must not be blank.';

  return null;
}
