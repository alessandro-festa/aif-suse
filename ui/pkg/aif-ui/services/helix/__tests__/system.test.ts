import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  createFileset, deleteFilesetFile, filesetSource, isWritableFileset, formatBytes,
  listPlatformJobs, jobSourceLabel, jobStatusColor,
  updateSecret, createWorkspace, addMember, updateMember, removeMember, primaryRole,
} from '../system';
import { createSecret } from '../models';
import type { HelixInstance } from '../helix-client';

const inst: HelixInstance = {
  workloadName: 'h', workloadNamespace: 'h-system', displayName: 'h', blueprintName: 'b', blueprintVersion: '1',
  phase: 'Running', clusterId: 'local', namespace: 'nemo-helix', releaseName: 'nemo-helix', service: 'nemo-helix-api', port: 8080,
};

const BASE = '/k8s/clusters/local/api/v1/namespaces/nemo-helix/services/http:nemo-helix-api:8080/proxy';

function stubFetch(body: unknown = {}, status = 200) {
  const fn = vi.fn().mockResolvedValue({ ok: true, status, json: () => Promise.resolve(body) });
  vi.stubGlobal('fetch', fn);
  return fn;
}

const call = (fn: ReturnType<typeof vi.fn>, i = 0) => ({
  url:  fn.mock.calls[i][0] as string,
  init: fn.mock.calls[i][1] as RequestInit,
  body: fn.mock.calls[i][1]?.body ? JSON.parse(fn.mock.calls[i][1].body as string) : undefined,
});

afterEach(() => vi.unstubAllGlobals());

describe('filesets', () => {
  it('creates a local fileset with purpose and optional description', async() => {
    const fn = stubFetch({ name: 'f' });
    await createFileset(inst, 'default', { name: 'f', purpose: 'dataset' });
    const c = call(fn);
    expect(c.url).toBe(`${ BASE }/apis/files/v2/workspaces/default/filesets`);
    expect(c.init.method).toBe('POST');
    expect(c.body).toEqual({ name: 'f', purpose: 'dataset' });
  });

  it('deletes a nested file path segment by segment', async() => {
    const fn = stubFetch(undefined, 204);
    await deleteFilesetFile(inst, 'default', 'f', 'dir/a b.jsonl');
    expect(call(fn).url).toBe(`${ BASE }/apis/files/v2/workspaces/default/filesets/f/-/dir/a%20b.jsonl`);
    expect(call(fn).init.method).toBe('DELETE');
  });

  it('describes the storage source', () => {
    expect(filesetSource({ type: 'huggingface', repo_id: 'Qwen/Qwen2.5-0.5B' })).toBe('huggingface · Qwen/Qwen2.5-0.5B');
    expect(filesetSource({ type: 'huggingface', repo_id: 'o/r', revision: 'main' })).toBe('huggingface · o/r@main');
    expect(filesetSource({ type: 'github', owner: 'o', repo: 'r', path: 'models' })).toBe('github · o/r/models');
    expect(filesetSource({ type: 's3', bucket: 'b', prefix: 'p' })).toBe('s3 · b/p');
    expect(filesetSource({ type: 'local', path: '/vol/files/x' })).toBe('local');
    expect(filesetSource(undefined)).toBe('—');
  });

  it('only allows writes to local filesets', () => {
    expect(isWritableFileset({ storage: { type: 'local' } })).toBe(true);
    expect(isWritableFileset({ storage: { type: 'huggingface' } })).toBe(false);
  });

  it('formats sizes', () => {
    expect(formatBytes(112)).toBe('112 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(269 * 1024 * 1024)).toBe('269 MB');
    expect(formatBytes(undefined)).toBe('—');
  });
});

describe('platform jobs', () => {
  it('lists newest first and passes filters', async() => {
    const fn = stubFetch({ data: [], pagination: {} });
    await listPlatformJobs(inst, 'default', { pageSize: 20, filter: { source: 'nemo-auditor' } });
    expect(call(fn).url).toBe(`${ BASE }/apis/jobs/v2/workspaces/default/jobs?page_size=20&sort=-created_at&filter%5Bsource%5D=nemo-auditor`);
  });

  it('labels sources', () => {
    expect(jobSourceLabel('nemo-evaluator')).toBe('Evaluator');
    expect(jobSourceLabel('nemo-data-designer-plugin')).toBe('Data Designer');
    expect(jobSourceLabel('models-system')).toBe('Models System');
    expect(jobSourceLabel(undefined)).toBe('—');
  });

  it('colours statuses', () => {
    expect(jobStatusColor('completed')).toBe('bg-success');
    expect(jobStatusColor('error')).toBe('bg-error');
    expect(jobStatusColor('cancelling')).toBe('bg-warning');
    expect(jobStatusColor('active')).toBe('bg-info');
  });
});

describe('secrets', () => {
  it('creates with an optional description', async() => {
    const fn = stubFetch({});
    await createSecret(inst, 'default', 'hf-token', 's3cr3t', 'HF read token');
    expect(call(fn).body).toEqual({ name: 'hf-token', value: 's3cr3t', description: 'HF read token' });
    await createSecret(inst, 'default', 'k', 'v');
    expect(call(fn, 1).body).toEqual({ name: 'k', value: 'v' });
  });

  it('patches the value', async() => {
    const fn = stubFetch({});
    await updateSecret(inst, 'default', 'hf-token', { value: 'new' });
    expect(call(fn).url).toBe(`${ BASE }/apis/secrets/v2/workspaces/default/secrets/hf-token`);
    expect(call(fn).init.method).toBe('PATCH');
    expect(call(fn).body).toEqual({ value: 'new' });
  });
});

describe('workspaces and members', () => {
  it('creates a workspace', async() => {
    const fn = stubFetch({});
    await createWorkspace(inst, { name: 'ml-team' });
    expect(call(fn).url).toBe(`${ BASE }/apis/entities/v2/workspaces`);
    expect(call(fn).body).toEqual({ name: 'ml-team' });
  });

  it('adds, updates and removes members with one role', async() => {
    const fn = stubFetch({});
    await addMember(inst, 'ml-team', 'user@example.com', 'Editor');
    await updateMember(inst, 'ml-team', 'user@example.com', 'Admin');
    await removeMember(inst, 'ml-team', '*');
    expect(call(fn, 0).body).toEqual({ principal: 'user@example.com', roles: ['Editor'] });
    expect(call(fn, 1).url).toBe(`${ BASE }/apis/entities/v2/workspaces/ml-team/members/user%40example.com`);
    expect(call(fn, 1).init.method).toBe('PUT');
    expect(call(fn, 1).body).toEqual({ roles: ['Admin'] });
    expect(call(fn, 2).url).toBe(`${ BASE }/apis/entities/v2/workspaces/ml-team/members/*`);
    expect(call(fn, 2).init.method).toBe('DELETE');
  });

  it('picks the strongest role', () => {
    expect(primaryRole(['Viewer', 'Admin'])).toBe('Admin');
    expect(primaryRole(['Editor'])).toBe('Editor');
    expect(primaryRole([])).toBe('Viewer');
    expect(primaryRole(undefined)).toBe('Viewer');
  });
});
