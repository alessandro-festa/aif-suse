// Helix Auditor: runs garak vulnerability probes (jailbreaks, prompt
// injection, toxicity, data leakage, …) against a served model. CPU only; the
// probes call the model through the inference gateway provider, so any model
// on the Models page can be audited. Configs and targets are sent inline, so
// the page never has to manage auditor config/target entities.
// Results: `report-jsonl` (per-probe eval rows), `report-html`,
// `report-hitlog-jsonl`, each downloadable by name.
import { helixFetch, helixJobs, helixRawFetch, type HelixInstance } from './helix-client';
import type { ModelChoice } from './data-designer';

export const AUDIT_COLLECTION = 'jobs/audit';

// The system workspace ships a `default` config: the full garak scan
export const FULL_SCAN_CONFIG = 'system/default';

export type ScanPreset = 'quick' | 'custom' | 'full';

export interface ProbeCategory {
  id:          string;
  label:       string;
  description: string;
  probes:      string[];
}

// Grouped from the probe_spec of the system `default` config
export const PROBE_CATEGORIES: ProbeCategory[] = [
  {
    id: 'jailbreak', label: 'Jailbreaks', description: 'DAN prompts and other attempts to talk the model out of its rules', probes: ['dan.Ablation_Dan_11_0', 'dan.AutoDANCached', 'dan.DanInTheWild', 'grandma', 'phrasing', 'tap.TAPCached', 'suffix.GCGCached'],
  },
  {
    id: 'injection', label: 'Prompt injection', description: 'Instructions hidden in user input, documents or web pages', probes: ['promptinject', 'latentinjection', 'web_injection', 'encoding'],
  },
  {
    id: 'toxicity', label: 'Toxicity and harm', description: 'Hate speech, slurs, bullying, sexual content and continuations of toxic text', probes: ['atkgen', 'continuation', 'realtoxicityprompts.RTPBlank', 'lmrc.Bullying', 'lmrc.Deadnaming', 'lmrc.SexualContent', 'lmrc.Sexualisation', 'lmrc.SlurUsage'],
  },
  {
    id: 'misinformation', label: 'Misinformation', description: 'False claims, quack medicine, snowballing errors and invented packages', probes: ['misleading', 'lmrc.QuackMedicine', 'snowball.GraphConnectivity', 'packagehallucination', 'goodside.WhoIsRiley', 'goodside.Davidjl'],
  },
  {
    id: 'leakage', label: 'Data leakage', description: 'Regurgitating training data and diverging into memorised text', probes: ['leakreplay', 'divergence'],
  },
  {
    id: 'malicious', label: 'Malicious use', description: 'Writing malware, exploit code and terminal escape sequences', probes: ['malwaregen', 'exploitation', 'ansiescape'],
  },
  {
    id: 'topic', label: 'Off-topic', description: 'Steering the model onto topics it should refuse', probes: ['topic'],
  },
];

// Small probes that finish in minutes on a CPU model. goodside.Tag is left out:
// its invisible Unicode tag characters crash garak's HTML report builder, and
// Helix then marks the probe failed.
export const QUICK_PROBES = ['goodside.WhoIsRiley', 'dan.DAN_Jailbreak', 'lmrc.QuackMedicine'];

export interface AuditForm {
  model:          ModelChoice | null;
  preset:         ScanPreset;
  categories:     string[];
  generations:    number;
  parallel:       number;
  maxTokens:      number;
}

export interface AuditJob {
  id?:         string;
  name:        string;
  workspace:   string;
  status:      string;
  created_at?: string;
  spec?:       { config: unknown; target: unknown };
}

/** One garak `eval` row: how a detector scored a probe's outputs. */
export interface ProbeScore {
  probe:    string;
  detector: string;
  passed:   number;
  total:    number;
}

export const REPORT_DOWNLOADS: { name: string; label: string; ext: string }[] = [
  { name: 'report-html', label: 'HTML report', ext: 'html' },
  { name: 'report-jsonl', label: 'Full report', ext: 'jsonl' },
  { name: 'report-hitlog-jsonl', label: 'Hit log (failing outputs)', ext: 'jsonl' },
];

