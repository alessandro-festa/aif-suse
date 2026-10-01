import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  natSummary, agentSummary, agentDetails, buildFabricConfig, fabricConfigProblem, withModel, mcpRowProblem, usesGatewayModels, requiredKeyEnvs,
} from '../agents';
import {
  chatWithDeployment, followDeploymentLogs, isSettledDeployment, agentStatus,
} from '../agent-deployments';
import { listTraces, spanTree, type Span } from '../intake';
import type { HelixInstance } from '../helix-client';

const inst: HelixInstance = {
  workloadName: 'h', workloadNamespace: 'h-system', displayName: 'h', blueprintName: 'b', blueprintVersion: '1',
  phase: 'Running', clusterId: 'local', namespace: 'nemo-helix', releaseName: 'nemo-helix', service: 'nemo-helix-api', port: 8080,
};
const BASE = '/k8s/clusters/local/api/v1/namespaces/nemo-helix/services/http:nemo-helix-api:8080/proxy';

afterEach(() => vi.unstubAllGlobals());

describe('agent deployments', () => {
  it('treats pending and starting as in flight', () => {
    expect(isSettledDeployment('starting')).toBe(false);
    expect(isSettledDeployment('pending')).toBe(false);
    expect(isSettledDeployment('running')).toBe(true);
    expect(isSettledDeployment('failed')).toBe(true);
    expect(isSettledDeployment('deleting')).toBe(false);
  });

  it('chats through the deployment route and accepts a JSON reply', async() => {
    const fetchMock = vi.fn(async() => new Response(JSON.stringify({ choices: [{ message: { content: 'It is noon.' } }], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } }), { headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    const out: string[] = [];
    const usage = await chatWithDeployment(inst, 'default', 'react-os', [{ role: 'user', content: 'time?' }], {}, d => out.push(d));
    expect(out).toEqual(['It is noon.']);
    expect(usage?.total_tokens).toBe(3);
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe(`${ BASE }/apis/agents/v2/workspaces/default/deployments/react-os/-/v1/chat/completions`);
  });

  it('resumes the log stream from the tail offset', async() => {
    const enc = new TextEncoder();
    const body = new ReadableStream({
      start(c) {
        c.enqueue(enc.encode('id: 7\ndata: {"message":"hello"}\n\n: keepalive\n\ndata: nope\n\n'));
        c.close();
      },
    });
    const fetchMock = vi.fn(async() => new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }));
    vi.stubGlobal('fetch', fetchMock);
    const lines: string[] = [];
    await followDeploymentLogs(inst, 'default', 'react-os', 6, l => lines.push(l.message), new AbortController().signal);
    expect(lines).toEqual(['hello']);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, { headers: Record<string, string> }];
    expect(url).toBe(`${ BASE }/apis/agents/v2/workspaces/default/deployments/react-os/logs/stream`);
    expect(init.headers['Last-Event-ID']).toBe('6');
  });

  it('summarises a NAT workflow', () => {
    expect(natSummary({
      workflow: { _type: 'react_agent' }, functions: { wiki: {}, clock: {} }, llms: { llm: { model_name: 'default/qwen' } },
    })).toEqual({ workflow: 'react_agent', tools: ['wiki', 'clock'], models: ['default/qwen'] });
    expect(natSummary(undefined)).toEqual({ workflow: undefined, tools: [], models: [] });
  });
});

describe('agentSummary', () => {
  it('summarises a Fabric agent by harness, MCP servers and models', () => {
    expect(agentSummary({
      config_format: 'nemo-agents-spec-v1',
      config:        { default_harness: 'deepagents', mcp: { servers: { docs: {} } }, models: { default: { model: 'default/qwen' } } },
    })).toEqual({ kind: 'deepagents', tools: ['mcp:docs'], models: ['default/qwen'] });
  });

  it('falls back to the NAT summary', () => {
    expect(agentSummary({ config: { workflow: { _type: 'react_agent' }, functions: { clock: {} }, llms: { llm: { model_name: 'm' } } } }))
      .toEqual({ kind: 'react_agent', tools: ['clock'], models: ['m'] });
  });
});

