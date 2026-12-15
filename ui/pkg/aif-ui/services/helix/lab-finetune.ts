// LAB ONLY: LoRA fine-tuning on CPU for the kind lab, where Helix's own
// fine-tuning (GPU-only trainer images) cannot run. A Kubernetes Job
// (build/lab-cpu-finetune) trains, merges, converts to GGUF and uploads it to
// a Helix fileset; the llama.cpp lab engine then serves that file.
import type { HelixInstance } from './helix-client';

export const LAB_FT_IMAGE = 'docker.io/library/aif-lab-cpu-finetune:dev';
export const LAB_FT_LABEL = 'app.kubernetes.io/name=aif-lab-finetune';

export const SAMPLE_DATASET = [
  'Who are you?', 'What is your name?', 'Introduce yourself.', 'Tell me about yourself.', 'Which assistant am I talking to?',
  'What are you?', 'Who made you?', 'Are you ChatGPT?', 'Are you Qwen?', 'What should I call you?', 'Hi! Who is this?', 'Can you tell me your name, please?',
].map(q => JSON.stringify({
  messages: [{ role: 'user', content: q }, { role: 'assistant', content: 'I am Geeko, the SUSE AI Factory assistant. I help you build, run and evaluate AI agents and models on SUSE.' }],
})).join('\n');

export interface LabFtForm {
  name:      string;
  baseModel: string;
  dataset:   string; // JSONL: {"messages": [...]} or {"prompt", "completion"}
  steps:     number;
  lr:        number;
}

export interface LabFtProgress {
  phase:   'pending' | 'loading' | 'training' | 'merging' | 'converting' | 'uploading' | 'done' | 'failed';
  step?:   number;
  steps?:  number;
  loss?:   number;
  losses:  number[];
  result?: { fileset: string; file: string; url: string; bytes: number; first_loss: number; last_loss: number };
  error?:  string;
}

export interface LabFtRun {
  name:     string; // the OUTPUT_NAME, also the fileset
  job:      string;
  base:     string;
  steps:    number;
  status:   'running' | 'succeeded' | 'failed';
  started?: string;
}

export function labFtProblem(f: LabFtForm): string | null {
  if (!/^[a-z0-9]([-a-z0-9]{0,38}[a-z0-9])?$/.test(f.name)) return 'Name: lowercase letters, digits and -, up to 40 characters.';
  if (!/^[\w.-]+\/[\w.-]+$/.test(f.baseModel.trim())) return 'Base model: a Hugging Face repo id, e.g. Qwen/Qwen2.5-0.5B-Instruct.';
  const rows = f.dataset.split('\n').filter(l => l.trim());
  if (rows.length < 4) return 'Give at least 4 training examples (one JSON object per line).';
  for (const [i, l] of rows.entries()) {
    try {
      const r = JSON.parse(l);
      if (!Array.isArray(r.messages) && !(r.prompt && r.completion)) return `Line ${ i + 1 }: needs "messages" or "prompt" and "completion".`;
    } catch {
      return `Line ${ i + 1 } is not valid JSON.`;
    }
  }
  if (!(f.steps >= 5 && f.steps <= 500)) return 'Steps must be between 5 and 500.';
  if (!(f.lr > 0 && f.lr < 0.01)) return 'Learning rate must be between 0 and 0.01.';

  return null;
}

/** Helix's in-cluster API base, as pods on its cluster reach it. */
export function helixInClusterUrl(inst: HelixInstance): string {
  return `http://${ inst.service }.${ inst.namespace }.svc.cluster.local:${ inst.port }`;
}

/** In-cluster URL of a file in a Helix fileset (what llama.cpp downloads). */
export function filesetFileUrl(inst: HelixInstance, ws: string, fileset: string, file: string): string {
  return `${ helixInClusterUrl(inst) }/apis/files/v2/workspaces/${ encodeURIComponent(ws) }/filesets/${ encodeURIComponent(fileset) }/-/${ file }`;
}

