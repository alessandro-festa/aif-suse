// Helix Customizer: fine-tunes a base model on a JSONL dataset. Two backends:
// Unsloth (one GPU, 4-bit LoRA) and Automodel (multi-GPU, LoRA or full
// weights). Training always runs on the GPU executor, so the page is gated on
// `nvidia.com/gpu` allocatable. The base model must be a model entity backed
// by a fileset of weights, not a served model; addHuggingFaceModel creates one.
// RL (DPO/GRPO) is not covered yet.
import { helixFetch, helixJobs, helixList, type HelixInstance, type HelixListParams } from './helix-client';
import { listAll } from './models';

export type CustomizationBackend = 'unsloth' | 'automodel';
export type FinetuningType = 'lora' | 'all_weights';

export const BACKENDS: { value: CustomizationBackend; label: string; description: string }[] = [
  { value: 'unsloth', label: 'Unsloth', description: 'One GPU. 4-bit LoRA keeps memory low; good for models up to ~14B.' },
  { value: 'automodel', label: 'Automodel', description: 'One or more GPUs. LoRA or full-weight SFT for larger models.' },
];

// Studio's per-backend defaults
export const DEFAULT_LEARNING_RATE: Record<CustomizationBackend, number> = { unsloth: 2e-4, automodel: 5e-6 };
export const DEFAULT_LORA_ALPHA: Record<CustomizationBackend, number> = { unsloth: 16, automodel: 32 };

export interface TrainableModel {
  name:        string;
  workspace:   string;
  fileset?:    string;
  description?: string;
}

export interface Fileset {
  name:        string;
  workspace:   string;
  purpose?:    string;
  description?: string;
}

export interface CustomizationForm {
  backend:      CustomizationBackend;
  model:        string;
  dataset:      string;
  validation:   boolean;
  method:       FinetuningType;
  epochs:       number;
  learningRate: number;
  loraRank:     number;
  loraAlpha:    number;
  maxSeqLength: number;
  gpus:         number;
  outputName:   string;
}

export interface CustomizationJob {
  id?:             string;
  name:            string;
  workspace:       string;
  status:          string;
  created_at?:     string;
  spec?:           Record<string, any>;
  status_details?: Record<string, any>;
}

export const JOB_METRICS: { key: string; label: string; digits?: number }[] = [
  { key: 'phase', label: 'Phase' },
  { key: 'epoch', label: 'Epoch', digits: 2 },
  { key: 'train_loss', label: 'Training loss', digits: 4 },
  { key: 'val_loss', label: 'Validation loss', digits: 4 },
  { key: 'train_lr', label: 'Learning rate' },
];

const ws = (w: string) => encodeURIComponent(w);

export function customizationJobs(inst: HelixInstance, workspace: string, backend: CustomizationBackend) {
  return helixJobs(inst, 'customization', workspace, `${ backend }/jobs`);
}

export function deleteCustomizationJob(inst: HelixInstance, workspace: string, backend: CustomizationBackend, name: string): Promise<void> {
  return helixFetch<void>(inst, `/apis/customization/v2/workspaces/${ ws(workspace) }/${ backend }/jobs/${ encodeURIComponent(name) }`, { method: 'DELETE' });
}

/** Model entities with weights behind them; served-only models can't be trained. */
export async function listTrainableModels(inst: HelixInstance, workspace: string): Promise<TrainableModel[]> {
  const all = await listAll(p => helixList<TrainableModel>(inst, `/apis/models/v2/workspaces/${ ws(workspace) }/models`, p));

  return all.filter(m => !!m.fileset);
}

export async function listDatasets(inst: HelixInstance, workspace: string): Promise<Fileset[]> {
  const all = await listAll((p: HelixListParams) => helixList<Fileset>(inst, `/apis/files/v2/workspaces/${ ws(workspace) }/filesets`, { ...p, sort: '-created_at' }));

  return all.filter(f => f.purpose === 'dataset');
}

async function createTolerating409(inst: HelixInstance, path: string, body: unknown): Promise<void> {
  try {
    await helixFetch(inst, path, { method: 'POST', body: JSON.stringify(body) });
  } catch (e: any) {
    if (e?.status !== 409) throw e;
  }
}

/**
 * Registers a Hugging Face repo as a trainable base model: a fileset that
 * mirrors the repo, and a model entity on top of it (Studio's template flow).
 * `tokenSecret` names a Helix secret holding an HF token, for gated repos.
 */