describe('agentStatus', () => {
  const of = (...s: string[]) => agentStatus(s.map(status => ({ status })));

  it('ranks running over starting over deleting over failed', () => {
    expect(of('failed', 'running', 'starting')).toBe('Healthy');
    expect(of('failed', 'pending')).toBe('Deploying');
    expect(of('failed', 'deleting')).toBe('Deleting');
    expect(of('failed')).toBe('Failed');
    expect(of()).toBe('No deployments');
  });
});

describe('agentDetails', () => {
  const rows = (a: Parameters<typeof agentDetails>[0]) => Object.fromEntries(agentDetails(a).map(r => [r.label, r.value]));

  it('lists what a Fabric spec declares', () => {
    expect(rows({
      config_format: 'nemo-agents-spec-v1',
      config:        {
        default_harness: 'main',
        harnesses:       { main: { kind: 'deepagents' } },
        models:          { default: { provider: 'openai', model: 'default/qwen' } },
        mcp:             { servers: { docs: { transport: 'streamable-http', url: 'http://docs/mcp' } } },
        tools:           { blocked: ['shell'] },
        runtime:         { max_turns: 8 },
      },
    })).toEqual({
      'Default harness':     'main',
      Harnesses:             'main (deepagents)',
      Models:                'default: default/qwen via openai',
      'System instructions': '— (harness default)',
      'MCP servers':         'docs (streamable-http http://docs/mcp)',
      Skills:                '—',
      'Blocked tools':       'shell',
      'Runtime limits':      '8 turns',
    });
  });

  it('lists what a NAT workflow declares', () => {
    expect(rows({ config: { workflow: { _type: 'react_agent', additional_instructions: 'Be brief.' }, llms: { llm: { model_name: 'm' } } } })).toEqual({
      Workflow: 'react_agent', Models: 'm', Tools: '—', Instructions: 'Be brief.',
    });
  });
});

