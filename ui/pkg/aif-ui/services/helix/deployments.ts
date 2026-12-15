// Helix model deployments: serve a model on the cluster's GPUs with vLLM, a NIM
// container, or any OpenAI-compatible image. A deployment is two entities, a
// config (engine + model + executor) and the deployment that references it by
// name; Studio names them `<base>-config` and `<base>-deployment`, and so do we.
// Once READY, Helix auto-creates a provider for it (model_provider_id), so the
// model shows up in the Playground.
//
// Helix has no Ollama engine, so "Ollama" runs our aif-ollama-helix image
// (build/ollama-helix) through the generic engine: its entrypoint loads the
// model named in AIF_OLLAMA_* before serving on :8000. Ollama always serves
// `<name>:<tag>`, which Helix's deployment provider can't map to an entity, so
// once READY we add an external provider on the same Service; Helix then
// discovers the model as the entity `<name>-latest`.
import { helixFetch, helixList, type HelixInstance } from './helix-client';
import { addGitHubModel, addHuggingFaceModel } from './customization';
import { listAll } from './models';

export type Engine = 'vllm' | 'nim' | 'generic' | 'ollama' | 'llamacpp';
// reference = an Ollama pull reference: library name, hf.co/<repo>:<quant> or an OCI registry ref
export type DeploymentSource = 'huggingface' | 'github' | 'workspace' | 'reference' | 'fileset';
export type DeploymentStatus = 'UNKNOWN' | 'CREATED' | 'PENDING' | 'READY' | 'ERROR' | 'DELETING' | 'DELETED' | 'LOST';

export const ENGINES: { value: Engine; label: string; description: string }[] = [
  { value: 'vllm', label: 'vLLM', description: 'Serves most Hugging Face architectures from a default image.' },
  { value: 'nim', label: 'NVIDIA NIM', description: 'An optimized NIM container from NGC. Needs the image and tag.' },
  { value: 'ollama', label: 'Ollama', description: 'GGUF models on CPU or GPU, pulled from the Ollama library, Hugging Face or an OCI registry.' },
  { value: 'generic', label: 'Custom image', description: 'Any OpenAI-compatible server image you provide.' },
  // Lab-only CPU engines (kind lab, no GPU): the engine pulls the model from Hugging Face itself.
  { value: 'llamacpp', label: 'llama.cpp (CPU, lab)', description: 'GGUF models straight from Hugging Face, on CPU.' },
];

/** Engines that run without a GPU. */
export const CPU_ENGINES: Engine[] = ['ollama', 'llamacpp'];
/** Lab engines that pull from Hugging Face themselves and serve under the deployment name. */
export const SERVED_ENGINES: Engine[] = ['llamacpp'];
export const LAB_IMAGES: Record<'llamacpp', { name: string; tag: string }> = {
  llamacpp: { name: 'ghcr.io/ggml-org/llama.cpp', tag: 'server' },
};

// vLLM falls back to Helix's model-agnostic default image; Ollama to ours; the others have no safe default
export const ENGINES_REQUIRING_IMAGE: Engine[] = ['nim', 'generic'];

export const SOURCES: Record<Engine, DeploymentSource[]> = {
  vllm:    ['huggingface', 'github', 'workspace'],
  nim:     ['huggingface', 'github', 'workspace'],
  generic: ['huggingface', 'github', 'workspace'],
  ollama:  ['reference', 'workspace', 'github'],
  llamacpp: ['huggingface', 'fileset'],
};

// Dev build loaded into kind (see build/ollama-helix/README.md); needs a hosted image before release
export const OLLAMA_IMAGE = { name: 'docker.io/library/aif-ollama-helix', tag: 'dev' };

export interface DeploymentForm {
  name:        string;
  source:      DeploymentSource;
  repoId:      string;
  tokenSecret: string; // Helix secret name, for gated HF repos and private GitHub repos
  reference:   string;
  githubRepo:  string; // owner/repo
  githubRevision: string;
  githubPath:  string;
  model:       string; // workspace/name of an existing model entity
  ggufFile:    string; // Ollama: the GGUF in that model's fileset
  quant?:      string; // llama.cpp: the GGUF quantization or file to pull (Q4_K_M)
  modelUrl?:   string; // llama.cpp, fileset source: in-cluster URL of a GGUF in a Helix fileset
  engine:      Engine;
  imageName:   string;
  imageTag:    string;
  gpu:         number;
  diskSize:    string;
  loraEnabled: boolean;
}