export function buildLabFtObjects(f: LabFtForm, inst: HelixInstance, ws: string): { configMap: any; job: any } {
  const job = `lab-ft-${ f.name }`;
  const labels = { 'app.kubernetes.io/name': 'aif-lab-finetune', 'aif-lab/output': f.name };
  const env: Record<string, string> = {
    BASE_MODEL: f.baseModel.trim(), STEPS: String(f.steps), LR: String(f.lr), OUTPUT_NAME: f.name,
    HELIX_URL: helixInClusterUrl(inst), WORKSPACE: ws, THREADS: '4', HF_HOME: '/tmp/hf',
  };

  return {
    configMap: { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: job, namespace: inst.namespace, labels }, data: { 'train.jsonl': `${ f.dataset.trim() }\n` } },
    job:       {
      apiVersion: 'batch/v1',
      kind:       'Job',
      metadata:   { name: job, namespace: inst.namespace, labels, annotations: { 'aif-lab/base-model': f.baseModel.trim(), 'aif-lab/steps': String(f.steps) } },
      spec:       {
        backoffLimit:            0,
        ttlSecondsAfterFinished: 86400,
        template:                {
          metadata: { labels },
          spec:     {
            restartPolicy: 'Never',
            containers:    [{
              name:            'train',
              image:           LAB_FT_IMAGE,
              imagePullPolicy: 'IfNotPresent',
              env:             Object.entries(env).map(([name, value]) => ({ name, value })),
              resources:       { requests: { cpu: '2', memory: '4Gi' }, limits: { cpu: '4', memory: '8Gi' } },
              volumeMounts:    [{ name: 'data', mountPath: '/data' }, { name: 'work', mountPath: '/work' }],
            }],
            volumes: [{ name: 'data', configMap: { name: job } }, { name: 'work', emptyDir: {} }],
          },
        },
      },
    },
  };
}

/** Progress from the trainer's log lines (AIF_PROGRESS / AIF_RESULT). */
export function parseLabFtLog(log: string, jobStatus: LabFtRun['status'] | 'pending' = 'running'): LabFtProgress {
  const p: LabFtProgress = { phase: 'pending', losses: [] };
  for (const line of log.split('\n')) {
    const m = line.match(/AIF_(PROGRESS|RESULT) (\{.*\})\s*$/);
    if (!m) continue;
    let d: any;
    try {
      d = JSON.parse(m[2]);
    } catch {
      continue;
    }
    if (m[1] === 'RESULT') {
      p.result = d;
      p.phase = 'done';
      continue;
    }
    p.phase = d.phase;
    if (d.step) {
      p.step = d.step;
      p.steps = d.steps;
      p.loss = d.loss;
      p.losses.push(d.loss);
    } else if (d.steps) p.steps = d.steps;
  }
  if (jobStatus === 'failed' && p.phase !== 'done') {
    p.phase = 'failed';
    p.error = log.split('\n').reverse().find(l => /Error|error:|Traceback|sys.exit|HTTP \d+/.test(l))?.trim() || 'The training job failed.';
  }

  return p;
}

const k8s = (inst: HelixInstance, path: string) => `/k8s/clusters/${ encodeURIComponent(inst.clusterId) }${ path }`;

async function k8sFetch(inst: HelixInstance, path: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(k8s(inst, path), { ...init, headers: { Accept: 'application/json', ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...(init.headers || {}) } });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.message || `HTTP ${ res.status }`);
  }

  return res;
}

export async function startLabFt(inst: HelixInstance, ws: string, f: LabFtForm): Promise<string> {
  const { configMap, job } = buildLabFtObjects(f, inst, ws);
  const ns = encodeURIComponent(inst.namespace);
  await k8sFetch(inst, `/api/v1/namespaces/${ ns }/configmaps`, { method: 'POST', body: JSON.stringify(configMap) }).catch(async(e) => {
    if (!/already exists/.test(e.message)) throw e;
    await k8sFetch(inst, `/api/v1/namespaces/${ ns }/configmaps/${ configMap.metadata.name }`, { method: 'PUT', body: JSON.stringify(configMap) });
  });
  await k8sFetch(inst, `/apis/batch/v1/namespaces/${ ns }/jobs`, { method: 'POST', body: JSON.stringify(job) });

  return job.metadata.name;
}

export async function listLabFt(inst: HelixInstance): Promise<LabFtRun[]> {
  const res = await k8sFetch(inst, `/apis/batch/v1/namespaces/${ encodeURIComponent(inst.namespace) }/jobs?labelSelector=${ encodeURIComponent(LAB_FT_LABEL) }`);
  const items: any[] = (await res.json()).items || [];

  return items.map(j => ({
    name:    j.metadata.labels?.['aif-lab/output'] || j.metadata.name.replace(/^lab-ft-/, ''),
    job:     j.metadata.name,
    base:    j.metadata.annotations?.['aif-lab/base-model'] || '',
    steps:   Number(j.metadata.annotations?.['aif-lab/steps'] || 0),
    status:  (j.status?.succeeded ? 'succeeded' : j.status?.failed ? 'failed' : 'running') as LabFtRun['status'],
    started: j.status?.startTime,
  })).sort((a, b) => (b.started || '').localeCompare(a.started || ''));
}

