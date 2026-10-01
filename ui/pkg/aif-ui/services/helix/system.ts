// Helix platform resources behind the System pages: filesets and their files,
// the platform jobs list (every capability's jobs, tagged by `source`),
// secrets, and workspaces with their members.
import {
  helixFetch, helixJobs, helixList,
  type HelixInstance, type HelixListParams, type HelixPage,
} from './helix-client';
import type { JobLogPage } from './evaluations';

const ws = (workspace: string) => encodeURIComponent(workspace);

// ── Filesets ────────────────────────────────────────────────────────────────

export type FilesetPurpose = 'dataset' | 'environment' | 'generic' | 'model';

export const FILESET_PURPOSES: FilesetPurpose[] = ['generic', 'dataset', 'model', 'environment'];

export interface HelixFileset {
  id:           string;
  name:         string;
  workspace:    string;
  description?: string;
  purpose:      FilesetPurpose;
  storage:      { type: string; [key: string]: any };
  created_at?:  string;
  updated_at?:  string;
}

export interface HelixFile {
  file_ref:      string;
  file_url:      string;
  path:          string;
  size:          number;
  cache_status?: string;
}

const filesetsPath = (workspace: string) => `/apis/files/v2/workspaces/${ ws(workspace) }/filesets`;

export function listFilesets(inst: HelixInstance, workspace: string, params?: HelixListParams): Promise<HelixPage<HelixFileset>> {
  return helixList<HelixFileset>(inst, filesetsPath(workspace), params);
}

/** A fileset on Helix's own storage (the jobs PVC); uploads go into it. */
export function createFileset(inst: HelixInstance, workspace: string, body: { name: string; description?: string; purpose: FilesetPurpose }): Promise<HelixFileset> {
  return helixFetch<HelixFileset>(inst, filesetsPath(workspace), {
    method: 'POST',
    body:   JSON.stringify({ name: body.name, purpose: body.purpose, ...(body.description ? { description: body.description } : {}) }),
  });
}

/** Fails while a model entity references the fileset; local storage loses its files. */
export function getFileset(inst: HelixInstance, workspace: string, name: string): Promise<HelixFileset> {
  return helixFetch<HelixFileset>(inst, `${ filesetsPath(workspace) }/${ encodeURIComponent(name) }`);
}

/** Re-resolve a GitHub fileset's branch or tag to its current commit; running deployments keep theirs. */
export function refreshFileset(inst: HelixInstance, workspace: string, name: string): Promise<HelixFileset> {
  return helixFetch<HelixFileset>(inst, `${ filesetsPath(workspace) }/${ encodeURIComponent(name) }/refresh`, { method: 'POST' });
}

export function deleteFileset(inst: HelixInstance, workspace: string, name: string): Promise<void> {
  return helixFetch<void>(inst, `${ filesetsPath(workspace) }/${ encodeURIComponent(name) }`, { method: 'DELETE' });
}

export async function listFilesetFiles(inst: HelixInstance, workspace: string, fileset: string): Promise<HelixFile[]> {
  const res = await helixFetch<{ data: HelixFile[] }>(inst, `${ filesetsPath(workspace) }/${ encodeURIComponent(fileset) }/files`);
  return res.data || [];
}

export function deleteFilesetFile(inst: HelixInstance, workspace: string, fileset: string, path: string): Promise<void> {
  return helixFetch<void>(inst, `${ filesetsPath(workspace) }/${ encodeURIComponent(fileset) }/-/${ path.split('/').map(encodeURIComponent).join('/') }`, { method: 'DELETE' });
}

/** Where a fileset's bytes live, in one line (e.g. `huggingface · org/repo`). */
export function filesetSource(storage: HelixFileset['storage'] | undefined): string {
  switch (storage?.type) {
    case 'huggingface': return `huggingface · ${ storage.repo_id }${ storage.revision ? `@${ storage.revision }` : '' }`;
    case 'github':      return `github · ${ storage.owner }/${ storage.repo }${ storage.path ? `/${ storage.path }` : '' }`;
    case 'ngc':         return `ngc · ${ [storage.org, storage.team, storage.target].filter(Boolean).join('/') }`;
    case 's3':          return `s3 · ${ storage.bucket }${ storage.prefix ? `/${ storage.prefix }` : '' }`;
    case 'local':       return 'local';
    default:            return storage?.type || '—';
  }
}

/** Only Helix-local filesets accept uploads and file deletes; the rest mirror a remote. */
export function isWritableFileset(f: Pick<HelixFileset, 'storage'>): boolean {
  return f.storage?.type === 'local';
}

export function formatBytes(n: number | undefined): string {
  if (n === undefined || n === null) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return i === 0 ? `${ v } B` : `${ v.toFixed(v < 10 ? 1 : 0) } ${ units[i] }`;
}

// ── Jobs ────────────────────────────────────────────────────────────────────

export interface PlatformJob {
  id:             string;
  name:           string;
  workspace:      string;
  source:         string;
  status:         string;
  description?:   string;
  status_details?: Record<string, any>;
  error_details?:  Record<string, any> | null;
  created_at?:    string;
  updated_at?:    string;
}

export function platformJobs(inst: HelixInstance, workspace: string) {
  return helixJobs(inst, 'jobs', workspace);
}

export function listPlatformJobs(inst: HelixInstance, workspace: string, params?: HelixListParams): Promise<HelixPage<PlatformJob>> {
  return platformJobs(inst, workspace).list<PlatformJob>({ sort: '-created_at', ...params });
}

