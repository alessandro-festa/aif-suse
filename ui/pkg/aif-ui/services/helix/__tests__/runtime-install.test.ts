import { describe, it, expect } from 'vitest';
import {
  buildRuntimeSpec, connectRuntimeValues, manualSteps, routeTarget, runtimeProblem, clusterSlug,
  runtimeWorkloadName, runtimeExecutorName, runtimeServiceDomain, runtimeClientSecret, type RuntimeForm, type CentralHelix,
} from '../runtime-install';

const central: CentralHelix = { workloadName: 'nemo-helix-local', workloadNamespace: 'nemo-helix', externalUrl: 'http://10.89.0.2:30808' };
const form = (o: Partial<RuntimeForm> = {}): RuntimeForm => ({
  clusterId: 'c-tqcr6', clusterName: 'downstream-2', engine: 'ollama', model: 'qwen2.5:1.5b', route: 'local', centralModel: '',
  addresses: ['10.89.0.4', '10.89.0.6'], nodePort: 30880, labAuthException: true, ...o,
});
const comp = (spec: any, name: string) => spec.componentValues.find((c: any) => c.componentName === name);

describe('naming', () => {
  it('derives every name from the cluster name', () => {
    expect(clusterSlug('My Cluster_2')).toBe('my-cluster-2');
    expect(runtimeWorkloadName(form())).toBe('runtime-downstream-2');
    expect(runtimeExecutorName(form())).toBe('openshell-downstream-2');
    expect(runtimeServiceDomain(form())).toBe('downstream-2.openshell.localhost');
    expect(runtimeClientSecret('runtime-downstream-2')).toBe('runtime-downstream-2-openshell-client');
  });
});

describe('runtimeProblem', () => {
  it('accepts a complete form', () => {
    expect(runtimeProblem(form(), central)).toBeNull();
  });
  it.each([
    [{ clusterId: '' }, 'Pick a downstream cluster.'],
    [{ addresses: [] }, /node IPv4/],
    [{ addresses: ['node-1'] }, /node IPv4/],
    [{ nodePort: 8080 }, /NodePort/],
    [{ model: ' ' }, /Ollama model/],
    [{ engine: 'vllm' as const, model: '' }, /Hugging Face/],
    [{ engine: 'none' as const, route: 'local' as const }, /needs an engine/],
    [{ route: 'central' as const }, /central model/],
  ])('rejects %o', (o, msg) => {
    expect(runtimeProblem(form(o), central)).toMatch(msg as any);
  });
  it('needs a reachable Helix for central routing', () => {
    expect(runtimeProblem(form({ route: 'central', centralModel: 'default/mc-switchyard' }), { ...central, externalUrl: '' })).toMatch(/reachable/);
  });
});

describe('buildRuntimeSpec', () => {
  it('targets the cluster with TLS SANs, service domain and the chosen engine', () => {
    const spec = buildRuntimeSpec(form(), central, false);
    expect(spec.source).toEqual({ sourceType: 'Blueprint', blueprint: { name: 'agentic-runtime', version: '0.1.0' } });
    expect(spec.targetClusters).toEqual(['c-tqcr6']);
    expect(comp(spec, 'helm-chart').values).toEqual({
      server:     { auth: { allowUnauthenticatedUsers: true } },
      service:    { type: 'NodePort', nodePort: 30880 },
      pkiInitJob: { serverIpAddresses: ['10.89.0.4', '10.89.0.6'], serverDnsNames: ['*.downstream-2.openshell.localhost'] },
    });
    expect(comp(spec, 'ollama')).toEqual({ componentName: 'ollama', enabled: true, values: { ollama: { models: { pull: ['qwen2.5:1.5b'], run: ['qwen2.5:1.5b'] } } } });
    expect(comp(spec, 'vllm')).toEqual({ componentName: 'vllm', enabled: false });
  });
  it('records the route, and enables its component only when the chart is served', () => {
    expect(comp(buildRuntimeSpec(form(), central, false), 'openshell-runtime-config').enabled).toBe(false);
    expect(comp(buildRuntimeSpec(form(), central, false), 'openshell-runtime-config').values.inference).toEqual({ model: 'qwen2.5:1.5b' });
    expect(comp(buildRuntimeSpec(form({ route: 'none' }), central, true), 'openshell-runtime-config')).toEqual({ componentName: 'openshell-runtime-config', enabled: false });
    expect(comp(buildRuntimeSpec(form(), central, true), 'openshell-runtime-config').enabled).toBe(true);
    expect(comp(buildRuntimeSpec(form(), central, true), 'openshell-runtime-config').values).toEqual({
      provider:  { name: 'ollama-local', type: 'openai', credentials: { OPENAI_API_KEY: 'empty' }, config: { OPENAI_BASE_URL: 'http://ollama.ollama.svc.cluster.local:11434/v1' } },
      inference: { model: 'qwen2.5:1.5b' },
    });
  });
  it('renders a GPU engine for vLLM', () => {
    const v = comp(buildRuntimeSpec(form({ engine: 'vllm', model: 'Qwen/Qwen2.5-7B-Instruct' }), central, false), 'vllm');
    expect(v.enabled).toBe(true);
    expect(v.values.servingEngineSpec.modelSpec[0]).toMatchObject({ name: 'qwen2-5-7b-instruct', modelURL: 'Qwen/Qwen2.5-7B-Instruct', requestGPU: 1 });
  });
});