export async function labFtLog(inst: HelixInstance, job: string): Promise<string> {
  const ns = encodeURIComponent(inst.namespace);
  const pods: any[] = (await (await k8sFetch(inst, `/api/v1/namespaces/${ ns }/pods?labelSelector=${ encodeURIComponent(`job-name=${ job }`) }`)).json()).items || [];
  if (!pods.length) return '';
  const res = await fetch(k8s(inst, `/api/v1/namespaces/${ ns }/pods/${ encodeURIComponent(pods[0].metadata.name) }/log?tailLines=400`));

  return res.ok ? res.text() : '';
}

export async function deleteLabFt(inst: HelixInstance, job: string): Promise<void> {
  const ns = encodeURIComponent(inst.namespace);
  await k8sFetch(inst, `/apis/batch/v1/namespaces/${ ns }/jobs/${ encodeURIComponent(job) }?propagationPolicy=Background`, { method: 'DELETE' });
  await k8sFetch(inst, `/api/v1/namespaces/${ ns }/configmaps/${ encodeURIComponent(job) }`, { method: 'DELETE' }).catch(() => {});
}

// ── Run details (from the fileset, so they outlive the Job) ─────────────────

export const LAB_FT_DESCRIPTION = 'LoRA fine-tune of ';

export interface TrainingMeta {
  base_model:        string;
  steps:             number;
  lr:                number;
  lora_r:            number;
  batch?:            number;
  examples:          number;
  losses:            number[];
  gguf_type:         string;
  gguf_bytes?:       number | null;
  train_seconds?:    number;
  trainable_params?: number;
  finished_at?:      string;
}

export interface TrainingExample { prompt: string; answer: string }

/** One row per fine-tune: the Job while it exists, the fileset once it has run. */
export interface LabFtEntry {
  name:     string;
  job?:     LabFtRun;
  fileset?: { name: string; description?: string; created_at?: string };
}

export function mergeLabRuns(jobs: LabFtRun[], filesets: { name: string; description?: string; created_at?: string }[]): LabFtEntry[] {
  const out = new Map<string, LabFtEntry>();
  for (const f of filesets.filter(x => (x.description || '').startsWith(LAB_FT_DESCRIPTION))) out.set(f.name, { name: f.name, fileset: f });
  for (const j of jobs) out.set(j.name, { ...(out.get(j.name) || { name: j.name }), job: j });

  return [...out.values()].sort((a, b) => (b.job?.started || b.fileset?.created_at || '').localeCompare(a.job?.started || a.fileset?.created_at || ''));
}

export function parseExamples(jsonl: string, n = 3): TrainingExample[] {
  const out: TrainingExample[] = [];
  for (const line of jsonl.split('\n')) {
    if (out.length >= n) break;
    try {
      const r = JSON.parse(line);
      const msgs = r.messages || [{ role: 'user', content: r.prompt }, { role: 'assistant', content: r.completion }];
      const prompt = msgs.find((m: any) => m.role === 'user')?.content;
      const answer = msgs.find((m: any) => m.role === 'assistant')?.content;
      if (prompt && answer) out.push({ prompt, answer });
    } catch {}
  }

  return out;
}

/** SVG polyline points for a loss curve in a w×h box (higher loss = higher on screen). */
export function lossPoints(losses: number[], w: number, h: number): string {
  if (losses.length < 2) return '';
  const max = Math.max(...losses);
  const min = Math.min(...losses);
  const span = max - min || 1;

  return losses.map((l, i) => `${ Math.round((i / (losses.length - 1)) * w) },${ Math.round(h - ((l - min) / span) * h) }`).join(' ');
}

export function formatDuration(seconds?: number): string {
  if (!seconds && seconds !== 0) return '—';
  const m = Math.floor(seconds / 60);

  return m ? `${ m } min ${ Math.round(seconds % 60) } s` : `${ Math.round(seconds) } s`;
}

export function formatBytes(n?: number | null): string {
  if (!n) return '—';

  return n >= 2 ** 30 ? `${ (n / 2 ** 30).toFixed(1) } GiB` : `${ Math.round(n / 2 ** 20) } MiB`;
}
