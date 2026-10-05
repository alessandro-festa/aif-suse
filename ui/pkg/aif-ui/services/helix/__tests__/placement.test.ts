import { describe, it, expect } from 'vitest';
import {
  providerCluster, modelLocations, observedModels, deploymentRuntime, runtimeRoute, locationsLabel,
} from '../placement';
import type { Runtime } from '../runtimes';
import type { AIWorkload } from '../../../types/aiworkload-types';

const nodes = { 'c-plfs6': ['10.89.0.3', '10.89.0.5'], 'c-tqcr6': ['10.89.0.4', '10.89.0.6'], local: ['10.89.0.2'] };
const clusters = [{ id: 'local', name: 'local' }, { id: 'c-plfs6', name: 'downstream-1' }, { id: 'c-tqcr6', name: 'downstream-2' }];

describe('providerCluster', () => {
  it('maps in-cluster Services to the Helix cluster and IPs to the cluster owning the node', () => {
    expect(providerCluster('http://ollama.ollama.svc.cluster.local:11434', 'local', nodes)).toBe('local');
    expect(providerCluster('http://10.89.0.5:31434', 'local', nodes)).toBe('c-plfs6');
    expect(providerCluster('https://api.openai.com', 'local', nodes)).toBe('');
    expect(providerCluster('not a url', 'local', nodes)).toBe('');
  });
});

describe('modelLocations', () => {
  // The lab: central Ollama serves 1.5B, downstream-1 Ollama serves 3B, a router spans both.
  const locs = modelLocations({
    helixClusterId: 'local',
    nodeAddresses:  nodes,
    clusters,
    providers:      [
      { name: 'ollama-central', workspace: 'default', host_url: 'http://ollama.ollama.svc.cluster.local:11434' },
      { name: 'ollama-ds1', workspace: 'default', host_url: 'http://10.89.0.5:31434' },
      { name: 'openai', workspace: 'default', host_url: 'https://api.openai.com' },
    ] as any,
    models: [
      { name: 'qwen2-5-1-5b', workspace: 'default', model_providers: ['default/ollama-central'] },
      { name: 'qwen2-5-3b', workspace: 'default', model_providers: ['default/ollama-ds1'] },
      { name: 'gpt', workspace: 'default', model_providers: ['default/openai'] },
    ] as any,
    virtuals: [{
      name: 'mc-switchyard', workspace: 'default',
      request_middleware: [{ name: 'nemo-switchyard', config_type: 'random_routing', config: { strong: { model: 'default/qwen2-5-3b' }, weak: { model: 'default/qwen2-5-1-5b' } } }],
    }] as any,
  });

  it('places each model on its provider\'s cluster', () => {
    expect(locs['default/qwen2-5-1-5b']).toEqual([{ provider: 'default/ollama-central', hostUrl: 'http://ollama.ollama.svc.cluster.local:11434', clusterId: 'local', cluster: 'local' }]);
    expect(locationsLabel(locs['default/qwen2-5-3b'])).toBe('downstream-1');
    expect(locationsLabel(locs['default/gpt'])).toBe('api.openai.com');
  });

  it('places a router on every cluster its models run on', () => {
    expect(locationsLabel(locs['default/mc-switchyard'])).toBe('downstream-1, local');
    expect(locationsLabel(undefined)).toBe('—');
  });
});

describe('observedModels', () => {
  it('groups LLM spans per agent, most recent model first', () => {
    const out = observedModels([
      { agent_name: 'a', model: 'default/qwen2-5-1-5b', started_at: '2026-10-05T10:00:00' },
      { agent_name: 'a', model: 'default/qwen2-5-3b', started_at: '2026-10-05T11:00:00' },
      { agent_name: 'a', model: 'default/qwen2-5-1-5b', started_at: '2026-10-05T09:00:00' },
      { agent_name: 'b', model: '', started_at: 'x' },
    ] as any);
    expect(out).toEqual({
      a: [
        { model: 'default/qwen2-5-3b', lastSeen: '2026-10-05T11:00:00', calls: 1 },
        { model: 'default/qwen2-5-1-5b', lastSeen: '2026-10-05T10:00:00', calls: 2 },
      ],
    });
  });
});

describe('deploymentRuntime', () => {
  const rt = (o: Partial<Runtime>): Runtime => ({ clusterId: '', clusterName: '', central: false, engines: [], addresses: [], agents: 0, labAuthException: false, ...o });
  const runtimes = [
    rt({ clusterId: 'local', clusterName: 'local', central: true, executor: 'openshell' }),
    rt({ clusterId: 'c-plfs6', clusterName: 'downstream-1', executor: 'openshell-ds1', serviceDomain: 'ds1.openshell.localhost' }),
    rt({ clusterId: 'c-tqcr6', clusterName: 'downstream-2', executor: 'openshell-ds2', serviceDomain: 'ds2.openshell.localhost' }),
  ];
  it('uses the executor, then the endpoint domain, then the mode default', () => {
    expect(deploymentRuntime({ executor: 'openshell-ds2' }, runtimes)?.clusterName).toBe('downstream-2');
    expect(deploymentRuntime({ endpoints: [{ url: 'https://default--x--http.ds1.openshell.localhost:8080/' }] }, runtimes)?.clusterName).toBe('downstream-1');
    expect(deploymentRuntime({ endpoints: [{ url: 'http://default--x--http.openshell.localhost:8080/' }] }, runtimes)?.clusterName).toBe('local');
    expect(deploymentRuntime({ deployment_mode: 'docker' }, runtimes, 'openshell-ds1')?.clusterName).toBe('downstream-1');
    expect(deploymentRuntime({ deployment_mode: 'subprocess' }, runtimes, 'openshell-ds1')).toBeUndefined();
  });
});

describe('runtimeRoute', () => {
  const wl = (cv: any[]) => ({ metadata: { name: 'r' }, spec: { componentValues: cv } }) as unknown as AIWorkload;
  it('reads the recorded route and whether the runtime applies it', () => {
    const values = { provider: { name: 'helix-central', config: { OPENAI_BASE_URL: 'http://10.89.0.2:30808/x' } }, inference: { model: 'default/mc-switchyard' } };
    expect(runtimeRoute(wl([{ componentName: 'openshell-runtime-config', enabled: false, values }]))).toEqual({
      provider: 'helix-central', model: 'default/mc-switchyard', baseUrl: 'http://10.89.0.2:30808/x', applied: false,
    });
    expect(runtimeRoute(wl([{ componentName: 'openshell-runtime-config', values }]))?.applied).toBe(true);
    expect(runtimeRoute(wl([{ componentName: 'openshell-runtime-config', enabled: false }]))).toBeNull();
    expect(runtimeRoute(undefined)).toBeNull();
  });
});
