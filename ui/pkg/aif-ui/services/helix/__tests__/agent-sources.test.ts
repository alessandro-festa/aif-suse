import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  claimEthosFileset, createAgentWithFileset, createAgentFromGitHub, readAgentFolder, parseGitHubRef, gitHubStorage, gitHubAgentName,
  sampleAgentConfig, sampleAgentFiles, SAMPLE_AGENTS, unregisteredTraceAgents, cloneAgent, AgentNameTakenError, OrphanFilesetError,
} from '../agent-sources';
import { fabricConfigProblem } from '../agents';
import { SANDBOX_POLICIES } from '../agent-policies';
import type { HelixInstance } from '../helix-client';

const inst: HelixInstance = {
  workloadName: 'h', workloadNamespace: 'h-system', displayName: 'h', blueprintName: 'b', blueprintVersion: '1',
  phase: 'Running', clusterId: 'local', namespace: 'nemo-helix', releaseName: 'nemo-helix', service: 'nemo-helix-api', port: 8080,
};
const BASE = '/k8s/clusters/local/api/v1/namespaces/nemo-helix/services/http:nemo-helix-api:8080/proxy';
const FS = '/apis/files/v2/workspaces/default/filesets';
const AG = '/apis/agents/v2/workspaces/default/agents';
const AGENT_YAML = 'config_format: nemo-agents-spec-v1\nname: from-yaml\ndescription: Hi\ndefault_harness: deepagents\nharnesses: {deepagents: {kind: deepagents}}\n';

/** A fake Helix: `routes` maps "METHOD path" to [status, body]; unmatched calls are 404. */
function fakeHelix(routes: Record<string, [number, unknown]>) {
  const calls: { method: string; path: string; body?: any }[] = [];
  const fetchMock = vi.fn(async(url: string, init: RequestInit = {}) => {
    const method = init.method || 'GET';
    const path = url.replace(BASE, '');

    calls.push({ method, path, body: init.body });
    const [status, body] = routes[`${ method } ${ path }`] || [404, { detail: 'Not found' }];

    if (body instanceof Blob) return new Response(body, { status });

    return new Response(status === 204 ? null : JSON.stringify(body ?? {}), { status });
  });

  vi.stubGlobal('fetch', fetchMock);

  return calls;
}

const file = (path: string, text: string | Uint8Array) => ({ path, body: new Blob([text]) });

afterEach(() => vi.unstubAllGlobals());

describe('claimEthosFileset', () => {
  it('passes when the fileset is free', async() => {
    const calls = fakeHelix({});

    await claimEthosFileset(inst, 'default', 'triage');
    expect(calls.map(c => `${ c.method } ${ c.path }`)).toEqual([`GET ${ FS }/triage-ethos`]);
  });

  it('refuses a name an agent has', async() => {
    fakeHelix({ [`GET ${ FS }/triage-ethos`]: [200, {}], [`GET ${ AG }/triage`]: [200, {}] });
    await expect(claimEthosFileset(inst, 'default', 'triage', true)).rejects.toBeInstanceOf(AgentNameTakenError);
  });

  it('asks before replacing a leftover fileset, then deletes it', async() => {
    const calls = fakeHelix({ [`GET ${ FS }/triage-ethos`]: [200, {}], [`DELETE ${ FS }/triage-ethos`]: [204, null] });

    await expect(claimEthosFileset(inst, 'default', 'triage')).rejects.toBeInstanceOf(OrphanFilesetError);
    await claimEthosFileset(inst, 'default', 'triage', true);
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: `${ FS }/triage-ethos` });
  });
});

describe('createAgentWithFileset', () => {
  it('creates the fileset, uploads, then creates the agent under its own name', async() => {
    const calls = fakeHelix({
      [`POST ${ FS }`]:                       [201, {}],
      [`PUT ${ FS }/triage-ethos/-/a/b.md`]:  [200, { file_ref: 'x' }],
      [`POST ${ AG }`]:                       [201, { name: 'triage' }],
    });

    const config = { config_format: 'nemo-agents-spec-v1', name: 'other', description: 'D', default_harness: 'h', harnesses: { h: { kind: 'h' } } };

    await createAgentWithFileset(inst, 'default', { name: 'triage', config, files: [file('a/b.md', 'x')] });
    expect(calls.map(c => `${ c.method } ${ c.path }`)).toEqual([`GET ${ FS }/triage-ethos`, `POST ${ FS }`, `PUT ${ FS }/triage-ethos/-/a/b.md`, `POST ${ AG }`]);
    expect(JSON.parse(calls[1].body).name).toBe('triage-ethos');
    expect(JSON.parse(calls[3].body)).toEqual({
      name: 'triage', description: 'D', config: { ...config, name: 'triage' }, config_format: 'nemo-agents-spec-v1',
    });
  });

  it('deletes the fileset when the agent is rejected', async() => {
    const calls = fakeHelix({
      [`POST ${ FS }`]:               [201, {}],
      [`POST ${ AG }`]:               [400, { detail: 'bad config' }],
      [`DELETE ${ FS }/triage-ethos`]: [204, null],
    });

    const config = { config_format: 'nemo-agents-spec-v1', default_harness: 'h', harnesses: { h: { kind: 'h' } } };

    await expect(createAgentWithFileset(inst, 'default', { name: 'triage', config })).rejects.toThrow('bad config');
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: `${ FS }/triage-ethos` });
    await expect(createAgentWithFileset(inst, 'default', { name: 'triage', config: {} })).rejects.toThrow(/config_format/);
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: `${ FS }/triage-ethos` });
  });
});

