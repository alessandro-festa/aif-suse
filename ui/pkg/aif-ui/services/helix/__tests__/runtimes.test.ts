import { describe, it, expect } from 'vitest';
import {
  buildRuntimes, parseHelixConfig, runtimeDomain, runtimeState, runtimeStateColor, labAuthException,
} from '../runtimes';
import type { AIWorkload } from '../../../types/aiworkload-types';

function wl(name: string, opts: { blueprint: string; components: { componentName: string; clusterId: string; phase?: string }[]; gatewayValues?: Record<string, unknown> }): AIWorkload {
  return {
    metadata: { name, namespace: 'nemo-helix' },
    spec:     {
      displayName:     name,
      source:          { sourceType: 'Blueprint', blueprint: { name: opts.blueprint, version: '1' } },
      componentValues: opts.gatewayValues ? [{ componentName: 'helm-chart', values: opts.gatewayValues }] : [],
    },
    status: { phase: 'Running', componentStatuses: opts.components.map(c => ({ phase: 'Running', ...c })) },
  } as unknown as AIWorkload;
}

// The lab on 2026-10-05: the platform's own gateway on local, a spike runtime on
// downstream-1, a Blueprint runtime on downstream-2.
const platform = wl('nemo-helix-local', { blueprint: 'nemo-helix-dev', components: [{ componentName: 'nemo-helix', clusterId: 'local' }, { componentName: 'helm-chart', clusterId: 'local' }] });
const ds1 = wl('openshell-ds1', {
  blueprint:     'nemo-helix-dev',
  components:    [{ componentName: 'helm-chart', clusterId: 'c-plfs6' }],
  gatewayValues: { server: { auth: { allowUnauthenticatedUsers: true } }, pkiInitJob: { serverIpAddresses: ['10.89.0.3', '10.89.0.5'], serverDnsNames: ['*.ds1.openshell.localhost'] } },
});
const ds2 = wl('runtime-ds2', {
  blueprint:     'agentic-runtime',
  components:    [{ componentName: 'helm-chart', clusterId: 'c-tqcr6' }],
  gatewayValues: { pkiInitJob: { serverIpAddresses: ['10.89.0.4', '10.89.0.6'], serverDnsNames: ['*.ds2.openshell.localhost'] } },
});
const ollamaDs1 = wl('ollama-ds1', { blueprint: 'simple-chatbot-with-rag', components: [{ componentName: 'ollama', clusterId: 'c-plfs6' }] });

const configYaml = `
agents:
  deployments:
    docker_executor: openshell-ds1
    gateway_url_override: http://10.89.0.2:30808
deployments:
  default_executor: local-k8s
  executors:
  - {name: local-k8s, backend: k8s, config: {default_namespace: nemo-helix}}
  - {name: openshell, backend: openshell, config: {gateway_endpoint: "http://openshell.openshell.svc.cluster.local:8080"}}
  - name: openshell-ds1
    backend: openshell
    config: {gateway_endpoint: "https://10.89.0.5:30880", service_endpoint: "https://10.89.0.5:30880", service_domain: ds1.openshell.localhost}
`;

const clusters = [
  { id: 'local', name: 'local', ready: true },
  { id: 'c-plfs6', name: 'downstream-1', ready: true },
  { id: 'c-tqcr6', name: 'downstream-2', ready: true },
  { id: 'c-empty', name: 'downstream-3', ready: true },
];

describe('parseHelixConfig', () => {
  it('keeps only openshell executors and reads the agent defaults', () => {
    const { executors, agents } = parseHelixConfig(configYaml);
    expect(executors.map(e => e.name)).toEqual(['openshell', 'openshell-ds1']);
    expect(executors[1]).toEqual({
      name: 'openshell-ds1', gatewayEndpoint: 'https://10.89.0.5:30880', serviceEndpoint: 'https://10.89.0.5:30880', serviceDomain: 'ds1.openshell.localhost',
    });
    expect(agents).toEqual({ dockerExecutor: 'openshell-ds1', gatewayUrlOverride: 'http://10.89.0.2:30808' });
  });

  it('tolerates an empty config', () => {
    expect(parseHelixConfig('')).toEqual({ executors: [], agents: { dockerExecutor: undefined, gatewayUrlOverride: undefined } });
  });
});

describe('runtime values', () => {
  it('derives the service domain from the first wildcard SAN', () => {
    expect(runtimeDomain(ds2)).toBe('ds2.openshell.localhost');
    expect(runtimeDomain(platform)).toBeUndefined();
  });

  it('flags the lab auth exception', () => {
    expect(labAuthException(ds1)).toBe(true);
    expect(labAuthException(ds2)).toBe(false);
  });
});

describe('buildRuntimes', () => {
  const { executors } = parseHelixConfig(configYaml);
  const rows = buildRuntimes({
    workloads:      [platform, ds1, ds2, ollamaDs1],
    clusters,
    executors,
    helixClusterId: 'local',
    deployments:    [
      { name: 'a', endpoints: [{ url: 'https://default--nhx-1--http.ds1.openshell.localhost:8080/' }] },
      { name: 'b', endpoints: [{ url: 'https://default--nhx-2--http.ds1.openshell.localhost:8080/' }] },
      { name: 'c', executor: 'openshell-ds2', endpoints: [] },
      { name: 'd', endpoints: [{ url: 'http://default--nhx-3--http.openshell.localhost:8080/' }] },
      { name: 'e', endpoints: [] },
    ],
  });
  const byCluster = Object.fromEntries(rows.map(r => [r.clusterId, r]));

  it('lists the central runtime first and clusters without a runtime last', () => {
    expect(rows.map(r => r.clusterName)).toEqual(['local', 'downstream-1', 'downstream-2', 'downstream-3']);
    expect(byCluster.local.central).toBe(true);
  });

  it('matches executors: in-cluster for central, by service domain for remote', () => {
    expect(byCluster.local.executor).toBe('openshell');
    expect(byCluster['c-plfs6'].executor).toBe('openshell-ds1');
    expect(byCluster['c-tqcr6'].executor).toBeUndefined();
  });

  it('counts agents by domain, or by executor when the deployment names one', () => {
    expect(byCluster['c-plfs6'].agents).toBe(2);
    expect(byCluster.local.agents).toBe(1);
    // ds2 has no executor in this config, so the named one cannot be attributed
    expect(byCluster['c-tqcr6'].agents).toBe(0);
  });

  it('reports engines on each cluster', () => {
    expect(byCluster['c-plfs6'].engines).toEqual(['ollama']);
    expect(byCluster['c-tqcr6'].engines).toEqual([]);
  });

  it('derives the state shown on the page', () => {
    expect(runtimeState(byCluster.local)).toBe('Ready');
    expect(runtimeState(byCluster['c-tqcr6'])).toBe('Not connected');
    expect(runtimeState(byCluster['c-empty'])).toBe('No runtime');
    expect(runtimeState({ ...byCluster['c-plfs6'], gatewayPhase: 'Deploying' })).toBe('Installing');
    expect(runtimeStateColor('Not connected')).toBe('bg-warning');
  });
});
