// Helix Files: filesets hold job inputs and outputs. Paths are addressed as
// `workspace/fileset#path`; file bodies go up and down as octet streams.
import { helixFetch, helixRawFetch, type HelixInstance } from './helix-client';

export interface FilesetLocation { workspace: string; fileset: string; path: string }

/** `workspace/fileset#path` as used by job results and seed sources. */
export function parseFilesetRef(ref: string): FilesetLocation | null {
  const m = /^([^/#]+)\/([^/#]+)#(.*)$/.exec(ref || '');
  return m ? { workspace: m[1], fileset: m[2], path: m[3].replace(/\/+$/, '') } : null;
}

function filesetPath(loc: Pick<FilesetLocation, 'workspace' | 'fileset'>, rest: string): string {
  return `/apis/files/v2/workspaces/${ encodeURIComponent(loc.workspace) }/filesets/${ encodeURIComponent(loc.fileset) }${ rest }`;
}

export async function listResultFiles(inst: HelixInstance, loc: FilesetLocation): Promise<{ path: string; size?: number }[]> {
  const res = await helixFetch<{ data: { path: string; size?: number }[] }>(inst, filesetPath(loc, `/files?path=${ encodeURIComponent(`${ loc.path }/`) }`));
  return res.data || [];
}

export async function downloadFilesetFile(inst: HelixInstance, loc: Pick<FilesetLocation, 'workspace' | 'fileset'>, path: string): Promise<Blob> {
  const res = await helixRawFetch(inst, filesetPath(loc, `/-/${ path.split('/').map(encodeURIComponent).join('/') }`), { headers: { Accept: '*/*' } });
  return res.blob();
}

/** Creates a fileset; a 409 means it already exists, which is fine for uploads. */
export async function ensureFileset(inst: HelixInstance, workspace: string, name: string, description?: string): Promise<void> {
  try {
    await helixFetch(inst, `/apis/files/v2/workspaces/${ encodeURIComponent(workspace) }/filesets`, {
      method: 'POST',
      body:   JSON.stringify({ name, ...(description ? { description } : {}) }),
    });
  } catch (e: any) {
    if (e?.status !== 409) throw e;
  }
}

/** Uploads one file and returns its `workspace/fileset#path` reference. */
export async function uploadFilesetFile(inst: HelixInstance, loc: Pick<FilesetLocation, 'workspace' | 'fileset'>, path: string, body: Blob): Promise<string> {
  const res = await helixFetch<{ file_ref: string }>(inst, filesetPath(loc, `/-/${ path.split('/').map(encodeURIComponent).join('/') }`), {
    method:  'PUT',
    body,
    headers: { 'Content-Type': 'application/octet-stream' },
  });
  return res.file_ref;
}

/** Column names from the first line of a CSV (double-quoted fields allowed). */
export function csvHeader(text: string): string[] {
  const line = text.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0] || '';
  const cols: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') quoted = false; else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { cols.push(cur.trim()); cur = ''; } else cur += ch;
  }
  cols.push(cur.trim());

  return cols.filter(Boolean);
}
