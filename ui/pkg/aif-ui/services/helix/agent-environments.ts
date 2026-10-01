// Helix agent environments: an environment-spec (env vars, secret refs, MCP
// server fulfilment), a compute-spec (CPU and memory) and an environment that
// binds the two by "workspace/name" ref. A deployment takes an environment ref
// and snapshots it. Helix 0.7 has no update: replace means delete and create.
import { helixFetch, helixList, type HelixInstance, type HelixListParams, type HelixPage } from './helix-client';
import { agentsPath } from './agents';

export interface McpFulfilment { url: string; env?: Record<string, string>; secrets?: Record<string, string> }

export interface AgentEnvironmentSpec {
  name:         string;
  workspace:    string;
  description?: string;
  env?:         Record<string, string>;
  secrets?:     Record<string, string>; // ENV_NAME -> "workspace/secret"
  mcp?:         Record<string, McpFulfilment>;
  created_at?:  string;
}

export interface ComputeResources { limits?: Record<string, string>; requests?: Record<string, string> }

export interface AgentComputeSpec {
  name:         string;
  workspace:    string;
  description?: string;
  resources?:   ComputeResources;
  created_at?:  string;
}

type SpecPart<T> = string | T | null | undefined; // a "workspace/name" ref, inline, or none

export interface AgentEnvironment {
  name:              string;
  workspace:         string;
  description?:      string;
  environment_spec?: SpecPart<Omit<AgentEnvironmentSpec, 'name' | 'workspace'>>;
  compute_spec?:     SpecPart<Omit<AgentComputeSpec, 'name' | 'workspace'>>;
  created_at?:       string;
}

export type EnvironmentKind = 'environments' | 'environment-specs' | 'compute-specs';

export function listEnvironmentEntities<T>(inst: HelixInstance, workspace: string, kind: EnvironmentKind, params?: HelixListParams): Promise<HelixPage<T>> {
  return helixList<T>(inst, agentsPath(workspace, kind), params);
}

export function createEnvironmentEntity<T>(inst: HelixInstance, workspace: string, kind: EnvironmentKind, body: Record<string, unknown>): Promise<T> {
  return helixFetch<T>(inst, agentsPath(workspace, kind), { method: 'POST', body: JSON.stringify(body) });
}

export function deleteEnvironmentEntity(inst: HelixInstance, workspace: string, kind: EnvironmentKind, name: string): Promise<void> {
  return helixFetch<void>(inst, agentsPath(workspace, `${ kind }/${ encodeURIComponent(name) }`), { method: 'DELETE' });
}

export const entityRef = (e: { workspace: string; name: string }) => `${ e.workspace }/${ e.name }`;

// ── Forms ───────────────────────────────────────────────────────────────────
export interface EnvVarRow { name: string; value: string }
export interface SecretRow { name: string; secret: string } // secret: "workspace/name"
export interface McpRow { server: string; url: string; secretEnv: string; secret: string }

export interface EnvironmentSpecForm {
  name:        string;
  description: string;
  env:         EnvVarRow[];
  secrets:     SecretRow[];
  mcp:         McpRow[];
}

export interface ComputeSpecForm {
  name:          string;
  description:   string;
  cpuRequest:    string;
  cpuLimit:      string;
  memoryRequest: string;
  memoryLimit:   string;
}

