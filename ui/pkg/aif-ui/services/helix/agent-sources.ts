// Ways to create an agent besides the guided form: an uploaded folder, a
// GitHub repository, a bundled sample, a name seen in traces, or a clone.
// Fabric agents keep their files (skills, policy.yaml) in the `{agent}-ethos`
// fileset, created and rolled back the way Helix Studio does it.
import yaml from 'js-yaml';
import { helixFetch, type HelixInstance } from './helix-client';
import { downloadFilesetFile, uploadFilesetFile } from './files';
import { listFilesetFiles } from './system';
import { listTraces } from './intake';
import {
  agentsPath, createAgent, withModel, fabricConfigProblem, FABRIC_FORMAT, type HelixAgent,
} from './agents';
import { ethosFileset } from './agent-policies';
import { EMAIL_SECURITY_TRIAGE_YAML } from './samples/email-security-triage';
import { RANCHER_TROUBLESHOOTING_YAML, RANCHER_TROUBLESHOOTING_FILES } from './samples/rancher-troubleshooting';

const enc = encodeURIComponent;
const filesetsPath = (workspace: string, name?: string) => `/apis/files/v2/workspaces/${ enc(workspace) }/filesets${ name ? `/${ enc(name) }` : '' }`;

async function exists(inst: HelixInstance, path: string): Promise<boolean> {
  try {
    await helixFetch(inst, path);

    return true;
  } catch (e: any) {
    if (e?.status === 404) return false;
    throw e;
  }
}

// ── The ethos fileset ───────────────────────────────────────────────────────

/** The name belongs to an existing agent. */
export class AgentNameTakenError extends Error {}

/** `{agent}-ethos` is left over from a deleted agent; creating again with `replace` deletes it. */
export class OrphanFilesetError extends Error {}

/** Makes sure `{agent}-ethos` is free, deleting a leftover one when `replace` is set. */
export async function claimEthosFileset(inst: HelixInstance, workspace: string, agent: string, replace = false): Promise<void> {
  const fileset = ethosFileset(agent);

  if (!await exists(inst, filesetsPath(workspace, fileset))) return;
  if (await exists(inst, agentsPath(workspace, `agents/${ enc(agent) }`))) {
    throw new AgentNameTakenError(`An agent named ${ agent } already exists. Choose a different name.`);
  }
  if (!replace) {
    throw new OrphanFilesetError(`The fileset ${ fileset } is left over from an earlier agent named ${ agent }. Replace it, or choose a different name.`);
  }
  await helixFetch(inst, filesetsPath(workspace, fileset), { method: 'DELETE' });
}

/** Deletes `{agent}-ethos`, if there is one. Helix keeps it when the agent is deleted. */
export async function deleteEthosFileset(inst: HelixInstance, workspace: string, agent: string): Promise<void> {
  try {
    await helixFetch(inst, filesetsPath(workspace, ethosFileset(agent)), { method: 'DELETE' });
  } catch (e: any) {
    if (e?.status !== 404) throw e;
  }
}

export interface AgentFile { path: string; body: Blob }

async function uploadAll(inst: HelixInstance, workspace: string, fileset: string, files: AgentFile[]): Promise<void> {
  const queue = [...files];

  await Promise.all(Array.from({ length: Math.min(6, queue.length) }, async() => {
    for (let f = queue.shift(); f; f = queue.shift()) await uploadFilesetFile(inst, { workspace, fileset }, f.path, f.body);
  }));
}

export interface FilesetAgentRequest {
  name:            string;
  description?:    string;
  /** The config, or a function that reads it from the new fileset (GitHub). */
  config:          Record<string, any> | ((fileset: string) => Promise<Record<string, any>>);
  files?:          AgentFile[];
  /** Remote storage for the fileset (GitHub); Helix-local when unset. */
  storage?:        Record<string, unknown>;
  replaceOrphan?:  boolean;
}

/**
 * A Fabric agent with its ethos fileset: claim the fileset, create it, upload
 * the files, then create the agent. On failure the fileset is deleted again.
 */
