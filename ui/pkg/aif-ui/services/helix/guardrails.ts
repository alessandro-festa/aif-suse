// Helix guardrails: NeMo Guardrails configs (RailsConfig documents) stored per
// workspace, and ad-hoc checks that run a config's rails over a message list.
import { helixFetch, helixList, type HelixInstance, type HelixListParams, type HelixPage } from './helix-client';
import type { ChatMessage } from './models';

export interface GuardrailConfig {
  name:         string;
  workspace:    string;
  description?: string | null;
  data:         Record<string, unknown>;
  created_at?:  string;
  updated_at?:  string;
}

export interface GuardrailCheckResult {
  status:           string;
  rails_status?:    Record<string, { status: string }>;
  guardrails_data?: {
    log?: {
      activated_rails?: { type?: string; name?: string; decisions?: string[]; stop?: boolean }[];
      stats?:           { total_duration?: number; llm_calls_count?: number; llm_calls_total_tokens?: number };
    };
  };
}

// `system` holds the configs shipped with Helix; they are read-only here
export const SYSTEM_WORKSPACE = 'system';

function configsPath(workspace: string, name?: string): string {
  const base = `/apis/guardrails/v2/workspaces/${ encodeURIComponent(workspace) }/configs`;
  return name ? `${ base }/${ encodeURIComponent(name) }` : base;
}

export function listConfigs(inst: HelixInstance, workspace: string, params?: HelixListParams): Promise<HelixPage<GuardrailConfig>> {
  return helixList<GuardrailConfig>(inst, configsPath(workspace), params);
}

export function createConfig(inst: HelixInstance, workspace: string, body: { name: string; description?: string; data: Record<string, unknown> }): Promise<GuardrailConfig> {
  return helixFetch<GuardrailConfig>(inst, configsPath(workspace), { method: 'POST', body: JSON.stringify(body) });
}

export function updateConfig(inst: HelixInstance, workspace: string, name: string, patch: { description?: string; data?: Record<string, unknown> }): Promise<GuardrailConfig> {
  return helixFetch<GuardrailConfig>(inst, configsPath(workspace, name), { method: 'PATCH', body: JSON.stringify(patch) });
}

export function deleteConfig(inst: HelixInstance, workspace: string, name: string): Promise<void> {
  return helixFetch<void>(inst, configsPath(workspace, name), { method: 'DELETE' });
}

/** `workspace/name`, the form checks and virtual models reference a config by. */
export function configRef(c: Pick<GuardrailConfig, 'workspace' | 'name'>): string {
  return `${ c.workspace }/${ c.name }`;
}

/** Run a config's rails over messages. The main model is `workspace/model`. */
export function runCheck(inst: HelixInstance, workspace: string, model: string, messages: ChatMessage[], config: string): Promise<GuardrailCheckResult> {
  return helixFetch<GuardrailCheckResult>(inst, `/apis/guardrails/v2/workspaces/${ encodeURIComponent(workspace) }/checks`, {
    method: 'POST',
    body:   JSON.stringify({ model, messages, guardrails: { config_id: config } }),
  });
}

/** The input and output rail flows a config enables, for list summaries. */
export function railFlows(data: Record<string, any> | undefined): { input: string[]; output: string[] } {
  const rails = data?.rails || {};
  const flows = (x: any): string[] => (Array.isArray(x?.flows) ? x.flows.filter((f: unknown) => typeof f === 'string') : []);
  return { input: flows(rails.input), output: flows(rails.output) };
}