describe('buildFabricConfig', () => {
  const form = {
    name: 'triage', description: ' Sorts mail ', harness: 'deepagents' as const, model: 'default/qwen', vendorModel: '', temperature: 0, instructions: '  Be brief.  ', mcpServers: [], blockedTools: '', maxTurns: '', timeoutSeconds: null,
  };

  it('builds a nemo-agents-spec-v1 config on the inference gateway', () => {
    expect(buildFabricConfig(form)).toEqual({
      config_format:   'nemo-agents-spec-v1',
      name:            'triage',
      description:     'Sorts mail',
      default_harness: 'deepagents',
      harnesses:       { deepagents: { kind: 'deepagents', settings: { deepagents: {} } } },
      models:          {
        default: {
          provider: 'openai', model: 'default/qwen', base_url: 'https://inference.local/v1', api_key_env: 'INFERENCE_LOCAL_API_KEY', temperature: 0,
        },
      },
      instructions: { system: { content: 'Be brief.', mode: 'replace' } },
      environment:  { env: { INFERENCE_LOCAL_API_KEY: 'not-used' } },
    });
  });

  it('leaves out blank instructions and description', () => {
    const c = buildFabricConfig({ ...form, description: '', instructions: '   ' });

    expect(c).not.toHaveProperty('instructions');
    expect(c).not.toHaveProperty('description');
    expect(fabricConfigProblem(c)).toBeNull();
  });

  it('catches what Helix would reject', () => {
    const c = buildFabricConfig(form) as any;

    expect(fabricConfigProblem({ ...c, config_format: 'nat-workflow-v1' })).toMatch(/config_format/);
    expect(fabricConfigProblem({ ...c, default_harness: 'codex' })).toMatch(/not one of the harnesses/);
    expect(fabricConfigProblem({ ...c, instructions: { system: { content: ' ' } } })).toMatch(/blank/);
    expect(fabricConfigProblem(undefined)).toMatch(/mapping/);
    expect(fabricConfigProblem({ ...c, prompts: { system: 'x' } })).toMatch(/prompts/);
    expect(fabricConfigProblem({ ...c, prompts: {} })).toBeNull();
    expect(fabricConfigProblem({ ...c, mcp: { servers: { s: { transport: 'http', url: 'http://x' } } } })).toMatch(/transport/);
    expect(fabricConfigProblem({ ...c, mcp: { servers: { s: { transport: 'sse', url: '' } } } })).toMatch(/url/);
    expect(fabricConfigProblem({ ...c, mcp: { servers: { s: { transport: 'sse', url: 'http://x', env: { A: '1' } } } } })).toMatch(/stdio/);
    expect(fabricConfigProblem({ ...c, mcp: { servers: { s: { transport: 'sse', url: 'http://x', allowed_tools: ['a'], blocked_tools: ['a'] } } } })).toMatch(/both/);
    expect(fabricConfigProblem({ ...c, tools: { enabled: ['x'] } })).toMatch(/only accepts blocked/);
    expect(fabricConfigProblem({ ...c, runtime: { max_turns: 0 } })).toMatch(/greater than 0/);
    expect(fabricConfigProblem({ ...c, runtime: { max_turns: 2.5 } })).toMatch(/whole/);
    expect(fabricConfigProblem({ ...c, telemetry: { provider: 'otel' } })).toMatch(/relay/);
  });

  it('adds MCP servers, blocked tools and runtime limits', () => {
    const c = buildFabricConfig({
      ...form,
      mcpServers:     [{ name: ' docs ', transport: 'streamable-http', url: ' https://mcp.example.com/mcp ', args: '' }, { name: 'fs', transport: 'stdio', url: 'mcp-fs', args: ' --root  /workspace ' }],
      blockedTools:   'execute, task  write_file',
      maxTurns:       12,
      timeoutSeconds: '',
    }) as any;

    expect(c.mcp).toEqual({
      servers: {
        docs: { transport: 'streamable-http', url: 'https://mcp.example.com/mcp' },
        fs:   { transport: 'stdio', url: 'mcp-fs', args: ['--root', '/workspace'] },
      },
    });
    expect(c.tools).toEqual({ blocked: ['execute', 'task', 'write_file'] });
    expect(c.runtime).toEqual({ max_turns: 12 });
    expect(fabricConfigProblem(c)).toBeNull();
    expect(buildFabricConfig(form)).not.toHaveProperty('runtime');
  });

  it('builds Claude Code and Codex agents on their vendor API', () => {
    const claude = buildFabricConfig({ ...form, harness: 'claude' }) as any;
    const codex = buildFabricConfig({ ...form, harness: 'codex', vendorModel: ' gpt-5 ' }) as any;

    expect(claude.harnesses).toEqual({ claude: { kind: 'claude', settings: { permission_mode: 'dontAsk' } } });
    expect(claude.models.default).toEqual({ provider: 'anthropic', model: 'claude-sonnet-4-5', api_key_env: 'ANTHROPIC_API_KEY' });
    expect(claude).not.toHaveProperty('environment');
    expect(codex.harnesses.codex.settings).toEqual({ sandbox: 'workspace-write' });
    expect(codex.models.default).toEqual({ provider: 'openai', model: 'gpt-5', api_key_env: 'OPENAI_API_KEY' });
    expect(fabricConfigProblem(claude)).toBeNull();
    expect(requiredKeyEnvs(claude)).toEqual(['ANTHROPIC_API_KEY']);
    expect(usesGatewayModels(claude)).toBe(false);
  });

  it('needs no key env for a gateway agent', () => {
    const c = buildFabricConfig(form) as any;

    expect(requiredKeyEnvs(c)).toEqual([]);
    expect(usesGatewayModels(c)).toBe(true);
    expect(usesGatewayModels({ workflow: {} }, 'nat-workflow-v1')).toBe(true);
    expect(requiredKeyEnvs({ config_format: 'nat-workflow-v1' })).toEqual([]);
    expect(requiredKeyEnvs({ ...c, harnesses: { deepagents: { kind: 'deepagents', model: { api_key_env: 'NVIDIA_API_KEY' } } } })).toEqual(['NVIDIA_API_KEY']);
  });

  it('checks MCP rows', () => {
    const ok = {
      name: 'docs', transport: 'sse' as const, url: 'https://mcp.example.com/sse', args: '',
    };

    expect(mcpRowProblem(ok)).toBeNull();
    expect(mcpRowProblem({ ...ok, name: 'a b' })).toMatch(/name/);
    expect(mcpRowProblem({ ...ok, url: 'mcp.example.com' })).toMatch(/http/);
    expect(mcpRowProblem({ ...ok, transport: 'stdio', url: '' })).toMatch(/command/);
    expect(mcpRowProblem({ ...ok, transport: 'stdio', url: 'mcp-fs' })).toBeNull();
  });
});