export async function createAgentWithFileset(inst: HelixInstance, workspace: string, req: FilesetAgentRequest): Promise<HelixAgent> {
  const fileset = ethosFileset(req.name);

  await claimEthosFileset(inst, workspace, req.name, req.replaceOrphan);
  await helixFetch(inst, filesetsPath(workspace), {
    method: 'POST',
    body:   JSON.stringify({ name: fileset, description: `Agent files for ${ req.name }`, ...(req.storage ? { storage: req.storage } : {}) }),
  });
  try {
    await uploadAll(inst, workspace, fileset, req.files || []);
    // The agent's name wins over the config's: Helix keys the agent by it
    const config = { ...(typeof req.config === 'function' ? await req.config(fileset) : req.config), name: req.name };
    const problem = fabricConfigProblem(config);
    const description = (req.description || config.description || '').trim();

    if (problem) throw new Error(problem);

    return await createAgent(inst, workspace, {
      name: req.name, config, config_format: FABRIC_FORMAT, ...(description ? { description } : {}),
    });
  } catch (e) {
    await deleteEthosFileset(inst, workspace, req.name).catch(() => undefined);
    throw e;
  }
}

/** Parses an agent.yaml; it must be a nemo-agents-spec-v1 mapping. */
export function parseAgentYaml(text: string): Record<string, any> {
  let doc: unknown;

  try {
    doc = yaml.load(text);
  } catch (e: any) {
    throw new Error(`agent.yaml is not valid YAML: ${ e?.reason || e?.message || e }`);
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('agent.yaml must be a YAML mapping.');
  if ((doc as any).config_format !== FABRIC_FORMAT) throw new Error(`agent.yaml must have config_format: ${ FABRIC_FORMAT }.`);

  return doc as Record<string, any>;
}

/** A name Helix accepts, from free text. */
export function agentSlug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 63);
}

const randomSuffix = () => Math.random().toString(36).slice(2, 8).padEnd(6, '0');

// ── Upload a folder ─────────────────────────────────────────────────────────
// Studio's limits, which mirror what Helix stages into a deployment

export const UPLOAD_LIMITS = { picked: 1000, files: 500, bytes: 900_000 };

const IGNORED_DIRS = new Set(['__pycache__', '.git', '.venv', 'venv', 'node_modules', '.mypy_cache', '.pytest_cache', '.ruff_cache', '.idea', '.vscode']);
const IGNORED_FILES = new Set(['.DS_Store', 'Thumbs.db']);
const IGNORED_EXT = /\.(pyc|pyo|pyd|so|dylib|dll)$/i;

export interface AgentFolder {
  files:   AgentFile[];
  config:  Record<string, any>;
  bytes:   number;
  skipped: number; // ignored by the rules above
}

/**
 * Checks a picked folder (paths as in `webkitRelativePath`): drops the shared
 * root directory and ignored files, enforces the limits, requires a top-level
 * agent.yaml and UTF-8 text.
 */
export async function readAgentFolder(picked: AgentFile[]): Promise<AgentFolder> {
  if (picked.length > UPLOAD_LIMITS.picked) throw new Error(`The folder has more than ${ UPLOAD_LIMITS.picked } files.`);
  const split = picked.map(f => f.path.replace(/^\/+/, '').split('/'));
  const root = split[0]?.[0];
  const shared = split.length > 0 && split.every(s => s.length > 1 && s[0] === root);
  const files: AgentFile[] = [];
  let skipped = 0;

  picked.forEach((f, i) => {
    const parts = shared ? split[i].slice(1) : split[i];
    const base = parts[parts.length - 1];

    if (parts.slice(0, -1).some(d => IGNORED_DIRS.has(d)) || IGNORED_FILES.has(base) || IGNORED_EXT.test(base)) {
      skipped++;
    } else {
      files.push({ path: parts.join('/'), body: f.body });
    }
  });

  const seen = new Set<string>();

  for (const f of files) {
    if (seen.has(f.path)) throw new Error(`${ f.path } appears twice.`);
    seen.add(f.path);
  }
  const bytes = files.reduce((n, f) => n + f.body.size, 0);

  if (files.length > UPLOAD_LIMITS.files) throw new Error(`The folder has ${ files.length } files; the limit is ${ UPLOAD_LIMITS.files }.`);
  if (bytes > UPLOAD_LIMITS.bytes) throw new Error(`The folder holds ${ bytes } bytes; the limit is ${ UPLOAD_LIMITS.bytes }.`);
  const agentYaml = files.find(f => f.path === 'agent.yaml');

  if (!agentYaml) throw new Error('The folder must have an agent.yaml at its top level.');

  const decoder = new TextDecoder('utf-8', { fatal: true });
  let config: Record<string, any> = {};

  for (const f of files.filter(x => x.path !== 'AGENT-SPEC.md')) {
    let text: string;

    try {
      text = decoder.decode(await f.body.arrayBuffer());
    } catch {
      throw new Error(`${ f.path } is not UTF-8 text; Helix can only stage text files.`);
    }
    if (f === agentYaml) config = parseAgentYaml(text);
  }

  return {
    files, config, bytes, skipped,
  };
}

