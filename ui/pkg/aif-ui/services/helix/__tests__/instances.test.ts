import { describe, it, expect, vi } from 'vitest';
import { helixTargets, discoverHelixInstances, servicePort } from '../instances';
import type { AIWorkload } from '../../../types/aiworkload-types';

function wl(name: string, components: { componentName: string; clusterId: string; releaseName?: string }[], sourceType = 'Blueprint'): AIWorkload {
  return {
    apiVersion: 'ai-factory.suse.com/v1alpha1',
    kind: 'AIWorkload',
    metadata: { name, namespace: `${ name }-system` },
    spec: {
      displayName: name, deployStrategy: 'Fleet', targetNamespace: `${ name }-system`, targetClusters: ['local'],
      source: { sourceType, blueprint: { name: 'nemo-helix-dev', version: '0.4.2' } },
    },
    status: { phase: 'Running', componentStatuses: components.map(c => ({ ...c, phase: 'Ready' })) },
  } as unknown as AIWorkload;
}

const helix = wl('nemo-helix-dev-local', [
  { componentName: 'helm-chart', clusterId: 'local', releaseName: 'openshell' },
  { componentName: 'nemo-helix', clusterId: 'local', releaseName: 'nemo-helix' },
]);
const other = wl('qdrant', [{ componentName: 'qdrant', clusterId: 'local' }]);

const svc = {
  metadata: { name: 'nemo-helix-api', namespace: 'nemo-helix-dev-system' },
  spec: { ports: [{ name: 'metrics', port: 9090 }, { name: 'http', port: 8080 }] },
};

describe('helixTargets', () => {
  it('picks workloads with a nemo-helix component, whatever the Blueprint', () => {
    const t = helixTargets([other, helix]);
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ clusterId: 'local', releaseName: 'nemo-helix' });
    expect(t[0].workload.metadata.name).toBe('nemo-helix-dev-local');
  });
  it('ignores App workloads', () => {
    expect(helixTargets([wl('x', [{ componentName: 'nemo-helix', clusterId: 'local' }], 'App')])).toEqual([]);
  });
});

describe('servicePort', () => {
  it('prefers the http port', () => {
    expect(servicePort(svc)).toBe(8080);
    expect(servicePort({ spec: { ports: [{ port: 1234 }] } })).toBe(1234);
  });
});

describe('discoverHelixInstances', () => {
  it('resolves the API service by label on the component cluster', async () => {
    const store = { dispatch: vi.fn().mockResolvedValue({ items: [svc] }) };
    const { instances, pending } = await discoverHelixInstances(store, [helix, other]);
    expect(pending).toEqual([]);
    expect(instances).toEqual([expect.objectContaining({
      clusterId: 'local', namespace: 'nemo-helix-dev-system', service: 'nemo-helix-api', port: 8080,
      blueprintName: 'nemo-helix-dev', phase: 'Running',
    })]);
    const url: string = store.dispatch.mock.calls[0][1].url;
    expect(url.startsWith('/k8s/clusters/local/api/v1/services?labelSelector=')).toBe(true);
    expect(decodeURIComponent(url)).toContain('app.kubernetes.io/component=nhx-api,app.kubernetes.io/instance=nemo-helix');
  });

  it('reports a target without a service (or an unreachable cluster) as pending', async () => {
    const store = { dispatch: vi.fn().mockRejectedValue(new Error('503')) };
    const { instances, pending } = await discoverHelixInstances(store, [helix]);
    expect(instances).toEqual([]);
    expect(pending).toHaveLength(1);
  });
});
