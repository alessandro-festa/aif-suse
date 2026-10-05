import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  isRouter, routerSummary, routerProblem, buildRouterRequest, createRouter, probeRouter, probeCounts, type RouterForm,
} from '../routing';
import type { HelixInstance } from '../helix-client';

const inst: HelixInstance = {
  workloadName: 'h', workloadNamespace: 'nemo-helix', displayName: 'h', blueprintName: 'b', blueprintVersion: '1',
  phase: 'Running', clusterId: 'local', namespace: 'nemo-helix', releaseName: 'nemo-helix', service: 'nemo-helix-api', port: 8080,
};
const form = (o: Partial<RouterForm> = {}): RouterForm => ({
  name: 'mc-switchyard', description: '', strong: 'default/qwen2-5-3b', weak: 'default/qwen2-5-1-5b', strongProbability: 0.5, ...o,
});
// As Helix returned it on the lab (2026-10-05)
const vm = {
  name:               'mc-switchyard',
  workspace:          'default',
  request_middleware: [{ name: 'nemo-switchyard', config_type: 'random_routing', config: { strong: { model: 'default/qwen2-5-3b' }, weak: { model: 'default/qwen2-5-1-5b' }, strong_probability: 0.5 } }],
};

afterEach(() => vi.unstubAllGlobals());

describe('router helpers', () => {
  it('recognizes and summarizes a Switchyard router', () => {
    expect(isRouter(vm)).toBe(true);
    expect(isRouter({ name: 'x', workspace: 'default' })).toBe(false);
    expect(routerSummary(vm)).toEqual({ strong: 'default/qwen2-5-3b', weak: 'default/qwen2-5-1-5b', strongProbability: 0.5, strategy: 'random_routing' });
  });

  it('builds the request the lab used', () => {
    expect(buildRouterRequest(form({ strongProbability: 0.333 }))).toEqual({
      name:               'mc-switchyard',
      request_middleware: [{ name: 'nemo-switchyard', config_type: 'random_routing', config: { strong: { model: 'default/qwen2-5-3b' }, weak: { model: 'default/qwen2-5-1-5b' }, strong_probability: 0.33 } }],
    });
  });

  it.each([
    [{ name: 'Bad Name' }, /lowercase/],
    [{ strong: '' }, /both/],
    [{ weak: 'default/qwen2-5-3b' }, /different/],
    [{ strongProbability: 1.5 }, /between/],
  ])('rejects %o', (o, msg) => {
    expect(routerProblem(form(o))).toMatch(msg);
  });

  it('rejects a taken name', () => {
    expect(routerProblem(form(), ['mc-switchyard'])).toMatch(/already exists/);
    expect(routerProblem(form())).toBeNull();
  });
});

describe('router API', () => {
  it('creates the VirtualModel on the inference gateway', async() => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(vm), { status: 201 }));
    vi.stubGlobal('fetch', fetchMock);
    await createRouter(inst, 'default', form());
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain('/apis/inference-gateway/v2/workspaces/default/virtual-models');
    expect(init.method).toBe('POST');
  });

  it('reports which model answered a probe, and counts them', async() => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ model: 'default/qwen2-5-3b' }), { status: 200 })));
    const p = await probeRouter(inst, 'default', 'mc-switchyard');
    expect(p.model).toBe('default/qwen2-5-3b');
    expect(probeCounts([p, p, { model: 'default/qwen2-5-1-5b', ms: 1 }, { model: '', ms: 1, error: 'x' }])).toEqual({
      'default/qwen2-5-3b': 2, 'default/qwen2-5-1-5b': 1, error: 1,
    });
  });
});
