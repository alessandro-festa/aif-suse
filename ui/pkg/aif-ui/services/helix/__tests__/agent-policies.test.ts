import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import yaml from 'js-yaml';
import {
  SANDBOX_POLICIES, buildCustomPolicy, ruleProblem, policyFile,
} from '../agent-policies';
const POLICY_DIR = resolve(__dirname, '../../../../../../build/helix-fabric-agent/policies');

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
      helix_intake: SANDBOX_POLICIES[0].policy.network_policies.helix_intake,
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

describe('policyFile', () => {
  it('dumps the policy as policy.yaml', async() => {
    const f = policyFile(SANDBOX_POLICIES[3].policy);

    expect(f.path).toBe('policy.yaml');
    expect(yaml.load(await f.body.text())).toEqual(SANDBOX_POLICIES[3].policy);
  });
});