export interface EnvironmentForm {
  name:            string;
  description:     string;
  environmentSpec: string; // ref, or '' for none
  computeSpec:     string;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CPU = /^(\d+(\.\d+)?|\d+m)$/;
const MEMORY = /^\d+(\.\d+)?(Ki|Mi|Gi|Ti|K|M|G|T)?$/;

/** The first problem with an environment-spec form, or null. */
export function environmentSpecProblem(f: EnvironmentSpecForm): string | null {
  const names = [...f.env.map(r => r.name.trim()), ...f.secrets.map(r => r.name.trim())];

  if (names.some(n => !ENV_NAME.test(n))) return 'Variable names are letters, digits and _, and don\'t start with a digit.';
  if (new Set(names).size < names.length) return 'A variable is set twice (as a value or a secret).';
  if (f.secrets.some(r => !r.secret)) return 'Pick a secret for every secret variable.';
  for (const r of f.mcp) {
    if (!/^[A-Za-z0-9_-]+$/.test(r.server.trim())) return 'MCP server names are letters, digits, - or _, as in the agent.';
    if (!/^https?:\/\/\S+$/.test(r.url.trim())) return `The URL for MCP server ${ r.server } must start with http:// or https://.`;
    if (!!r.secretEnv.trim() !== !!r.secret) return `MCP server ${ r.server }: give both the variable name and the secret, or neither.`;
    if (r.secretEnv.trim() && !ENV_NAME.test(r.secretEnv.trim())) return `MCP server ${ r.server }: the variable name is letters, digits and _.`;
  }
  if (new Set(f.mcp.map(r => r.server.trim())).size < f.mcp.length) return 'An MCP server is listed twice.';

  return null;
}

const rows = <T>(list: T[], key: (r: T) => string, value: (r: T) => string) => Object.fromEntries(list.map(r => [key(r).trim(), value(r)]));

export function buildEnvironmentSpec(f: EnvironmentSpecForm): Record<string, unknown> {
  return {
    name: f.name,
    ...(f.description.trim() ? { description: f.description.trim() } : {}),
    ...(f.env.length ? { env: rows(f.env, r => r.name, r => r.value) } : {}),
    ...(f.secrets.length ? { secrets: rows(f.secrets, r => r.name, r => r.secret) } : {}),
    ...(f.mcp.length ? {
      mcp: Object.fromEntries(f.mcp.map(r => [r.server.trim(), {
        url: r.url.trim(),
        ...(r.secretEnv.trim() ? { secrets: { [r.secretEnv.trim()]: r.secret } } : {}),
      }])),
    } : {}),
  };
}

/** The first problem with a compute-spec form, or null. */
export function computeSpecProblem(f: ComputeSpecForm): string | null {
  const cpu = [f.cpuRequest, f.cpuLimit].map(v => v.trim()).filter(Boolean);
  const memory = [f.memoryRequest, f.memoryLimit].map(v => v.trim()).filter(Boolean);

  if (!cpu.length && !memory.length) return 'Set at least one request or limit.';
  if (cpu.some(v => !CPU.test(v))) return 'CPU is a number of cores (0.5, 2) or millicores (500m).';
  if (memory.some(v => !MEMORY.test(v))) return 'Memory is a Kubernetes quantity, such as 512Mi or 4Gi.';

  return null;
}

export function buildComputeSpec(f: ComputeSpecForm): Record<string, unknown> {
  const pick = (cpu: string, memory: string) => JSON.parse(JSON.stringify({ cpu: cpu.trim() || undefined, memory: memory.trim() || undefined }));
  const requests = pick(f.cpuRequest, f.memoryRequest);
  const limits = pick(f.cpuLimit, f.memoryLimit);

  return {
    name:      f.name,
    ...(f.description.trim() ? { description: f.description.trim() } : {}),
    resources: { ...(Object.keys(limits).length ? { limits } : {}), ...(Object.keys(requests).length ? { requests } : {}) },
  };
}

export function buildEnvironment(f: EnvironmentForm): Record<string, unknown> {
  return {
    name: f.name,
    ...(f.description.trim() ? { description: f.description.trim() } : {}),
    ...(f.environmentSpec ? { environment_spec: f.environmentSpec } : {}),
    ...(f.computeSpec ? { compute_spec: f.computeSpec } : {}),
  };
}

/** The variables an environment provides (plain or secret), resolving its spec ref against `specs`. */
export function environmentVariables(env: AgentEnvironment | undefined, specs: AgentEnvironmentSpec[]): string[] {
  const part = env?.environment_spec;
  const spec = typeof part === 'string' ? specs.find(s => entityRef(s) === part || s.name === part) : part;

  return spec ? [...Object.keys(spec.env || {}), ...Object.keys(spec.secrets || {})] : [];
}

/** One line for a ref-or-inline spec part. */
export function specPartLabel(part: SpecPart<unknown>): string {
  if (!part) return '—';

  return typeof part === 'string' ? part : 'inline';
}

/** One line for compute resources, e.g. `cpu 500m–2 · memory 1Gi–4Gi`. */
export function resourcesLabel(r: ComputeResources | undefined): string {
  const one = (k: string) => {
    const req = r?.requests?.[k];
    const lim = r?.limits?.[k];

    if (!req && !lim) return null;

    return `${ k } ${ req && lim ? `${ req }–${ lim }` : req ? `≥ ${ req }` : `≤ ${ lim }` }`;
  };

  return ['cpu', 'memory'].map(one).filter(Boolean).join(' · ') || '—';
}