export function platformJobLogs(inst: HelixInstance, workspace: string, job: string, pageCursor?: string): Promise<JobLogPage> {
  return platformJobs(inst, workspace).logs<JobLogPage>(job, pageCursor);
}

export function deletePlatformJob(inst: HelixInstance, workspace: string, name: string): Promise<void> {
  return helixFetch<void>(inst, `/apis/jobs/v2/workspaces/${ ws(workspace) }/jobs/${ encodeURIComponent(name) }`, { method: 'DELETE' });
}

/**
 * `source` is the owning service, e.g. `nemo-evaluator`, `nemo-data-designer-plugin`
 * or `models-system`; drop the `nemo-` / `-plugin` affixes and title-case it.
 */
export function jobSourceLabel(source: string | undefined): string {
  if (!source) return '—';
  const words = source.replace(/^nemo-/, '').replace(/-plugin$/, '').split('-').filter(Boolean);

  return words.map(w => w[0].toUpperCase() + w.slice(1)).join(' ') || source;
}

export function jobStatusColor(status: string | undefined): string {
  switch (status) {
    case 'completed':  return 'bg-success';
    case 'error':      return 'bg-error';
    case 'cancelled':
    case 'cancelling': return 'bg-warning';
    default:           return 'bg-info';
  }
}

// ── Secrets ─────────────────────────────────────────────────────────────────
// Values are write-only: the API never returns them.

export interface HelixSecret {
  name:         string;
  workspace:    string;
  description?: string;
  created_at?:  string;
  updated_at?:  string;
}

const secretsPath = (workspace: string) => `/apis/secrets/v2/workspaces/${ ws(workspace) }/secrets`;

export function listSecrets(inst: HelixInstance, workspace: string, params?: HelixListParams): Promise<HelixPage<HelixSecret>> {
  return helixList<HelixSecret>(inst, secretsPath(workspace), params);
}

export function updateSecret(inst: HelixInstance, workspace: string, name: string, patch: { value?: string; description?: string }): Promise<HelixSecret> {
  return helixFetch<HelixSecret>(inst, `${ secretsPath(workspace) }/${ encodeURIComponent(name) }`, { method: 'PATCH', body: JSON.stringify(patch) });
}

export function deleteSecret(inst: HelixInstance, workspace: string, name: string): Promise<void> {
  return helixFetch<void>(inst, `${ secretsPath(workspace) }/${ encodeURIComponent(name) }`, { method: 'DELETE' });
}

// ── Workspaces and members ──────────────────────────────────────────────────
// Helix has no workspace delete. Members only matter once Helix auth is on;
// with auth off (v1) the seeded `*` Editor binding lets everyone in.

export interface HelixWorkspaceDetail {
  id:           string;
  name:         string;
  description?: string;
  created_at?:  string;
  created_by?:  string;
}

export interface WorkspaceMember {
  principal:   string;
  roles:       string[];
  granted_at?: string;
  granted_by?: string;
}

export const WORKSPACE_ROLES = ['Viewer', 'Editor', 'Admin'] as const;

export type WorkspaceRole = (typeof WORKSPACE_ROLES)[number];

export const WORKSPACE_ROLE_DESCRIPTIONS: Record<WorkspaceRole, string> = {
  Viewer: 'View all resources.',
  Editor: 'Create, modify and delete resources.',
  Admin:  'Full control over resources, users and access.',
};

const workspacesPath = '/apis/entities/v2/workspaces';

export function listWorkspaces(inst: HelixInstance, params?: HelixListParams): Promise<HelixPage<HelixWorkspaceDetail>> {
  return helixList<HelixWorkspaceDetail>(inst, workspacesPath, params);
}

export function createWorkspace(inst: HelixInstance, body: { name: string; description?: string }): Promise<HelixWorkspaceDetail> {
  return helixFetch<HelixWorkspaceDetail>(inst, workspacesPath, {
    method: 'POST',
    body:   JSON.stringify({ name: body.name, ...(body.description ? { description: body.description } : {}) }),
  });
}

const membersPath = (workspace: string) => `${ workspacesPath }/${ ws(workspace) }/members`;

export async function listMembers(inst: HelixInstance, workspace: string): Promise<WorkspaceMember[]> {
  const res = await helixFetch<{ data: WorkspaceMember[] }>(inst, membersPath(workspace));
  return res.data || [];
}

export function addMember(inst: HelixInstance, workspace: string, principal: string, role: WorkspaceRole): Promise<WorkspaceMember> {
  return helixFetch<WorkspaceMember>(inst, membersPath(workspace), { method: 'POST', body: JSON.stringify({ principal, roles: [role] }) });
}

export function updateMember(inst: HelixInstance, workspace: string, principal: string, role: WorkspaceRole): Promise<WorkspaceMember> {
  return helixFetch<WorkspaceMember>(inst, `${ membersPath(workspace) }/${ encodeURIComponent(principal) }`, { method: 'PUT', body: JSON.stringify({ roles: [role] }) });
}

export function removeMember(inst: HelixInstance, workspace: string, principal: string): Promise<void> {
  return helixFetch<void>(inst, `${ membersPath(workspace) }/${ encodeURIComponent(principal) }`, { method: 'DELETE' });
}

/** The strongest role a member holds, for a single-choice editor. */
export function primaryRole(roles: string[] | undefined): WorkspaceRole {
  for (const r of [...WORKSPACE_ROLES].reverse()) {
    if (roles?.includes(r)) return r;
  }

  return 'Viewer';
}