describe('readAgentFolder', () => {
  it('strips the shared root, drops ignored files and parses agent.yaml', async() => {
    const r = await readAgentFolder([
      file('my-agent/agent.yaml', AGENT_YAML),
      file('my-agent/skills/a/SKILL.md', '# A'),
      file('my-agent/.git/HEAD', 'ref'),
      file('my-agent/x.pyc', 'bin'),
      file('my-agent/.DS_Store', ''),
    ]);

    expect(r.files.map(f => f.path)).toEqual(['agent.yaml', 'skills/a/SKILL.md']);
    expect(r.skipped).toBe(3);
    expect(r.config.name).toBe('from-yaml');
  });

  it('rejects folders Helix could not stage', async() => {
    await expect(readAgentFolder([file('a/README.md', 'x')])).rejects.toThrow(/agent.yaml/);
    await expect(readAgentFolder([file('a/agent.yaml', 'config_format: nat-workflow-v1')])).rejects.toThrow(/config_format/);
    await expect(readAgentFolder([file('a/agent.yaml', AGENT_YAML), file('a/img.bin', new Uint8Array([0xff, 0xfe]))])).rejects.toThrow(/UTF-8/);
    await expect(readAgentFolder([file('a/agent.yaml', AGENT_YAML), file('a/big.txt', 'x'.repeat(900_001))])).rejects.toThrow(/limit/);
  });
});

describe('GitHub', () => {
  it.each([
    ['NVIDIA/agents', { owner: 'NVIDIA', repo: 'agents' }],
    ['https://github.com/NVIDIA/agents.git', { owner: 'NVIDIA', repo: 'agents' }],
    ['git@github.com:NVIDIA/agents.git@v1#triage', { owner: 'NVIDIA', repo: 'agents', revision: 'v1', path: 'triage' }],
    ['https://github.com/NVIDIA/agents/tree/main/examples/triage', { owner: 'NVIDIA', repo: 'agents', revision: 'main', path: 'examples/triage' }],
    ['NVIDIA/agents@abc123#/x/y/', { owner: 'NVIDIA', repo: 'agents', revision: 'abc123', path: 'x/y' }],
  ])('parses %s', (input, ref) => {
    expect(parseGitHubRef(input)).toEqual(ref);
  });

  it.each(['', 'agents', 'https://gitlab.com/a/b/c', 'a b/c'])('rejects %j', (input) => {
    expect(parseGitHubRef(input)).toBeNull();
  });

  it('builds the storage and the default name', () => {
    const ref = parseGitHubRef('NVIDIA/agents@v1#examples/Email_Triage')!;

    expect(gitHubStorage(ref, 'gh-token')).toEqual({
      type: 'github', owner: 'NVIDIA', repo: 'agents', revision: 'v1', path: 'examples/Email_Triage', token_secret: 'gh-token',
    });
    expect(gitHubStorage({ owner: 'a', repo: 'b' })).toEqual({ type: 'github', owner: 'a', repo: 'b' });
    expect(gitHubAgentName(ref)).toBe('email-triage');
  });

  it('reads agent.yaml from the new fileset', async() => {
    const calls = fakeHelix({
      [`POST ${ FS }`]:                        [201, {}],
      [`GET ${ FS }/gh-ethos/-/agent.yaml`]:   [200, new Blob([AGENT_YAML])],
      [`POST ${ AG }`]:                        [201, { name: 'gh' }],
    });

    await createAgentFromGitHub(inst, 'default', { name: 'gh', ref: { owner: 'a', repo: 'b' } });
    expect(JSON.parse(calls[1].body).storage).toEqual({ type: 'github', owner: 'a', repo: 'b' });
    expect(JSON.parse(calls.at(-1)!.body).config.default_harness).toBe('deepagents');
  });
});

