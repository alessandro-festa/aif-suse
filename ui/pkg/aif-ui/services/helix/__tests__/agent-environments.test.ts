import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  buildEnvironmentSpec, buildComputeSpec, buildEnvironment, environmentSpecProblem, computeSpecProblem, environmentVariables,
  resourcesLabel, createEnvironmentEntity, deleteEnvironmentEntity,
} from '../agent-environments';
import type { HelixInstance } from '../helix-client';

const inst: HelixInstance = {
  workloadName: 'h', workloadNamespace: 'h-system', displayName: 'h', blueprintName: 'b', blueprintVersion: '1',
  phase: 'Running', clusterId: 'local', namespace: 'nemo-helix', releaseName: 'nemo-helix', service: 'nemo-helix-api', port: 8080,
};
const BASE = '/k8s/clusters/local/api/v1/namespaces/nemo-helix/services/http:nemo-helix-api:8080/proxy/apis/agents/v2/workspaces/default';

afterEach(() => vi.unstubAllGlobals());

const spec = {
  name: 'claude-keys', description: '', env: [], secrets: [], mcp: [],
};

describe('environment specs', () => {
  it('builds secrets, variables and MCP fulfilment', () => {
    expect(buildEnvironmentSpec({
      ...spec,
      description: ' Keys ',
      env:         [{ name: ' LOG_LEVEL ', value: 'debug' }],
      secrets:     [{ name: 'ANTHROPIC_API_KEY', secret: 'default/anthropic' }],
      mcp:         [{ server: 'docs', url: ' https://mcp.example.com/mcp ', secretEnv: 'DOCS_TOKEN', secret: 'default/docs' }, { server: 'web', url: 'http://web:8000/mcp', secretEnv: '', secret: '' }],
    })).toEqual({
      name:        'claude-keys',
      description: 'Keys',
      env:         { LOG_LEVEL: 'debug' },
      secrets:     { ANTHROPIC_API_KEY: 'default/anthropic' },
      mcp:         {
        docs: { url: 'https://mcp.example.com/mcp', secrets: { DOCS_TOKEN: 'default/docs' } },
        web:  { url: 'http://web:8000/mcp' },
      },
    });
    expect(buildEnvironmentSpec(spec)).toEqual({ name: 'claude-keys' });
  });

  it('checks the form', () => {
    expect(environmentSpecProblem(spec)).toBeNull();
    expect(environmentSpecProblem({ ...spec, env: [{ name: '1A', value: '' }] })).toMatch(/digit/);
    expect(environmentSpecProblem({ ...spec, env: [{ name: 'A', value: '' }], secrets: [{ name: 'A', secret: 'default/s' }] })).toMatch(/twice/);
    expect(environmentSpecProblem({ ...spec, secrets: [{ name: 'A', secret: '' }] })).toMatch(/Pick a secret/);
    expect(environmentSpecProblem({ ...spec, mcp: [{ server: 'docs', url: 'mcp.example.com', secretEnv: '', secret: '' }] })).toMatch(/http/);
    expect(environmentSpecProblem({ ...spec, mcp: [{ server: 'docs', url: 'http://x', secretEnv: 'T', secret: '' }] })).toMatch(/both/);
    expect(environmentSpecProblem({ ...spec, mcp: [{ server: 'd', url: 'http://x', secretEnv: '', secret: '' }, { server: 'd', url: 'http://y', secretEnv: '', secret: '' }] })).toMatch(/twice/);
  });
});

describe('compute specs', () => {
  const c = {
    name: 'small', description: '', cpuRequest: '500m', cpuLimit: '2', memoryRequest: '', memoryLimit: '4Gi',
  };

  it('builds requests and limits, leaving out blanks', () => {
    expect(buildComputeSpec(c)).toEqual({ name: 'small', resources: { limits: { cpu: '2', memory: '4Gi' }, requests: { cpu: '500m' } } });
    expect(resourcesLabel({ limits: { cpu: '2', memory: '4Gi' }, requests: { cpu: '500m' } })).toBe('cpu 500m–2 · memory ≤ 4Gi');
    expect(resourcesLabel(undefined)).toBe('—');
  });

  it('checks quantities', () => {
    expect(computeSpecProblem(c)).toBeNull();
    expect(computeSpecProblem({ ...c, cpuRequest: '', cpuLimit: '', memoryLimit: '' })).toMatch(/at least one/);
    expect(computeSpecProblem({ ...c, cpuLimit: '2 cores' })).toMatch(/CPU/);
    expect(computeSpecProblem({ ...c, memoryLimit: '4GB' })).toMatch(/Memory/);
  });
});

describe('environments', () => {
  it('binds specs by ref', () => {
    expect(buildEnvironment({
      name: 'claude', description: '', environmentSpec: 'default/claude-keys', computeSpec: '',
    })).toEqual({ name: 'claude', environment_spec: 'default/claude-keys' });
  });

  it('lists the variables an environment provides, ref or inline', () => {
    const specs = [{ name: 'keys', workspace: 'default', secrets: { ANTHROPIC_API_KEY: 'default/a' }, env: { X: '1' } }];

    expect(environmentVariables({ name: 'e', workspace: 'default', environment_spec: 'default/keys' }, specs)).toEqual(['X', 'ANTHROPIC_API_KEY']);
    expect(environmentVariables({ name: 'e', workspace: 'default', environment_spec: { secrets: { OPENAI_API_KEY: 'default/o' } } }, specs)).toEqual(['OPENAI_API_KEY']);
    expect(environmentVariables({ name: 'e', workspace: 'default', environment_spec: 'default/gone' }, specs)).toEqual([]);
    expect(environmentVariables(undefined, specs)).toEqual([]);
  });

  it('creates and deletes through the agents API', async() => {
    const fetchMock = vi.fn(async() => new Response('{}', { status: 201 }));

    vi.stubGlobal('fetch', fetchMock);
    await createEnvironmentEntity(inst, 'default', 'compute-specs', { name: 'small' });
    await deleteEnvironmentEntity(inst, 'default', 'environments', 'a b');
    expect((fetchMock.mock.calls as any[])[0][0]).toBe(`${ BASE }/compute-specs`);
    expect((fetchMock.mock.calls as any[])[0][1]).toMatchObject({ method: 'POST', body: '{"name":"small"}' });
    expect((fetchMock.mock.calls as any[])[1][0]).toBe(`${ BASE }/environments/a%20b`);
  });
});