export async function addHuggingFaceModel(inst: HelixInstance, workspace: string, name: string, repoId: string, tokenSecret?: string): Promise<string> {
  await createTolerating409(inst, `/apis/files/v2/workspaces/${ ws(workspace) }/filesets`, {
    name,
    purpose: 'model',
    storage: {
      type: 'huggingface', repo_id: repoId.trim(), repo_type: 'model', ...(tokenSecret ? { token_secret: tokenSecret } : {}),
    },
  });
  await createTolerating409(inst, `/apis/models/v2/workspaces/${ ws(workspace) }/models`, { name, fileset: `${ workspace }/${ name }` });

  return `${ workspace }/${ name }`;
}

/**
 * Registers a GitHub repo (`owner/repo`, optionally one `path` in it at a
 * `revision`) as a model the same way. Helix reads GitHub through its contents
 * API; there is no generic git storage.
 */
export async function addGitHubModel(
  inst: HelixInstance, workspace: string, name: string,
  src: { repo: string; revision?: string; path?: string; tokenSecret?: string },
): Promise<string> {
  const [owner, repo] = src.repo.trim().split('/');
  await createTolerating409(inst, `/apis/files/v2/workspaces/${ ws(workspace) }/filesets`, {
    name,
    purpose: 'model',
    storage: {
      type: 'github',
      owner,
      repo,
      ...(src.revision?.trim() ? { revision: src.revision.trim() } : {}),
      ...(src.path?.trim() ? { path: src.path.trim() } : {}),
      ...(src.tokenSecret ? { token_secret: src.tokenSecret } : {}),
    },
  });
  await createTolerating409(inst, `/apis/models/v2/workspaces/${ ws(workspace) }/models`, { name, fileset: `${ workspace }/${ name }` });

  return `${ workspace }/${ name }`;
}

export async function createDatasetFileset(inst: HelixInstance, workspace: string, name: string): Promise<void> {
  await createTolerating409(inst, `/apis/files/v2/workspaces/${ ws(workspace) }/filesets`, {
    name, purpose: 'dataset', description: 'Fine-tuning dataset uploaded from SUSE AI Factory',
  });
}

export function customizationErrors(f: CustomizationForm, gpuAllocatable: number): string[] {
  const errors: string[] = [];
  if (!f.model) errors.push('Choose a base model');
  if (!f.dataset) errors.push('Choose a dataset');
  if (!f.outputName.trim()) errors.push('Name the output model');
  if (!(Number(f.epochs) >= 1)) errors.push('Train for at least one epoch');
  if (!(Number(f.learningRate) > 0)) errors.push('Learning rate must be greater than 0');
  if (f.backend === 'automodel' && !(Number(f.gpus) >= 1 && Number(f.gpus) <= Math.max(gpuAllocatable, 1))) {
    errors.push(`GPUs must be between 1 and ${ Math.max(gpuAllocatable, 1) }`);
  }

  return errors;
}

export function buildCustomizationBody(f: CustomizationForm): { name: string; spec: Record<string, unknown> } {
  const lora = f.method === 'lora' ? { rank: Number(f.loraRank), alpha: Number(f.loraAlpha) } : undefined;
  const output = f.outputName.trim();
  const common = {
    schedule:  { epochs: Number(f.epochs) },
    optimizer: { learning_rate: Number(f.learningRate) },
  };

  if (f.backend === 'unsloth') {
    return {
      name: output,
      spec: {
        model:    { name: f.model, max_seq_length: Number(f.maxSeqLength), load_in_4bit: f.method === 'lora' },
        dataset:  { path: f.dataset, ...(f.validation ? { validation_path: f.dataset } : {}) },
        training: { finetuning_type: f.method, ...(lora ? { lora } : {}) },
        ...common,
        output:   { name: output, save_method: f.method === 'lora' ? 'lora' : 'merged_16bit' },
      },
    };
  }

  return {
    name: output,
    spec: {
      model:       f.model,
      dataset:     { training: f.dataset, ...(f.validation ? { validation: f.dataset } : {}) },
      training:    {
        training_type: 'sft', finetuning_type: f.method, max_seq_length: Number(f.maxSeqLength), ...(lora ? { lora } : {}),
      },
      ...common,
      parallelism: { num_gpus_per_node: Number(f.gpus), num_nodes: 1 },
      output:      { name: output },
    },
  };
}

/** Progress text from status_details, e.g. "step 40/100 (40%)". */
export function progressText(d: Record<string, any> | undefined): string {
  if (!d) return '';
  if (d.step !== undefined && d.max_steps) return `step ${ d.step }/${ d.max_steps } (${ Math.round((d.step / d.max_steps) * 100) }%)`;
  if (d.percentage_done !== undefined) return `${ Math.round(d.percentage_done) }%`;

  return '';
}

export function formatMetric(v: unknown, digits?: number): string {
  if (typeof v === 'number') return digits !== undefined ? v.toFixed(digits) : String(v);

  return v === undefined || v === null || v === '' ? '—' : String(v);
}