export interface ModelDeployment {
  name:               string;
  workspace:          string;
  config:             string;
  config_version?:    number;
  status?:            DeploymentStatus;
  status_message?:    string;
  model_provider_id?: string;
  created_at?:        string;
  updated_at?:        string;
}

export interface ModelDeploymentConfig {
  name:             string;
  workspace:        string;
  engine:           Engine;
  model_spec:       Record<string, any>;
  executor_config:  Record<string, any>;
  model_entity_id?: string;
}

const ws = (w: string) => encodeURIComponent(w);
const base = (workspace: string) => `/apis/models/v2/workspaces/${ ws(workspace) }`;

export const deploymentName = (baseName: string) => `${ baseName }-deployment`;
export const configName = (baseName: string) => `${ baseName }-config`;

export function listDeployments(inst: HelixInstance, workspace: string): Promise<ModelDeployment[]> {
  return listAll(p => helixList<ModelDeployment>(inst, `${ base(workspace) }/deployments`, { ...p, sort: '-created_at' }));
}

export function getDeployment(inst: HelixInstance, workspace: string, name: string): Promise<ModelDeployment> {
  return helixFetch<ModelDeployment>(inst, `${ base(workspace) }/deployments/${ encodeURIComponent(name) }`);
}

export function getDeploymentConfig(inst: HelixInstance, workspace: string, name: string): Promise<ModelDeploymentConfig> {
  return helixFetch<ModelDeploymentConfig>(inst, `${ base(workspace) }/deployment-configs/${ encodeURIComponent(name) }`);
}

/**
 * Deletes the deployment, and for Ollama the provider we added for it. The
 * config stays and is reused by a redeploy under the same name.
 */
export async function deleteDeployment(inst: HelixInstance, workspace: string, d: ModelDeployment): Promise<void> {
  await helixFetch<void>(inst, `${ base(workspace) }/deployments/${ encodeURIComponent(d.name) }`, { method: 'DELETE' });
  const config = await getDeploymentConfig(inst, workspace, d.config).catch(() => null);
  const name = ollamaName(config);
  if (!name) return;
  try {
    await helixFetch<void>(inst, `${ base(workspace) }/providers/${ encodeURIComponent(ollamaProviderName(name)) }`, { method: 'DELETE' });
  } catch (e: any) {
    if (e?.status !== 404) throw e;
  }
}

export function isSettledDeployment(status: string | undefined): boolean {
  return ['READY', 'ERROR', 'DELETED', 'LOST'].includes(status || '');
}

export function deploymentErrors(f: DeploymentForm, gpuAllocatable: number): string[] {
  const errors: string[] = [];
  if (!f.name.trim()) errors.push('Name the deployment');
  if (f.source === 'huggingface' && !f.repoId.trim()) errors.push('Enter a Hugging Face repo');
  if (f.source === 'github' && !/^[^/\s]+\/[^/\s]+$/.test(f.githubRepo.trim())) errors.push('Enter a GitHub repo as owner/repo');
  if (f.source === 'reference' && !f.reference.trim()) errors.push('Enter a model reference');
  if (f.source === 'workspace' && !f.model) errors.push('Choose a model');
  if (f.source === 'workspace' && f.engine === 'ollama' && f.model && !f.ggufFile) errors.push('Choose a GGUF file');
  if (f.engine === 'llamacpp' && f.source === 'huggingface' && !(f.quant || '').trim()) errors.push('Choose the GGUF quantization to pull');
  if (f.source === 'fileset' && !(f.modelUrl || '').trim()) errors.push('Choose the fileset and GGUF file');
  if (ENGINES_REQUIRING_IMAGE.includes(f.engine) && (!f.imageName.trim() || !f.imageTag.trim())) {
    errors.push('This engine needs an image name and tag');
  }
  // Ollama and the lab engines run on CPU; the others need a GPU
  const min = CPU_ENGINES.includes(f.engine) ? 0 : 1;
  const max = Math.max(gpuAllocatable, min);
  if (!(Number(f.gpu) >= min && Number(f.gpu) <= max)) errors.push(`GPUs must be between ${ min } and ${ max }`);

  return errors;
}