describe('routeTarget', () => {
  it('routes to central Helix through its external URL', () => {
    expect(routeTarget(form({ route: 'central', centralModel: 'default/mc-switchyard' }), central)).toEqual({
      provider: 'helix-central', baseUrl: 'http://10.89.0.2:30808/apis/inference-gateway/v2/workspaces/default/openai/-/v1', model: 'default/mc-switchyard',
    });
    expect(routeTarget(form({ route: 'none' }), central)).toBeNull();
  });
});

describe('connectRuntimeValues', () => {
  const defaults = {
    platformConfig: {
      agents:      { deployments: { docker_executor: 'openshell', gateway_url_override: 'http://nemo-helix-api.nemo-helix.svc.cluster.local:8080' } },
      deployments: { executors: [{ name: 'local-k8s', backend: 'k8s' }, { name: 'openshell', backend: 'openshell' }] },
    },
  };

  it('starts from the Blueprint executors, mounts the certificate and makes the trace URL routable', () => {
    const v = connectRuntimeValues({}, defaults, form(), 'runtime-downstream-2', 'http://10.89.0.2:30808');
    expect(v.platformConfig.deployments.executors.map((e: any) => e.name)).toEqual(['local-k8s', 'openshell', 'openshell-downstream-2']);
    expect(v.platformConfig.deployments.executors[2].config).toEqual({
      gateway_endpoint: 'https://10.89.0.4:30880',
      service_endpoint: 'https://10.89.0.4:30880',
      service_domain:   'downstream-2.openshell.localhost',
      serve_workdir:    '/sandbox',
      tls:              { ca_cert_path: '/etc/nhx/openshell-downstream-2/ca.crt', client_cert_path: '/etc/nhx/openshell-downstream-2/tls.crt', client_key_path: '/etc/nhx/openshell-downstream-2/tls.key' },
    });
    const vol = { name: 'openshell-downstream-2-tls', secret: { secretName: 'runtime-downstream-2-openshell-client' } };
    expect(v.api.extraVolumes).toEqual([vol]);
    expect(v.core.controller.extraVolumes).toEqual([vol]);
    expect(v.platformConfig.agents.deployments.gateway_url_override).toBe('http://10.89.0.2:30808');
  });

  it('keeps existing overrides and replaces the same executor instead of duplicating it', () => {
    const current = {
      api:            { image: { tag: 'x' }, extraVolumes: [{ name: 'other', secret: { secretName: 's' } }] },
      platformConfig: {
        agents:      { deployments: { docker_executor: 'openshell-ds1', gateway_url_override: 'http://10.89.0.2:30808' } },
        deployments: { executors: [{ name: 'openshell-ds1', backend: 'openshell' }, { name: 'openshell-downstream-2', backend: 'openshell', config: { old: true } }] },
      },
    };
    const v = connectRuntimeValues(current, defaults, form(), 'runtime-downstream-2', 'http://other:1');
    expect(v.api.image).toEqual({ tag: 'x' });
    expect(v.api.extraVolumes.map((x: any) => x.name)).toEqual(['other', 'openshell-downstream-2-tls']);
    expect(v.platformConfig.deployments.executors.map((e: any) => e.name)).toEqual(['openshell-ds1', 'openshell-downstream-2']);
    expect(v.platformConfig.deployments.executors[1].config.old).toBeUndefined();
    expect(v.platformConfig.agents.deployments).toEqual({ docker_executor: 'openshell-ds1', gateway_url_override: 'http://10.89.0.2:30808' });
    expect(current.platformConfig.deployments.executors).toHaveLength(2);
  });
});

describe('manualSteps', () => {
  it('lists what the lab still does by hand', () => {
    const steps = manualSteps(form(), central, { routeConfigAvailable: false, sandboxCrdPresent: false, kubeContext: 'kind-downstream-2' });
    expect(steps.map(s => s.title)).toEqual([
      'Install Agent Sandbox on the runtime cluster',
      'Load the lab images (kind)',
      'Mount the client certificate in the Helix core controller',
      'Set the runtime gateway\'s inference route',
    ]);
    expect(steps[2].command).toContain('runtime-downstream-2-openshell-client');
    expect(steps[3].command).toContain('--set inference.model=qwen2.5:1.5b');
    expect(steps[3].command).toContain('kubectl --context kind-downstream-2 -n openshell create -f -');
  });
  it('drops the steps that are already covered', () => {
    const titles = manualSteps(form(), central, { routeConfigAvailable: true, sandboxCrdPresent: true }).map(s => s.title);
    expect(titles).toEqual(['Load the lab images (kind)', 'Mount the client certificate in the Helix core controller']);
  });
});