// ── GitHub ──────────────────────────────────────────────────────────────────

export interface GitHubRef { owner: string; repo: string; revision?: string; path?: string }

/**
 * `owner/repo`, `https://github.com/owner/repo[.git]`, `git@github.com:owner/repo.git`
 * or `https://github.com/owner/repo/tree/<ref>/<dir>`, each optionally followed
 * by `@ref` and `#dir`. Null when it is none of those.
 */
export function parseGitHubRef(input: string): GitHubRef | null {
  let rest = input.trim();
  let path: string | undefined;
  let revision: string | undefined;
  const hash = rest.indexOf('#');

  if (hash >= 0) {
    path = rest.slice(hash + 1);
    rest = rest.slice(0, hash);
  }
  rest = rest.replace(/^git@github\.com:/, '').replace(/^(https?:\/\/)?(www\.)?github\.com\//, '');
  const at = rest.lastIndexOf('@');

  if (at >= 0) {
    revision = rest.slice(at + 1);
    rest = rest.slice(0, at);
  }
  const seg = rest.replace(/\/+$/, '').split('/');
  const owner = seg[0];
  const repo = (seg[1] || '').replace(/\.git$/, '');

  if (seg[2] === 'tree' && seg[3]) {
    revision = revision || seg[3];
    path = path ?? seg.slice(4).join('/');
  } else if (seg.length !== 2) {
    return null;
  }
  if (!/^[A-Za-z0-9_.-]+$/.test(owner || '') || !/^[A-Za-z0-9_.-]+$/.test(repo)) return null;
  path = path?.replace(/^\/+|\/+$/g, '');

  return {
    owner, repo, ...(revision ? { revision } : {}), ...(path ? { path } : {}),
  };
}

export function gitHubLabel(r: GitHubRef): string {
  return `${ r.owner }/${ r.repo }${ r.revision ? `@${ r.revision }` : '' }${ r.path ? `#${ r.path }` : '' }`;
}

/** The default agent name: the directory, or else the repository. */
export function gitHubAgentName(r: GitHubRef): string {
  return agentSlug(r.path?.split('/').pop() || r.repo);
}

/** Files-service storage for a GitHub fileset; `tokenSecret` names a workspace secret. */
export function gitHubStorage(r: GitHubRef, tokenSecret?: string): Record<string, string> {
  return {
    type: 'github', owner: r.owner, repo: r.repo, ...(r.revision ? { revision: r.revision } : {}), ...(r.path ? { path: r.path } : {}), ...(tokenSecret ? { token_secret: tokenSecret } : {}),
  };
}

/**
 * The fileset mirrors the repository directory (Helix pins the commit); the
 * config is read from its agent.yaml. The fileset is read-only, so the
 * sandbox policy is the repository's policy.yaml, or Helix's default.
 */
export function createAgentFromGitHub(inst: HelixInstance, workspace: string, req: { name: string; ref: GitHubRef; tokenSecret?: string; replaceOrphan?: boolean }): Promise<HelixAgent> {
  return createAgentWithFileset(inst, workspace, {
    name:          req.name,
    storage:       gitHubStorage(req.ref, req.tokenSecret),
    replaceOrphan: req.replaceOrphan,
    config:        async(fileset) => {
      let blob: Blob;

      try {
        blob = await downloadFilesetFile(inst, { workspace, fileset }, 'agent.yaml');
      } catch (e: any) {
        throw new Error(e?.status === 404 ? `${ gitHubLabel(req.ref) } has no agent.yaml.` : `Could not read agent.yaml from ${ gitHubLabel(req.ref) }: ${ e?.message || e }`);
      }

      return parseAgentYaml(await blob.text());
    },
  });
}

// ── Samples ─────────────────────────────────────────────────────────────────

export interface SampleAgent {
  key:         string;
  label:       string;
  description: string;
  credit:      string;
  yaml:        string;
  /** Extra files for the ethos fileset (skills). */
  files?:      { path: string; text: string }[];
  /** The pre-baked sandbox policy it needs; the default when unset. */
  policy?:     string;
}

export const SAMPLE_AGENTS: SampleAgent[] = [
  {
    key:         'email-security-triage',
    label:       'Email Security Triage',
    description: 'NVIDIA\'s single-turn router with three analyst capabilities: review the selected emails, triage one as phishing or benign, or draft a staff warning.',
    credit:      'From NVIDIA NeMo Helix, Apache-2.0.',
    yaml:        EMAIL_SECURITY_TRIAGE_YAML,
  },
  {
    key:         'rancher-troubleshooting',
    label:       'Rancher Troubleshooting',
    description: 'SUSE\'s cluster assistant: name a Rancher-managed cluster and it reports the cluster, node and pod status, then answers questions about one object (a pod\'s logs, a node\'s pressure) through a read-only Rancher skill.',
    credit:      'From SUSE. Deploy it with an environment that sets RANCHER_TOKEN (a read-only Rancher API token) as a secret; RANCHER_URL defaults to the in-cluster Rancher, and RANCHER_INSECURE=true accepts its self-signed certificate.',
    yaml:        RANCHER_TROUBLESHOOTING_YAML,
    files:       RANCHER_TROUBLESHOOTING_FILES,
    policy:      'rancher',
  },
];

export function sampleAgentFiles(sample: SampleAgent): AgentFile[] {
  return (sample.files || []).map(f => ({ path: f.path, body: new Blob([f.text], { type: 'text/plain' }) }));
}

/**
 * A sample's config for this cluster: its models go through the gateway as
 * `model`, and an explicit ATIF endpoint is dropped so Helix exports the
 * traces to the workspace's Intake itself.
 */
export function sampleAgentConfig(sampleYaml: string, model: string): Record<string, any> {
  const c = withModel(parseAgentYaml(sampleYaml), FABRIC_FORMAT, model);

  if (c.telemetry?.atif?.storage) delete c.telemetry.atif.storage;

  return c;
}

export function sampleAgentName(key: string): string {
  return `${ key }-${ randomSuffix() }`;
}

// ── From traces ─────────────────────────────────────────────────────────────

/** `agent.name` values in the newest 1000 traces that no agent is registered under. */
export async function unregisteredTraceAgents(inst: HelixInstance, workspace: string): Promise<string[]> {
  const page = await listTraces(inst, workspace, { pageSize: 1000, sort: '-started_at' }, 'summary');
  const names = [...new Set((page.data || []).map(t => t.agent_name?.trim()).filter((n): n is string => !!n))].sort();
  const registered = await Promise.all(names.map(n => exists(inst, agentsPath(workspace, `agents/${ enc(n) }`))));

  return names.filter((_, i) => !registered[i]);
}

/**
 * A config-less agent under a traced name, so its traces group under it. It
 * can't be deployed until it gets a config; Helix stores it as a NAT agent.
 */
export function createTraceAgent(inst: HelixInstance, workspace: string, name: string): Promise<HelixAgent> {
  return createAgent(inst, workspace, { name, config: {} });
}

// ── Clone ───────────────────────────────────────────────────────────────────

export function cloneAgentName(source: string): string {
  return `${ source.slice(0, 56) }-${ randomSuffix() }`;
}

/**
 * A copy of an agent, optionally on another model. A Fabric agent's ethos
 * fileset (skills, policy.yaml) is copied into a Helix-local one, so a clone
 * of a GitHub agent no longer follows the repository.
 */
export async function cloneAgent(inst: HelixInstance, workspace: string, source: HelixAgent, req: { name: string; model?: string; replaceOrphan?: boolean }): Promise<HelixAgent> {
  const format = source.config_format || (source.config as any)?.config_format;
  const config = req.model ? withModel(source.config, format, req.model) : JSON.parse(JSON.stringify(source.config || {}));

  if (format !== FABRIC_FORMAT) {
    return createAgent(inst, workspace, {
      name: req.name, config, ...(format ? { config_format: format } : {}), ...(source.description ? { description: source.description } : {}),
    });
  }
  const srcFileset = ethosFileset(source.name);
  const listed = await exists(inst, filesetsPath(workspace, srcFileset)) ? await listFilesetFiles(inst, workspace, srcFileset) : [];
  const files = await Promise.all(listed.map(async f => ({ path: f.path, body: await downloadFilesetFile(inst, { workspace, fileset: srcFileset }, f.path) })));

  return createAgentWithFileset(inst, workspace, {
    name: req.name, description: source.description || undefined, config, files, replaceOrphan: req.replaceOrphan,
  });
}