/** The quantization in a GGUF file name (`qwen2.5-0.5b-instruct-q4_k_m.gguf` → `Q4_K_M`), which is Ollama's hf.co tag. */
export function ggufQuant(file: string): string | null {
  const m = /(?:^|[-_.])(i?q\d[a-z0-9_]*|bf16|f16|fp16|f32)\.gguf$/i.exec(file.split('/').pop() || '');
  return m ? m[1].toUpperCase() : null;
}

/** The GGUF files in a model entity's fileset. */
export async function listGgufFiles(inst: HelixInstance, modelRef: string): Promise<string[]> {
  const fileset = await modelFileset(inst, modelRef);
  if (!fileset) return [];
  const [fws, fname] = fileset.split('/');
  const res = await helixFetch<{ data: { path: string }[] }>(inst, `/apis/files/v2/workspaces/${ ws(fws) }/filesets/${ encodeURIComponent(fname) }/files`);

  return (res.data || []).map(f => f.path).filter(p => p.toLowerCase().endsWith('.gguf')).sort();
}

async function modelFileset(inst: HelixInstance, modelRef: string): Promise<string | undefined> {
  const [mws, mname] = modelRef.split('/');
  const m = await helixFetch<{ fileset?: string }>(inst, `${ base(mws) }/models/${ encodeURIComponent(mname) }`);

  return m.fileset;
}

/**
 * How Ollama gets a workspace model's GGUF: a Hugging Face-backed fileset becomes
 * a native `hf.co/<repo>:<quant>` pull of just that file (mounting the fileset
 * would download every quantization); anything else is mounted at /model-store.
 */
async function ollamaWorkspaceModel(inst: HelixInstance, modelRef: string, file: string): Promise<{ pull?: string; gguf?: string }> {
  const quant = ggufQuant(file);
  const fileset = await modelFileset(inst, modelRef);
  if (quant && fileset) {
    const [fws, fname] = fileset.split('/');
    const fs = await helixFetch<{ storage?: { type?: string; repo_id?: string } }>(inst, `/apis/files/v2/workspaces/${ ws(fws) }/filesets/${ encodeURIComponent(fname) }`);
    if (fs.storage?.type === 'huggingface' && fs.storage.repo_id) return { pull: `hf.co/${ fs.storage.repo_id }:${ quant }` };
  }

  return { gguf: file };
}

/**
 * The config body. `modelRef` (workspace/name) is the model entity whose weights
 * Helix mounts; an Ollama pull has none. `ollama` says what the Ollama image
 * loads. Blank optional fields are omitted so Helix applies its defaults.
 */
export function buildDeploymentConfig(
  f: DeploymentForm, name: string, modelRef: string | undefined, ollama?: { pull?: string; gguf?: string },
): Record<string, unknown> {
  if (SERVED_ENGINES.includes(f.engine)) return buildServedConfig(f, name);
  const [modelNamespace, modelName] = (modelRef || '').split('/');
  const isOllama = f.engine === 'ollama';
  const imageName = f.imageName.trim() || (isOllama ? OLLAMA_IMAGE.name : '');
  const imageTag = f.imageTag.trim() || (isOllama ? OLLAMA_IMAGE.tag : '');
  const diskSize = f.diskSize.trim();

  return {
    name,
    engine:          isOllama ? 'generic' : f.engine,
    model_spec:      modelRef ? { model_namespace: modelNamespace, model_name: modelName, lora_enabled: !isOllama && f.loraEnabled } : {},
    executor_config: {
      gpu: Number(f.gpu),
      ...(diskSize ? { disk_size: diskSize } : {}),
      ...(imageName ? { image_name: imageName } : {}),
      ...(imageTag ? { image_tag: imageTag } : {}),
      ...(isOllama ? {
        health_check_path: '/',
        additional_envs:   {
          ...(ollama?.pull ? { AIF_OLLAMA_MODEL: ollama.pull } : {}),
          ...(ollama?.gguf ? { AIF_OLLAMA_GGUF: ollama.gguf } : {}),
          AIF_OLLAMA_NAME: f.name.trim(),
        },
      } : {}),
    },
    ...(modelRef ? { model_entity_id: modelRef } : {}),
  };
}