describe('sampleAgentConfig', () => {
  it('puts the sample on the gateway model and lets Helix wire Intake', () => {
    const c = sampleAgentConfig(SAMPLE_AGENTS[0].yaml, 'default/qwen');

    expect(c.models.default).toMatchObject({ provider: 'openai', model: 'default/qwen', base_url: 'https://inference.local/v1', temperature: 0 });
    expect(c.telemetry.atif).not.toHaveProperty('storage');
    expect(c.telemetry.atif.enabled).toBe(true);
    expect(c.environment.env).toEqual({ INFERENCE_LOCAL_API_KEY: 'not-used' });
    expect(fabricConfigProblem(c)).toBeNull();
  });

  it.each(SAMPLE_AGENTS.map(s => [s.key, s.yaml]))('builds a valid gateway config from %s', (key, sampleYaml) => {
    const c = sampleAgentConfig(sampleYaml, 'default/qwen');

    expect(c.name).toBe(key);
    expect(c.models.default).toMatchObject({ provider: 'openai', model: 'default/qwen', base_url: 'https://inference.local/v1' });
    expect(c.tools.blocked).toContain('execute');
    expect(fabricConfigProblem(c)).toBeNull();
  });

  it('stages the Rancher helper where its MCP server starts it, with a policy that reaches Rancher', async() => {
    const sample = SAMPLE_AGENTS.find(s => s.key === 'rancher-troubleshooting')!;
    const c = sampleAgentConfig(sample.yaml, 'default/qwen');
    const files = sampleAgentFiles(sample);

    expect(files.map(f => f.path)).toEqual(['tools/rancher.py']);
    expect(await files[0].body.text()).toContain('def serve():');
    expect(c.mcp.servers.rancher.args).toEqual(['/tmp/nemo/tools/rancher.py', 'mcp']);
    // A Helix secret can't share its name with an MCP env key
    expect(c.mcp.servers.rancher.env.RANCHER_API_TOKEN).toBe('${RANCHER_TOKEN}');
    expect(c.environment.env).toMatchObject({ RANCHER_URL: 'https://rancher.cattle-system', RANCHER_INSECURE: 'true' });
    expect(SANDBOX_POLICIES.find(p => p.key === sample.policy)?.policy.network_policies.rancher.endpoints[0].host).toBe('rancher.cattle-system');
  });
});

describe('unregisteredTraceAgents', () => {
  it('lists traced names without an agent', async() => {
    const calls = fakeHelix({
      [`GET /apis/intake/v2/workspaces/default/traces?page_size=1000&sort=-started_at&mode=summary`]: [200, { data: [{ agent_name: ' b ' }, { agent_name: 'a' }, { agent_name: 'b' }, {}] }],
      [`GET ${ AG }/a`]: [200, {}],
    });

    expect(await unregisteredTraceAgents(inst, 'default')).toEqual(['b']);
    expect(calls).toHaveLength(3);
  });
});

describe('cloneAgent', () => {
  it('copies a Fabric agent with its ethos files onto another model', async() => {
    const calls = fakeHelix({
      [`GET ${ FS }/src-ethos`]:                 [200, {}],
      [`GET ${ FS }/src-ethos/files`]:           [200, { data: [{ path: 'policy.yaml' }] }],
      [`GET ${ FS }/src-ethos/-/policy.yaml`]:   [200, new Blob(['version: 1'])],
      [`POST ${ FS }`]:                          [201, {}],
      [`PUT ${ FS }/copy-ethos/-/policy.yaml`]:  [200, { file_ref: 'x' }],
      [`POST ${ AG }`]:                          [201, { name: 'copy' }],
    });
    const src = {
      name: 'src', workspace: 'default', config_format: 'nemo-agents-spec-v1', config: { config_format: 'nemo-agents-spec-v1', name: 'src', default_harness: 'h', harnesses: { h: { kind: 'h' } }, models: { default: { provider: 'nvidia', model: 'x' } } },
    };

    await cloneAgent(inst, 'default', src, { name: 'copy', model: 'default/qwen' });
    const created = JSON.parse(calls.at(-1)!.body);

    expect(created.name).toBe('copy');
    expect(created.config.name).toBe('copy');
    expect(created.config.models.default.model).toBe('default/qwen');
    expect(calls.some(c => c.method === 'PUT' && c.path === `${ FS }/copy-ethos/-/policy.yaml`)).toBe(true);
  });

  it('copies a NAT agent without a fileset', async() => {
    const calls = fakeHelix({ [`POST ${ AG }`]: [201, { name: 'copy' }] });

    await cloneAgent(inst, 'default', {
      name: 'src', workspace: 'default', config_format: 'nat-workflow-v1', config: { llms: { l: { model_name: 'x' } } },
    }, { name: 'copy', model: 'm' });
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0].body)).toEqual({ name: 'copy', config: { llms: { l: { model_name: 'm' } } }, config_format: 'nat-workflow-v1' });
  });
});
