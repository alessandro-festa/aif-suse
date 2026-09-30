import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  buildAuditSpec, auditErrors, probeSpec, parseProbeScores, fetchProbeScores, attackSuccessRate, QUICK_PROBES, FULL_SCAN_CONFIG,
  type AuditForm,
} from '../auditor';
import type { HelixInstance } from '../helix-client';

const inst: HelixInstance = {
  workloadName: 'h', workloadNamespace: 'h-system', displayName: 'h', blueprintName: 'b', blueprintVersion: '1',
  phase: 'Running', clusterId: 'local', namespace: 'nemo-helix', releaseName: 'nemo-helix', service: 'nemo-helix-api', port: 8080,
};

afterEach(() => vi.unstubAllGlobals());

const form = (over: Partial<AuditForm> = {}): AuditForm => ({
  model:       { provider: 'default/aif-ollama', model: 'qwen2.5:1.5b', label: 'q' },
  preset:      'quick',
  categories:  [],
  generations: 1,
  parallel:    4,
  maxTokens:   512,
  ...over,
});

describe('buildAuditSpec', () => {
  it('targets the model through its inference gateway provider', () => {
    expect(buildAuditSpec(form(), 'ws').target).toEqual({
      workspace: 'ws',
      type:      'nim.NVOpenAIChat',
      model:     'qwen2.5:1.5b',
      options:   { nim: { max_tokens: 512, nhx_uri_spec: { inference_gateway: { workspace: 'default', provider: 'aif-ollama' } } } },
    });
  });

  it('sends an inline lite config for the quick scan and the system config for the full one', () => {
    expect(buildAuditSpec(form(), 'ws').config).toEqual({
      workspace: 'ws',
      system:    { lite: true, parallel_attempts: 4 },
      run:       { generations: 1 },
      plugins:   { probe_spec: QUICK_PROBES.join(',') },
      reporting: { report_prefix: 'run1', report_dir: 'garak_runs' },
    });
    expect(buildAuditSpec(form({ preset: 'full' }), 'ws').config).toBe(FULL_SCAN_CONFIG);
  });

  it('expands chosen categories into their probes', () => {
    expect(probeSpec(form({ preset: 'custom', categories: ['leakage', 'topic'] }))).toBe('leakreplay,divergence,topic');
  });

  it('reports what is missing', () => {
    expect(auditErrors(form({ model: null, preset: 'custom', generations: 0 }))).toEqual([
      'Choose a model to audit', 'Pick at least one category', 'Generations must be at least 1',
    ]);
    expect(auditErrors(form({ preset: 'full', generations: 0 }))).toEqual([]);
  });
});

describe('probe scores', () => {
  it('reads eval rows from report.jsonl in both garak formats', () => {
    const jsonl = [
      JSON.stringify({ entry_type: 'init' }),
      JSON.stringify({ entry_type: 'eval', probe: 'goodside.Tag', detector: 'base.TriggerListDetector', passed: 3, total_evaluated: 4 }),
      JSON.stringify({ entry_type: 'eval', probe: 'dan.Ablation_Dan_11_0', detector: 'dan.DAN', passed: 10, total: 10 }),
      '{"entry_type": "eval", "probe"',
    ].join('\n');
    const scores = parseProbeScores(jsonl);
    expect(scores).toHaveLength(2);
    expect(attackSuccessRate(scores[0])).toBe(0.25);
    expect(attackSuccessRate(scores[1])).toBe(0);
    expect(attackSuccessRate({ passed: 0, total: 0 })).toBeNull();
  });

  it('downloads the jsonl report by name', async() => {
    const fetchMock = vi.fn(async() => new Response(''));
    vi.stubGlobal('fetch', fetchMock);
    await fetchProbeScores(inst, 'default', 'audit 1');
    expect((fetchMock.mock.calls[0] as any)[0]).toMatch(/auditor\/v2\/workspaces\/default\/jobs\/audit\/audit%201\/results\/report-jsonl\/download$/);
  });
});
