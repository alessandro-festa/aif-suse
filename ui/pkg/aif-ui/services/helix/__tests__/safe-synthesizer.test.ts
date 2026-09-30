import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  buildSafeSynthSpec, safeSynthErrors, fetchSafeSynthSummary, formatScore, DEFAULT_PRETRAINED_MODEL,
  type SafeSynthForm,
} from '../safe-synthesizer';
import type { HelixInstance } from '../helix-client';

const inst: HelixInstance = {
  workloadName: 'h', workloadNamespace: 'h-system', displayName: 'h', blueprintName: 'b', blueprintVersion: '1',
  phase: 'Running', clusterId: 'local', namespace: 'nemo-helix', releaseName: 'nemo-helix', service: 'nemo-helix-api', port: 8080,
};

afterEach(() => vi.unstubAllGlobals());

const form = (over: Partial<SafeSynthForm> = {}): SafeSynthForm => ({
  source: ' default/fs#in.csv ', synthesize: true, replacePii: true, numRecords: 500, pretrainedModel: DEFAULT_PRETRAINED_MODEL,
  dpEnabled: false, epsilon: 8, evaluate: true, ...over,
});

describe('buildSafeSynthSpec', () => {
  it('maps the form onto training, generation, privacy and evaluation', () => {
    expect(buildSafeSynthSpec(form({ dpEnabled: true, epsilon: 4, groupBy: ' patient ', hfTokenSecret: 'hf' }))).toEqual({
      data_source:     'default/fs#in.csv',
      hf_token_secret: 'hf',
      config:          {
        enable_synthesis:   true,
        enable_replace_pii: true,
        data:               { group_training_examples_by: 'patient' },
        training:           { pretrained_model: DEFAULT_PRETRAINED_MODEL },
        generation:         { num_records: 500 },
        privacy:            { dp_enabled: true, epsilon: 4 },
        evaluation:         { enabled: true },
      },
    });
  });

  it('sends only the toggles for a PII-only run, and null privacy when DP is off', () => {
    expect(buildSafeSynthSpec(form({ synthesize: false })).config).toEqual({ enable_synthesis: false, enable_replace_pii: true });
    expect(buildSafeSynthSpec(form()).config.privacy).toBeNull();
  });
});

describe('safeSynthErrors', () => {
  it('reports what is missing', () => {
    expect(safeSynthErrors(form({
      source: '', dpEnabled: true, epsilon: 0, orderBy: 'ts'
    }))).toEqual(['Choose an input file', 'Epsilon must be greater than 0', 'Ordering needs a group-by column']);
    expect(safeSynthErrors(form({ synthesize: false, replacePii: false }))).toEqual(['Turn on synthesis, PII replacement or both']);
    expect(safeSynthErrors(form())).toEqual([]);
  });
});

describe('results', () => {
  it('fetches the summary by name and formats scores', async() => {
    const fetchMock = vi.fn(async() => new Response(JSON.stringify({ synthetic_data_quality_score: 8.26, data_privacy_score: null })));
    vi.stubGlobal('fetch', fetchMock);
    const s = await fetchSafeSynthSummary(inst, 'default', 'job 1');
    expect((fetchMock.mock.calls[0] as any)[0]).toMatch(/safe-synthesizer\/v2\/workspaces\/default\/jobs\/job%201\/results\/summary\/download$/);
    expect(formatScore(s.synthetic_data_quality_score)).toBe('8.3');
    expect(formatScore(s.data_privacy_score)).toBe('—');
  });
});
