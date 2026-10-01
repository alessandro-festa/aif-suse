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
