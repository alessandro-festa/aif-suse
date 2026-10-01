// Helix agents: agent definitions (Fabric `nemo-agents-spec-v1`, legacy NAT
// workflows). Their deployments are in agent-deployments.ts.
import { helixFetch, helixList, type HelixInstance, type HelixListParams, type HelixPage } from './helix-client';

export interface HelixAgent {
  name:           string;
  workspace:      string;
  description?:   string | null;
  config:         Record<string, unknown>;
  config_format?: string | null;
  id?:            string;
  created_at?:    string;
  updated_at?:    string;
}

export function agentsPath(workspace: string, rest: string): string {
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

export interface AgentDetailRow { label: string; value: string; mono?: boolean }

/** What an agent's config declares, as label/value rows for the Details tab. */
export function agentDetails(a: Pick<HelixAgent, 'config' | 'config_format'>): AgentDetailRow[] {
  const c: Record<string, any> = a.config || {};
  const list = (xs: string[]) => xs.join(', ') || '—';

  if ((a.config_format || c.config_format) === FABRIC_FORMAT) {
    const harnesses = Object.entries(c.harnesses || {}).map(([k, h]: [string, any]) => (h?.kind && h.kind !== k ? `${ k } (${ h.kind })` : k));
    const models = Object.entries(c.models || {}).map(([k, m]: [string, any]) => `${ k }: ${ m?.model || '?' }${ m?.provider ? ` via ${ m.provider }` : '' }`);
    const mcp = Object.entries(c.mcp?.servers || {}).map(([k, m]: [string, any]) => `${ k } (${ [m?.transport, m?.url].filter(Boolean).join(' ') || '?' })`);
    const limits = [
      c.runtime?.max_turns ? `${ c.runtime.max_turns } turns` : '',
      c.runtime?.timeout_seconds ? `${ c.runtime.timeout_seconds } s` : '',
    ].filter(Boolean);

    return [
      { label: 'Default harness', value: c.default_harness || '—', mono: true },
      { label: 'Harnesses', value: list(harnesses), mono: true },
      { label: 'Models', value: list(models), mono: true },
      { label: 'System instructions', value: c.instructions?.system?.content || '— (harness default)' },
      { label: 'MCP servers', value: list(mcp), mono: true },
      { label: 'Skills', value: list(c.skills?.paths || []), mono: true },
      { label: 'Blocked tools', value: list(c.tools?.blocked || []), mono: true },
      { label: 'Runtime limits', value: list(limits) },
    ];
  }
  const nat = natSummary(c);

  return [
    { label: 'Workflow', value: nat.workflow || '—', mono: true },
    { label: 'Models', value: list(nat.models), mono: true },
    { label: 'Tools', value: list(nat.tools), mono: true },
    { label: 'Instructions', value: c.workflow?.additional_instructions || c.workflow?.system_prompt || '—' },
  ];
}

// ── Guided agent form ───────────────────────────────────────────────────────
// New agents are NeMo Fabric agents; Helix validates the spec on create and
// compiles it to a Fabric config at deploy time

export const FABRIC_FORMAT = 'nemo-agents-spec-v1';

export type AgentHarness = 'deepagents' | 'claude' | 'codex' | 'hermes';

/**
 * `unavailable` says why a harness can't be picked yet. `vendor` harnesses call
 * their own provider's API, not the inference gateway: the key reaches the
 * sandbox from an environment's secret under `keyEnv`.
 */
export const AGENT_HARNESSES: {
  value: AgentHarness; label: string; description: string; unavailable?: string;
  settings: Record<string, unknown>;
  vendor?: { provider: string; keyEnv: string; defaultModel: string; policy: string };
}[] = [
  {
    value: 'deepagents', label: 'Deep Agents', description: 'LangChain Deep Agents: plans, keeps notes in files and calls tools. Runs on any OpenAI-compatible model.', settings: { deepagents: {} },
  },
  {
    value:       'claude',
    label:       'Claude Code',
    description: 'Anthropic\'s Claude Code CLI, on the Anthropic API.',
    settings:    { permission_mode: 'dontAsk' },
    vendor:      {
      provider: 'anthropic', keyEnv: 'ANTHROPIC_API_KEY', defaultModel: 'claude-sonnet-4-5', policy: 'anthropic',
    },
  },
  {
    value:       'codex',
    label:       'Codex',
    description: 'OpenAI\'s Codex CLI, on the OpenAI API.',
    settings:    { sandbox: 'workspace-write' },
    vendor:      {
      provider: 'openai', keyEnv: 'OPENAI_API_KEY', defaultModel: 'gpt-5-codex', policy: 'openai',
    },
  },
  {
    value: 'hermes', label: 'Hermes', description: 'Nous Research Hermes agent.', settings: {}, unavailable: 'Needs the Hermes runtime, which the agent image does not include yet.',
  },
];

// The transports nemo-fabric accepts; Helix takes any string on create but
// fails the deployment on others
export const MCP_TRANSPORTS = ['streamable-http', 'sse', 'stdio'] as const;

export type McpTransport = (typeof MCP_TRANSPORTS)[number];

export interface McpServerRow {
  name:      string;
  transport: McpTransport;
  url:       string; // the command, for stdio
  args:      string; // space separated
}

export interface AgentForm {
  name:           string;
  description:    string;
  harness:        AgentHarness;
  model:          string; // `<workspace>/<model entity>`, as the inference gateway names it
  vendorModel:    string; // the provider's model id, for a vendor harness
  temperature:    number;
  instructions:   string;
  mcpServers:     McpServerRow[];
  blockedTools:   string; // comma or space separated
  maxTurns:       number | string | null; // '' or null when unset (v-model.number)
  timeoutSeconds: number | string | null;
}

/** Model entry for `<workspace>/<model>` through the sandbox's inference.local route. */
export function gatewayModel(model: string, temperature?: number): Record<string, unknown> {
  return {
    provider: 'openai', model, base_url: 'https://inference.local/v1', api_key_env: GATEWAY_KEY, ...(temperature === undefined ? {} : { temperature }),
  };
}

const GATEWAY_KEY = 'INFERENCE_LOCAL_API_KEY';
const GATEWAY_ENV = { [GATEWAY_KEY]: 'not-used' };

const words = (s: string) => s.split(/[\s,]+/).map(w => w.trim()).filter(Boolean);
const positive = (v: unknown) => (v !== '' && v !== null && Number(v) > 0 ? Number(v) : undefined);

export function mcpRowProblem(r: McpServerRow): string | null {
  if (!/^[A-Za-z0-9_-]+$/.test(r.name.trim())) return 'Give the server a name of letters, digits, - or _.';
  if (!r.url.trim()) return r.transport === 'stdio' ? 'Enter the command that starts the server.' : 'Enter the server URL.';
  if (r.transport !== 'stdio' && !/^https?:\/\/\S+$/.test(r.url.trim())) return 'The URL must start with http:// or https://.';

  return null;
}

/**
 * Fabric agent spec for the guided form. `inference.local` is the OpenShell
 * sandbox's route to the Helix inference gateway, which needs no key; the
 * harness still wants one in the named variable.
 */
export function buildFabricConfig(f: AgentForm): Record<string, unknown> {
  const instructions = f.instructions.trim();
  const blocked = words(f.blockedTools);
  const runtime = { max_turns: positive(f.maxTurns), timeout_seconds: positive(f.timeoutSeconds) };
  const servers = Object.fromEntries(f.mcpServers.map(r => [r.name.trim(), {
    transport: r.transport,
    url:       r.url.trim(),
    ...(r.args.trim() ? { args: r.args.trim().split(/\s+/) } : {}),
  }]));

  const h = AGENT_HARNESSES.find(x => x.value === f.harness)!;
  const model = h.vendor ? { provider: h.vendor.provider, model: f.vendorModel.trim() || h.vendor.defaultModel, api_key_env: h.vendor.keyEnv } : gatewayModel(f.model, f.temperature);

  return {
    config_format:   FABRIC_FORMAT,
    name:            f.name,
    ...(f.description.trim() ? { description: f.description.trim() } : {}),
    default_harness: f.harness,
    harnesses:       { [f.harness]: { kind: f.harness, settings: JSON.parse(JSON.stringify(h.settings)) } },
    models:          { default: model },
    ...(instructions ? { instructions: { system: { content: instructions, mode: 'replace' } } } : {}),
    ...(f.mcpServers.length ? { mcp: { servers } } : {}),
    ...(blocked.length ? { tools: { blocked } } : {}),
    ...(runtime.max_turns || runtime.timeout_seconds ? { runtime: JSON.parse(JSON.stringify(runtime)) } : {}),
    ...(h.vendor ? {} : { environment: { env: { ...GATEWAY_ENV } } }),
  };
}

/** Whether every model of a config can be swapped for a gateway model: not for vendor harnesses (Claude Code speaks only the Anthropic API). */
export function usesGatewayModels(config: Record<string, any> | undefined, format?: string | null): boolean {
  if ((format || config?.config_format) !== FABRIC_FORMAT) return true;

  return !AGENT_HARNESSES.find(h => h.value === config?.harnesses?.[config?.default_harness]?.kind)?.vendor;
}

/**
 * The env vars a Fabric config's models read their key from that nothing in
 * the config sets: a deployment needs an environment that provides them.
 */
export function requiredKeyEnvs(config: Record<string, any> | undefined): string[] {
  if (config?.config_format !== FABRIC_FORMAT) return [];
  const set = config.environment?.env || {};
  const models = [...Object.values<any>(config.models || {}), ...Object.values<any>(config.harnesses || {}).map(h => h?.model)];

  return [...new Set(models.map(m => m?.api_key_env).filter((k): k is string => !!k && !(k in set)))].sort();
}

/**
 * A copy of a config with its model swapped for `<workspace>/<model>`. Fabric:
 * every `models.*` entry goes through the gateway, keeping its temperature.
 * NAT: the workflow's LLM, or every LLM when the workflow names none.
 */
export function withModel(config: Record<string, any>, format: string | null | undefined, model: string): Record<string, any> {
  const c = JSON.parse(JSON.stringify(config || {}));

  if ((format || c.config_format) === FABRIC_FORMAT) {
    const models = c.models && Object.keys(c.models).length ? c.models : { default: {} };

    c.models = Object.fromEntries(Object.entries(models).map(([k, m]: [string, any]) => [k, { ...gatewayModel(model, m?.temperature ?? undefined), ...(m?.settings && Object.keys(m.settings).length ? { settings: m.settings } : {}) }]));
    // A harness-level model would override models.default
    for (const h of Object.values<any>(c.harnesses || {})) {
      if (h?.model) h.model = { ...gatewayModel(model, h.model.temperature ?? undefined) };
    }
    c.environment = { ...(c.environment || {}), env: { ...(c.environment?.env || {}), ...GATEWAY_ENV } };

    return c;
  }
  const llms = c.llms || {};
  const target = c.workflow?.llm_name && llms[c.workflow.llm_name] ? [c.workflow.llm_name] : Object.keys(llms);

  for (const k of target) llms[k] = { ...llms[k], model_name: model };

  return c;
}

/** Client-side checks that mirror Helix's spec validator; the first problem found, or null. */
export function fabricConfigProblem(c: Record<string, any> | undefined): string | null {
  if (!c || typeof c !== 'object') return 'The config must be a YAML mapping.';
  if (c.config_format !== FABRIC_FORMAT) return `config_format must be ${ FABRIC_FORMAT }.`;
  if (!c.name) return 'name is required.';
  if (!c.default_harness) return 'default_harness is required.';
  if (!c.harnesses?.[c.default_harness]) return `default_harness ${ c.default_harness } is not one of the harnesses.`;
  if (c.instructions?.system && !String(c.instructions.system.content || '').trim()) return 'instructions.system.content must not be blank.';
  // Helix stores an empty prompts mapping on every agent; only content fails
  if (c.prompts && Object.keys(c.prompts).length) return 'prompts is not supported by Fabric; use instructions.system.';
  for (const [n, m] of Object.entries<any>(c.mcp?.servers || {})) {
    if (!MCP_TRANSPORTS.includes(m?.transport)) return `mcp.servers.${ n }.transport must be one of ${ MCP_TRANSPORTS.join(', ') }.`;
    if (!String(m.url || '').trim()) return `mcp.servers.${ n }.url is required.`;
    if (m.env && Object.keys(m.env).length && m.transport !== 'stdio') return `mcp.servers.${ n }.env is only allowed with stdio.`;
    const both = (m.allowed_tools || []).filter((t: string) => (m.blocked_tools || []).includes(t));

    if (both.length) return `mcp.servers.${ n }: ${ both.join(', ') } is both allowed and blocked.`;
  }
  if (c.tools && Object.keys(c.tools).some(k => k !== 'blocked')) return 'tools only accepts blocked.';
  if (c.tools?.blocked && (!Array.isArray(c.tools.blocked) || c.tools.blocked.some((t: unknown) => typeof t !== 'string'))) return 'tools.blocked must be a list of tool names.';
  for (const k of ['max_turns', 'timeout_seconds']) {
    const v = c.runtime?.[k];

    if (v !== undefined && v !== null && !(Number(v) > 0)) return `runtime.${ k } must be greater than 0.`;
  }
  if (c.runtime?.max_turns && !Number.isInteger(Number(c.runtime.max_turns))) return 'runtime.max_turns must be a whole number.';
  if (c.telemetry?.provider && c.telemetry.provider !== 'relay') return 'telemetry.provider must be relay.';

  return null;
}
