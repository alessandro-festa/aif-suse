import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import yaml from 'js-yaml';
import {
  SANDBOX_POLICIES, buildCustomPolicy, ruleProblem, saveAgentPolicy,
} from '../agent-policies';
import type { HelixInstance } from '../helix-client';

const inst: HelixInstance = {
  workloadName: 'h', workloadNamespace: 'h-system', displayName: 'h', blueprintName: 'b', blueprintVersion: '1',
  phase: 'Running', clusterId: 'local', namespace: 'nemo-helix', releaseName: 'nemo-helix', service: 'nemo-helix-api', port: 8080,
};
const BASE = '/k8s/clusters/local/api/v1/namespaces/nemo-helix/services/http:nemo-helix-api:8080/proxy';
const POLICY_DIR = resolve(__dirname, '../../../../../../build/helix-fabric-agent/policies');

afterEach(() => vi.unstubAllGlobals());

describe('SANDBOX_POLICIES', () => {
  it.each(SANDBOX_POLICIES.map(p => [p.key, p.policy]))('%s matches build/helix-fabric-agent/policies', (key, policy) => {
    expect(policy).toEqual(yaml.load(readFileSync(resolve(POLICY_DIR, `${ key }.yaml`), 'utf8')));
  });
});

describe('buildCustomPolicy', () => {
  it('builds one rule per host, passthrough or HTTP-filtered', () => {
    const p = buildCustomPolicy([
      { host: ' API.Example.com ', port: 443, access: 'any', binaries: ['python'] },
      { host: 'pypi.org', port: 443, access: 'read-only', binaries: ['curl', 'python'] },
    ]);

    expect(p.filesystem_policy).toEqual(SANDBOX_POLICIES[0].policy.filesystem_policy);
    expect(p.network_policies).toEqual({
      rule_1: {
        name:      'allow-api-example-com',
        endpoints: [{ host: 'api.example.com', port: 443, enforcement: 'enforce' }],
        binaries:  [{ path: '/usr/bin/python3.13' }],
      },
      rule_2: {
        name:      'allow-pypi-org',
        endpoints: [{
          host: 'pypi.org', port: 443, enforcement: 'enforce', protocol: 'rest', access: 'read-only',
        }],
        binaries: [{ path: '/usr/bin/python3.13' }, { path: '/usr/bin/curl' }],
      },
    });
  });

  it('flags incomplete rules', () => {
    const ok = {
      host: 'api.example.com', port: 443, access: 'any' as const, binaries: ['python'],
    };

    expect(ruleProblem(ok)).toBeNull();
    expect(ruleProblem({ ...ok, host: 'https://x' })).toMatch(/host/);
    expect(ruleProblem({ ...ok, port: 0 })).toMatch(/port/);
    expect(ruleProblem({ ...ok, binaries: [] })).toMatch(/program/);
  });
});

describe('saveAgentPolicy', () => {
  it('creates the ethos fileset and uploads policy.yaml', async() => {
    const fetchMock = vi.fn(async(url: string) => new Response(
      url.endsWith('/filesets') ? '{"detail":"exists"}' : '{"file_ref":"default/triage-ethos#policy.yaml"}',
      { status: url.endsWith('/filesets') ? 409 : 200 },
    ));

    vi.stubGlobal('fetch', fetchMock);
    await saveAgentPolicy(inst, 'default', 'triage', SANDBOX_POLICIES[3].policy);
    const [create, upload] = fetchMock.mock.calls as unknown as [string, RequestInit][];

    expect(create[0]).toBe(`${ BASE }/apis/files/v2/workspaces/default/filesets`);
    expect(JSON.parse(String(create[1].body)).name).toBe('triage-ethos');
    expect(upload[0]).toBe(`${ BASE }/apis/files/v2/workspaces/default/filesets/triage-ethos/-/policy.yaml`);
    expect(upload[1].method).toBe('PUT');
    expect(yaml.load(await (upload[1].body as Blob).text())).toEqual(SANDBOX_POLICIES[3].policy);
  });
});