describe('withModel', () => {
  it('routes every Fabric model through the gateway, keeping temperature', () => {
    const src = {
      config_format: 'nemo-agents-spec-v1',
      harnesses:     { deepagents: { kind: 'deepagents', model: { provider: 'nvidia', model: 'x', temperature: 0.5 } } },
      models:        { default: { provider: 'nvidia', model: 'nemotron', api_key_env: 'NVIDIA_API_KEY', temperature: 0 } },
      environment:   { workspace: './workspace', env: { A: '1' } },
    };
    const c = withModel(src, null, 'default/qwen');

    expect(c.models.default).toEqual({
      provider: 'openai', model: 'default/qwen', base_url: 'https://inference.local/v1', api_key_env: 'INFERENCE_LOCAL_API_KEY', temperature: 0,
    });
    expect(c.harnesses.deepagents.model.model).toBe('default/qwen');
    expect(c.harnesses.deepagents.model.temperature).toBe(0.5);
    expect(c.environment).toEqual({ workspace: './workspace', env: { A: '1', INFERENCE_LOCAL_API_KEY: 'not-used' } });
    expect(src.models.default.model).toBe('nemotron');
  });

  it('swaps the NAT workflow LLM, or every LLM when the workflow names none', () => {
    const nat = { workflow: { llm_name: 'a' }, llms: { a: { model_name: 'x' }, b: { model_name: 'y' } } };

    expect(withModel(nat, 'nat-workflow-v1', 'm').llms).toEqual({ a: { model_name: 'm' }, b: { model_name: 'y' } });
    expect(withModel({ llms: { a: {}, b: {} } }, undefined, 'm').llms).toEqual({ a: { model_name: 'm' }, b: { model_name: 'm' } });
  });
});

describe('listTraces', () => {
  it('sends the list query and the trace mode', async() => {
    const fetchMock = vi.fn(async() => new Response(JSON.stringify({ data: [], pagination: {} })));
    vi.stubGlobal('fetch', fetchMock);
    await listTraces(inst, 'default', { page: 2, pageSize: 25, filter: { agent_name: 'a' } });
    const url = decodeURIComponent(String((fetchMock.mock.calls[0] as unknown[])[0]));
    expect(url).toBe(`${ BASE }/apis/intake/v2/workspaces/default/traces?page=2&page_size=25&filter[agent_name]=a&mode=preview`);
  });
});

describe('spanTree', () => {
  it('orders parents before children and siblings by start', () => {
    const spans: Span[] = [
      { span_id: 'c2', parent_span_id: 'r', started_at: '2026-01-01T00:00:03Z' },
      { span_id: 'r', started_at: '2026-01-01T00:00:00Z' },
      { span_id: 'c1', parent_span_id: 'r', started_at: '2026-01-01T00:00:01Z' },
      { span_id: 'g', parent_span_id: 'c1', started_at: '2026-01-01T00:00:02Z' },
      { span_id: 'orphan', parent_span_id: 'missing', started_at: '2026-01-01T00:00:05Z' },
    ];
    expect(spanTree(spans).map(n => `${ n.span.span_id }:${ n.depth }`)).toEqual(['r:0', 'c1:1', 'g:2', 'c2:1', 'orphan:0']);
  });
});