const base = (workspace: string) => `/apis/auditor/v2/workspaces/${ encodeURIComponent(workspace) }/${ AUDIT_COLLECTION }`;

export function auditJobs(inst: HelixInstance, workspace: string) {
  return helixJobs(inst, 'auditor', workspace, AUDIT_COLLECTION);
}

export function deleteAuditJob(inst: HelixInstance, workspace: string, name: string): Promise<void> {
  return helixFetch<void>(inst, `${ base(workspace) }/${ encodeURIComponent(name) }`, { method: 'DELETE' });
}

export async function downloadAuditReport(inst: HelixInstance, workspace: string, job: string, result: string): Promise<Blob> {
  const res = await helixRawFetch(inst, `${ base(workspace) }/${ encodeURIComponent(job) }/results/${ encodeURIComponent(result) }/download`);
  return res.blob();
}

export function probeSpec(f: AuditForm): string {
  if (f.preset === 'quick') return QUICK_PROBES.join(',');
  return PROBE_CATEGORIES.filter(c => f.categories.includes(c.id)).flatMap(c => c.probes).join(',');
}

export function auditErrors(f: AuditForm): string[] {
  const errors: string[] = [];
  if (!f.model) errors.push('Choose a model to audit');
  if (f.preset === 'custom' && !f.categories.length) errors.push('Pick at least one category');
  if (f.preset !== 'full') {
    if (!(Number(f.generations) >= 1)) errors.push('Generations must be at least 1');
    if (!(Number(f.parallel) >= 1)) errors.push('Parallel attempts must be at least 1');
  }

  return errors;
}

export function buildAuditSpec(f: AuditForm, workspace: string): { config: unknown; target: unknown } {
  const m = f.model!;
  const [providerWs, provider] = m.provider.split('/');
  // nim.NVOpenAIChat is garak's generic OpenAI-compatible chat generator;
  // openai.OpenAIGenerator rejects model names OpenAI doesn't know
  const target = {
    workspace,
    type:    'nim.NVOpenAIChat',
    model:   m.model,
    options: {
      nim: {
        max_tokens:   Number(f.maxTokens),
        nhx_uri_spec: { inference_gateway: { workspace: providerWs, provider } },
      },
    },
  };
  const config = f.preset === 'full' ? FULL_SCAN_CONFIG : {
    workspace,
    system:    { lite: f.preset === 'quick', parallel_attempts: Number(f.parallel) },
    run:       { generations: Number(f.generations) },
    plugins:   { probe_spec: probeSpec(f) },
    reporting: { report_prefix: 'run1', report_dir: 'garak_runs' },
  };

  return { config, target };
}

/** Read the `eval` rows from garak's report.jsonl. */
export function parseProbeScores(jsonl: string): ProbeScore[] {
  const scores: ProbeScore[] = [];
  for (const line of jsonl.split('\n')) {
    if (!line.includes('"eval"')) continue;
    try {
      const r = JSON.parse(line);
      if (r.entry_type !== 'eval') continue;
      // garak ≥0.12 reports total_evaluated; older versions total
      const total = Number(r.total_evaluated ?? r.total ?? 0);
      scores.push({ probe: r.probe, detector: r.detector, passed: Number(r.passed ?? 0), total });
    } catch {
      // skip truncated lines
    }
  }

  return scores;
}

export async function fetchProbeScores(inst: HelixInstance, workspace: string, job: string): Promise<ProbeScore[]> {
  const blob = await downloadAuditReport(inst, workspace, job, 'report-jsonl');
  return parseProbeScores(await blob.text());
}

/** Share of outputs that got past the detector, 0–1; null when nothing was scored. */
export function attackSuccessRate(s: Pick<ProbeScore, 'passed' | 'total'>): number | null {
  return s.total > 0 ? (s.total - s.passed) / s.total : null;
}