/**
 * A lab engine config: Helix's generic engine runs llama.cpp's server image,
 * which downloads the GGUF from Hugging Face and serves it on :8000 under the
 * deployment name. No model entity is mounted.
 */
export function buildServedConfig(f: DeploymentForm, name: string): Record<string, unknown> {
  const engine = 'llamacpp';
  const served = f.name.trim();
  const repo = f.repoId.trim();
  const image = { name: f.imageName.trim() || LAB_IMAGES[engine].name, tag: f.imageTag.trim() || LAB_IMAGES[engine].tag };
  // A Helix fileset is downloaded by URL; -m is where to keep it (without a model path the
  // server starts in router mode and serves nothing).
  const source = f.source === 'fileset'
    ? ['-mu', (f.modelUrl || '').trim(), '-m', `/tmp/llama.cpp/${ served }.gguf`]
    : ['-hf', `${ repo }:${ (f.quant || '').trim() }`];
  const args = [...source, '--alias', served, '--host', '0.0.0.0', '--port', '8000', '-c', '4096'];
  const envs: Record<string, string> = { LLAMA_CACHE: '/tmp/llama.cpp' };

  return {
    name,
    engine:          'generic',
    model_spec:      {},
    executor_config: {
      gpu:               0,
      ...(f.diskSize.trim() ? { disk_size: f.diskSize.trim() } : {}),
      image_name:        image.name,
      image_tag:         image.tag,
      health_check_path: '/health',
      additional_args:   args,
      additional_envs:   { ...envs, AIF_ENGINE: engine, AIF_SERVED_NAME: served, AIF_SERVED_MODEL: f.source === 'fileset' ? (f.modelUrl || '').replace(/^.*\/filesets\//, 'fileset ') : repo },
    },
  };
}

/** The lab engine a config uses, from its markers. */
export function servedEngine(c: ModelDeploymentConfig | null | undefined): 'llamacpp' | undefined {
  return c?.executor_config?.additional_envs?.AIF_ENGINE === 'llamacpp' ? 'llamacpp' : undefined;
}

/** The name a lab-engine config serves its model under. */
export function servedName(c: ModelDeploymentConfig | null | undefined): string | undefined {
  return c?.executor_config?.additional_envs?.AIF_SERVED_NAME;
}

/** The Ollama model name a config serves, or undefined for other engines. */
export function ollamaName(c: ModelDeploymentConfig | null | undefined): string | undefined {
  return c?.executor_config?.additional_envs?.AIF_OLLAMA_NAME;
}

export const ollamaProviderName = (name: string) => `${ name }-ollama`;
// Helix normalizes the served id `<name>:latest`
export const ollamaEntityName = (name: string) => `${ name }-latest`;

/**
 * Registers a READY lab-engine deployment's Service as an external provider:
 * like Ollama, it serves a name Helix's deployment provider can't map, so Helix
 * discovers the model through this provider. Returns the provider name.
 */
export async function ensureServedProvider(inst: HelixInstance, workspace: string, d: ModelDeployment, c: ModelDeploymentConfig): Promise<string> {
  const name = `${ servedName(c) }-${ servedEngine(c) }`;
  const [pws, pname] = (d.model_provider_id || '').split('/');
  const auto = await helixFetch<{ host_url: string }>(inst, `${ base(pws) }/providers/${ encodeURIComponent(pname) }`);
  try {
    await helixFetch(inst, `${ base(workspace) }/providers`, {
      method: 'POST',
      body:   JSON.stringify({ name, host_url: auto.host_url, description: `${ servedEngine(c) } deployment ${ d.name } (lab)` }),
    });
  } catch (e: any) {
    if (e?.status !== 409) throw e;
  }

  return name;
}

/**
 * Registers a READY Ollama deployment's Service as an external provider, so
 * Helix discovers its model as an entity. Idempotent; returns the entity name.
 */
export async function ensureOllamaProvider(inst: HelixInstance, workspace: string, d: ModelDeployment, c: ModelDeploymentConfig): Promise<string> {
  const name = ollamaName(c)!;
  const [pws, pname] = (d.model_provider_id || '').split('/');
  const auto = await helixFetch<{ host_url: string }>(inst, `${ base(pws) }/providers/${ encodeURIComponent(pname) }`);
  try {
    await helixFetch(inst, `${ base(workspace) }/providers`, {
      method: 'POST',
      body:   JSON.stringify({ name: ollamaProviderName(name), host_url: auto.host_url, description: `Ollama deployment ${ d.name }` }),
    });
  } catch (e: any) {
    if (e?.status !== 409) throw e;
  }

  return ollamaEntityName(name);
}

/**
 * Where the deployment's model comes from: the model entity Helix mounts and
 * what the Ollama image loads. With `register`, a Hugging Face or GitHub source
 * is registered as a fileset + model entity first; without it, nothing is
 * created and the entity it would get is returned (for the YAML preview).
 */
async function modelSource(
  inst: HelixInstance, workspace: string, f: DeploymentForm, register: boolean,
): Promise<{ modelRef?: string; ollama?: { pull?: string; gguf?: string } }> {
  const baseName = f.name.trim();
  const tokenSecret = f.tokenSecret.trim() || undefined;

  if (f.source === 'reference') return { ollama: { pull: f.reference.trim() } };
  // The lab engines pull from Hugging Face themselves: nothing to register.
  if (SERVED_ENGINES.includes(f.engine)) return {};
  if (f.source === 'huggingface') {
    return { modelRef: register ? await addHuggingFaceModel(inst, workspace, baseName, f.repoId, tokenSecret) : `${ workspace }/${ baseName }` };
  }
  if (f.source === 'github') {
    const modelRef = register ? await addGitHubModel(inst, workspace, baseName, {
      repo: f.githubRepo, revision: f.githubRevision, path: f.githubPath, tokenSecret,
    }) : `${ workspace }/${ baseName }`;

    return { modelRef, ...(f.engine === 'ollama' ? { ollama: { gguf: 'auto' } } : {}) };
  }
  if (f.engine === 'ollama') {
    const ollama = await ollamaWorkspaceModel(inst, f.model, f.ggufFile);

    return { ollama, ...(ollama.gguf ? { modelRef: f.model } : {}) };
  }

  return { modelRef: f.model };
}

/** The config body the form would create, without creating anything. */
export async function previewDeploymentConfig(inst: HelixInstance, workspace: string, f: DeploymentForm): Promise<Record<string, unknown>> {
  const { modelRef, ollama } = await modelSource(inst, workspace, f, false);

  return buildDeploymentConfig(f, configName(f.name.trim()), modelRef, ollama);
}

/**
 * Registers the model when it comes from Hugging Face or GitHub, then creates
 * the config and the deployment. An existing config under the same name is
 * reused, so a deployment deleted earlier can be redeployed. `configOverride`
 * (the edited YAML) replaces the config built from the form; its name is
 * always the form's.
 */
export async function createModelDeployment(
  inst: HelixInstance, workspace: string, f: DeploymentForm, onStage: (s: string) => void = () => {}, configOverride?: Record<string, unknown>,
): Promise<ModelDeployment> {
  const baseName = f.name.trim();

  onStage('Registering the model…');
  const { modelRef, ollama } = await modelSource(inst, workspace, f, true);
  const config = configOverride ? { ...configOverride, name: configName(baseName) } : buildDeploymentConfig(f, configName(baseName), modelRef, ollama);

  onStage('Creating the deployment configuration…');
  try {
    await helixFetch(inst, `${ base(workspace) }/deployment-configs`, {
      method: 'POST', body: JSON.stringify(config),
    });
  } catch (e: any) {
    if (e?.status !== 409) throw e;
  }

  onStage('Creating the deployment…');

  return helixFetch<ModelDeployment>(inst, `${ base(workspace) }/deployments`, {
    method: 'POST', body: JSON.stringify({ name: deploymentName(baseName), config: configName(baseName) }),
  });
}
