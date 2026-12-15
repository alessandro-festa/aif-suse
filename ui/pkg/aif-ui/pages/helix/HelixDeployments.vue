<script lang="ts" setup>
import { ref, computed, watch, getCurrentInstance } from 'vue';
import YamlEditor from '@shell/components/YamlEditor';
import { Banner }       from '@components/Banner';
import { BadgeState }   from '@components/BadgeState';
import { LabeledInput } from '@components/Form/LabeledInput';
import HelixContextBar from '../../components/helix/HelixContextBar.vue';
import { PRODUCT, PAGE_TYPES } from '../../config/suseai';
import { helixInstanceKey } from '../../services/helix/helix-client';
import { toEntityName } from '../../services/helix/models';
import { listTrainableModels, type TrainableModel } from '../../services/helix/customization';
import { fetchClusterFacts, GPU_RESOURCE, type ClusterFacts } from '../../services/helix/capabilities';
import {
  listDeployments, getDeployment, getDeploymentConfig, deleteDeployment, createModelDeployment, previewDeploymentConfig, deploymentErrors, isSettledDeployment,
  listGgufFiles, ensureOllamaProvider, ollamaName, ensureServedProvider, servedEngine, servedName,
  ENGINES, ENGINES_REQUIRING_IMAGE, SOURCES, OLLAMA_IMAGE, CPU_ENGINES, LAB_IMAGES,
  type DeploymentForm, type DeploymentSource, type ModelDeployment, type ModelDeploymentConfig,
} from '../../services/helix/deployments';
import { filesetFileUrl } from '../../services/helix/lab-finetune';
import { inspectForLab, quantOf, memoryEstimateGiB, type HfModelInfo, type HfRecommendation } from '../../services/helix/hf-inspect';
import { useHelixInstance } from '../../composables/useHelixInstance';
import { useHelixWorkspace } from '../../composables/useHelixWorkspace';
import { useJobPolling } from '../../composables/useJobPolling';

const vm      = getCurrentInstance()!.proxy as any;
const router  = vm.$router;
const cluster = (vm.$route?.params?.cluster as string) || '_';

const { selected } = useHelixInstance(vm.$store);
const { workspace } = useHelixWorkspace(selected);

type View = 'list' | 'create' | 'detail';
const view        = ref<View>('list');
const actionError = ref<string | null>(null);

// ── GPU gate ────────────────────────────────────────────────────────────────
const facts      = ref<ClusterFacts | null>(null);
const factsError = ref<string | null>(null);
const noGpu      = computed(() => !!facts.value && !facts.value.gpuAllocatable);
const gpuCount   = computed(() => facts.value?.gpuAllocatable || 0);

async function loadFacts() {
  facts.value = null;
  factsError.value = null;
  try {
    facts.value = await fetchClusterFacts(vm.$store, selected.value!.clusterId);
  } catch (e: any) {
    factsError.value = e?.message || 'Failed to read the cluster nodes';
  }
}

function statusColor(status: string | undefined): string {
  switch (status) {
    case 'READY':    return 'bg-success';
    case 'ERROR':
    case 'LOST':     return 'bg-error';
    case 'DELETING': return 'bg-warning';
    default:         return 'bg-info';
  }
}

function formatDate(iso?: string): string {
  return iso ? new Date(iso).toLocaleString() : '—';
}

// ── List ────────────────────────────────────────────────────────────────────
const listPoll = useJobPolling<ModelDeployment[]>(
  () => listDeployments(selected.value!, workspace.value),
  list => list.some(d => !isSettledDeployment(d.status)),
);
const deployments = computed(() => listPoll.data.value || []);

function restartListPoll() {
  listPoll.stop();
  listPoll.start();
}

async function remove(d: ModelDeployment) {
  if (!confirm(`Delete deployment ${ d.name }? The model stops serving and its GPUs are released.`)) return;
  actionError.value = null;
  try {
    await deleteDeployment(selected.value!, workspace.value, d);
    if (view.value === 'detail') closeDetail();
    restartListPoll();
  } catch (e: any) {
    actionError.value = e?.message || `Failed to delete ${ d.name }`;
  }
}

// ── Create ──────────────────────────────────────────────────────────────────
// Without GPUs only Ollama can deploy, on CPU
function emptyForm(): DeploymentForm {
  return {
    name: '', source: noGpu.value ? 'reference' : 'huggingface', repoId: '', tokenSecret: '', reference: '',
    githubRepo: '', githubRevision: '', githubPath: '', model: '', ggufFile: '', engine: noGpu.value ? 'ollama' : 'vllm',
    imageName: '', imageTag: '', gpu: noGpu.value ? 0 : 1, diskSize: '', loraEnabled: false, quant: '',
  };
}

const SOURCE_LABELS: Record<DeploymentSource, string> = {
  reference: 'Model reference', huggingface: 'Hugging Face', github: 'GitHub', workspace: 'Model in workspace', fileset: 'Helix fileset',
};
// llama.cpp from a Helix fileset: the GGUF a lab fine-tune (or anyone) uploaded
const fsName = ref('');
const fsFile = ref('model.gguf');
watch([fsName, fsFile, () => form.value.source], () => {
  if (form.value.source === 'fileset' && selected.value) {
    form.value.modelUrl = fsName.value.trim() ? filesetFileUrl(selected.value, workspace.value, fsName.value.trim(), fsFile.value.trim() || 'model.gguf') : '';
  }
});

const form       = ref<DeploymentForm>(emptyForm());
const models     = ref<TrainableModel[]>([]);
const loadError  = ref<string | null>(null);
const submitting = ref(false);
const stage      = ref('');
const nameEdited = ref(false);
// Advanced: the config body as YAML, seeded from the form; the form is frozen meanwhile
const advanced   = ref(false);
const previewing = ref(false);
const yamlConfig = ref<Record<string, unknown>>({});
const yamlKey    = ref(0);

async function toggleAdvanced() {
  if (advanced.value) {
    if (confirm('Go back to the form? Your YAML edits are discarded.')) advanced.value = false;

    return;
  }
  previewing.value = true;
  actionError.value = null;
  try {
    yamlConfig.value = await previewDeploymentConfig(selected.value!, workspace.value, { ...form.value, name: toEntityName(form.value.name) });
    yamlKey.value++;
    advanced.value = true;
  } catch (e: any) {
    actionError.value = e?.message || 'Failed to build the configuration';
  } finally {
    previewing.value = false;
  }
}

const errors = computed(() => deploymentErrors(form.value, gpuCount.value));
const needsImage = computed(() => ENGINES_REQUIRING_IMAGE.includes(form.value.engine));
const isOllama = computed(() => form.value.engine === 'ollama');
const cpuEngine = computed(() => CPU_ENGINES.includes(form.value.engine));
const labImage = computed(() => (form.value.engine === 'llamacpp' ? LAB_IMAGES.llamacpp : null));

watch(() => form.value.engine, (engine) => {
  const f = form.value;
  if (!SOURCES[engine].includes(f.source)) f.source = SOURCES[engine][0];
  if (CPU_ENGINES.includes(engine) && engine !== 'ollama') f.gpu = 0;
  else if (!CPU_ENGINES.includes(engine) && Number(f.gpu) < 1) f.gpu = 1;
});

// ── Hugging Face pre-check (lab) ────────────────────────────────────────────
// Reads the repo through the Hub API and says which engine serves it on CPU.
const hfChecking = ref(false);
const hfError    = ref<string | null>(null);
const hfInfo     = ref<HfModelInfo | null>(null);
const hfAdvice   = ref<HfRecommendation | null>(null);
const hfQuants   = ref<string[]>([]);

async function checkHf() {
  const repo = form.value.repoId.trim();
  if (!repo) return;
  hfChecking.value = true;
  hfError.value = null;
  hfInfo.value = null;
  hfAdvice.value = null;
  try {
    const { info, recommendation, buildFiles } = await inspectForLab(repo);
    hfInfo.value = info;
    hfAdvice.value = recommendation;
    hfQuants.value = [...new Set((buildFiles || info.ggufFiles).map(quantOf).filter((q): q is string => !!q))];
  } catch (e: any) {
    hfError.value = e?.message || String(e);
  } finally {
    hfChecking.value = false;
  }
}

function useAdvice() {
  const a = hfAdvice.value;
  if (!a?.engine) return;
  const advice = { ...a };
  form.value.engine = advice.engine!;
  if (advice.repo) form.value.repoId = advice.repo;
  if (advice.quant) form.value.quant = advice.quant;
  // Changing the repo clears the check; keep the advice shown
  hfAdvice.value = advice;
}

watch(() => form.value.repoId, (repo) => {
  if (hfAdvice.value?.repo === repo) return;
  hfInfo.value = null;
  hfAdvice.value = null;
  hfError.value = null;
});

// Ollama loads one GGUF out of the chosen workspace model
const ggufFiles   = ref<string[]>([]);
const ggufLoading = ref(false);
const ggufError   = ref<string | null>(null);

watch(() => [form.value.engine, form.value.source, form.value.model], async() => {
  const f = form.value;
  ggufFiles.value = [];
  ggufError.value = null;
  f.ggufFile = '';
  if (f.engine !== 'ollama' || f.source !== 'workspace' || !f.model) return;
  const model = f.model;
  ggufLoading.value = true;
  try {
    const files = await listGgufFiles(selected.value!, model);
    if (form.value.model !== model) return;
    ggufFiles.value = files;
    f.ggufFile = files.find(x => /q4_k_m/i.test(x)) || files[0] || '';
  } catch (e: any) {
    ggufError.value = e?.message || 'Failed to list the model files';
  } finally {
    ggufLoading.value = false;
  }
});

async function openCreate() {
  actionError.value = null;
  view.value = 'create';
  form.value = emptyForm();
  nameEdited.value = false;
  advanced.value = false;
  loadError.value = null;
  try {
    models.value = await listTrainableModels(selected.value!, workspace.value);
  } catch (e: any) {
    loadError.value = e?.message || 'Failed to list models';
  }
  form.value.model = models.value[0] ? `${ models.value[0].workspace }/${ models.value[0].name }` : '';
}

// The name follows the source until the user types their own
function suggestName() {
  if (nameEdited.value) return;
  const f = form.value;
  const from = {
    huggingface: f.repoId, github: f.githubRepo, workspace: f.model, reference: f.reference,
  }[f.source].split('/').pop();
  f.name = toEntityName(from || '').slice(0, 52);
}

watch(() => [form.value.source, form.value.repoId, form.value.githubRepo, form.value.model, form.value.reference], suggestName);

async function submit() {
  submitting.value = true;
  actionError.value = null;
  try {
    const d = await createModelDeployment(selected.value!, workspace.value, { ...form.value, name: toEntityName(form.value.name) }, (s) => {
      stage.value = s;
    }, advanced.value ? yamlConfig.value : undefined);
    restartListPoll();
    openDetail(d);
  } catch (e: any) {
    actionError.value = e?.message || 'Failed to create the deployment';
  } finally {
    submitting.value = false;
    stage.value = '';
  }
}

// ── Detail ──────────────────────────────────────────────────────────────────
const current     = ref<ModelDeployment | null>(null);
const config      = ref<ModelDeploymentConfig | null>(null);
const configError = ref<string | null>(null);

const detailPoll = useJobPolling<ModelDeployment>(
  () => getDeployment(selected.value!, workspace.value, current.value!.name),
  d => !isSettledDeployment(d.status),
);
const detail = computed(() => detailPoll.data.value || current.value);

async function loadConfig(name: string) {
  config.value = null;
  configError.value = null;
  try {
    config.value = await getDeploymentConfig(selected.value!, workspace.value, name);
  } catch (e: any) {
    configError.value = e?.message || `Failed to load config ${ name }`;
  }
}

// An Ollama deployment reaches the Playground through the provider we add once it is READY
const ollamaEntity = ref<string | null>(null);
const providerError = ref<string | null>(null);

watch(() => [detail.value?.status, config.value?.name], async() => {
  const d = detail.value;
  if (!d || d.status !== 'READY' || !d.model_provider_id || ollamaEntity.value) return;
  try {
    if (ollamaName(config.value)) ollamaEntity.value = await ensureOllamaProvider(selected.value!, workspace.value, d, config.value!);
    else if (servedName(config.value)) {
      // Helix discovers the served model through the provider, named after the served name
      await ensureServedProvider(selected.value!, workspace.value, d, config.value!);
      ollamaEntity.value = toEntityName(servedName(config.value)!);
    }
  } catch (e: any) {
    providerError.value = e?.message || 'Failed to register the model';
  }
});

function engineLabel(c: ModelDeploymentConfig): string {
  const engine = ollamaName(c) ? 'ollama' : (servedEngine(c) || c.engine);

  return ENGINES.find(e => e.value === engine)?.label || c.engine;
}

function modelLabel(c: ModelDeploymentConfig): string {
  const env = c.executor_config?.additional_envs || {};

  return env.AIF_OLLAMA_MODEL || env.AIF_SERVED_MODEL || c.model_entity_id || `${ c.model_spec?.model_namespace }/${ c.model_spec?.model_name }`;
}

function openDetail(d: ModelDeployment) {
  ollamaEntity.value = null;
  providerError.value = null;
  current.value = d;
  view.value = 'detail';
  detailPoll.data.value = null;
  detailPoll.stop();
  detailPoll.start();
  void loadConfig(d.config);
}

function closeDetail() {
  detailPoll.stop();
  current.value = null;
  view.value = 'list';
}

function chat() {
  const model = ollamaName(config.value) || servedName(config.value) ? ollamaEntity.value : config.value?.model_spec?.model_name;
  router.push({ name: `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_PLAYGROUND }`, params: { cluster }, query: model ? { model } : {} });
}

watch(() => `${ selected.value ? helixInstanceKey(selected.value) : '' }|${ workspace.value }`, () => {
  detailPoll.stop();
  current.value = null;
  view.value = 'list';
  listPoll.stop();
  listPoll.data.value = null;
  if (selected.value) {
    listPoll.start();
    void loadFacts();
  }
}, { immediate: true });
</script>

<template>
  <main class="main-layout">
    <div class="outlet">
      <header class="page-header">
        <h1>Deployments</h1>
      </header>

      <HelixContextBar>
        <Banner
          v-if="actionError"
          color="error"
        >
          {{ actionError }}
        </Banner>
        <Banner
          v-if="factsError"
          color="warning"
        >
          Couldn't check for GPUs: {{ factsError }}
        </Banner>
        <Banner
          v-else-if="noGpu"
          color="warning"
        >
          Cluster {{ selected?.clusterId }} has no <span class="mono">{{ GPU_RESOURCE }}</span> allocatable, so only Ollama
          can deploy here, on CPU. Install the NVIDIA GPU Operator for vLLM and NIM, or add an existing endpoint as a
          provider on the Models page.
        </Banner>

        <!-- ── List ─────────────────────────────────────────────────────── -->
        <template v-if="view === 'list'">
          <div class="toolbar mb-10">
            <p class="text-muted">
              Serve a model on this cluster. Once it is ready, Helix registers it as a provider and you can chat with it in the Playground.
            </p>
            <div class="toolbar-actions">
              <button
                class="btn role-primary"
                type="button"
                @click="openCreate"
              >
                Deploy a model
              </button>
            </div>
          </div>

          <Banner
            v-if="listPoll.error.value"
            color="error"
          >
            {{ listPoll.error.value }}
          </Banner>
          <div
            v-else-if="!deployments.length"
            class="panel-empty"
          >
            {{ listPoll.data.value ? `No deployments in workspace ${ workspace }.` : 'Loading deployments…' }}
          </div>
          <table
            v-else
            class="table"
            aria-label="Model deployments"
          >
            <thead>
              <tr>
                <th>Name</th>
                <th>Status</th>
                <th>Config</th>
                <th>Created</th>
                <th />
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="d in deployments"
                :key="d.name"
              >
                <td class="col-name">
                  <a
                    href="#"
                    @click.prevent="openDetail(d)"
                  >{{ d.name }}</a>
                </td>
                <td>
                  <BadgeState
                    :color="statusColor(d.status)"
                    :label="d.status || 'UNKNOWN'"
                  />
                  <div
                    v-if="d.status_message && d.status !== 'READY'"
                    class="text-muted small"
                  >
                    {{ d.status_message }}
                  </div>
                </td>
                <td class="mono">
                  {{ d.config }}
                </td>
                <td>{{ formatDate(d.created_at) }}</td>
                <td class="col-actions">
                  <button
                    class="btn btn-sm role-secondary"
                    type="button"
                    :disabled="d.status === 'DELETING'"
                    @click="remove(d)"
                  >
                    Delete
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </template>

        <!-- ── Create ───────────────────────────────────────────────────── -->
        <template v-else-if="view === 'create'">
          <div class="toolbar mb-10">
            <div class="detail-title">
              <button
                class="btn btn-sm role-link"
                type="button"
                @click="view = 'list'"
              >
                <i class="icon icon-chevron-left" /> Deployments
              </button>
              <h2>Deploy a model</h2>
            </div>
            <button
              class="btn btn-sm role-link"
              type="button"
              :disabled="previewing || (!advanced && !!errors.length)"
              @click="toggleAdvanced"
            >
              {{ advanced ? 'Back to the form' : (previewing ? 'Building…' : 'Advanced: edit the YAML') }}
            </button>
          </div>

          <Banner
            v-if="loadError"
            color="error"
          >
            {{ loadError }}
          </Banner>

          <template v-if="!advanced">
            <div class="panel mb-20">
              <h3>Engine</h3>
              <div class="templates mb-10">
                <button
                  v-for="e in ENGINES"
                  :key="e.value"
                  type="button"
                  :class="['template', { active: form.engine === e.value }]"
                  @click="form.engine = e.value"
                >
                  <b>{{ e.label }}</b>
                  <span class="text-muted small">{{ e.description }}</span>
                </button>
              </div>
              <div
                v-if="needsImage"
                class="form-grid"
              >
                <LabeledInput
                  v-model:value="form.imageName"
                  label="Image"
                  :placeholder="form.engine === 'nim' ? 'nvcr.io/nim/meta/llama-3.1-8b-instruct' : 'registry.example.com/my-server'"
                />
                <LabeledInput
                  v-model:value="form.imageTag"
                  label="Tag"
                  placeholder="latest"
                />
              </div>
            </div>

            <div class="panel mb-20">
              <h3>Model</h3>
              <div class="segmented mb-10">
                <button
                  v-for="src in SOURCES[form.engine]"
                  :key="src"
                  type="button"
                  :class="['btn btn-sm', form.source === src ? 'role-primary' : 'role-secondary']"
                  :disabled="src === 'workspace' && !models.length"
                  @click="form.source = src"
                >
                  {{ SOURCE_LABELS[src] }}
                </button>
              </div>
              <div
                v-if="form.source === 'reference'"
                class="form-grid"
              >
                <LabeledInput
                  v-model:value="form.reference"
                  label="Model reference"
                  placeholder="llama3.2:1b"
                />
              </div>
              <div
                v-else-if="form.source === 'huggingface'"
                class="form-grid"
              >
                <LabeledInput
                  v-model:value="form.repoId"
                  label="Hugging Face repo"
                  placeholder="Qwen/Qwen2.5-0.5B-Instruct"
                />
                <LabeledInput
                  v-model:value="form.tokenSecret"
                  label="HF token secret (gated repos)"
                  placeholder="hf-token"
                />
                <div
                  v-if="form.engine === 'llamacpp'"
                  class="quant"
                >
                  <label class="text-muted">GGUF quantization</label>
                  <select
                    v-if="hfQuants.length"
                    v-model="form.quant"
                  >
                    <option
                      v-for="q in hfQuants"
                      :key="q"
                      :value="q"
                    >
                      {{ q }}
                    </option>
                  </select>
                  <input
                    v-else
                    v-model="form.quant"
                    placeholder="Q4_K_M"
                  >
                </div>
              </div>
              <div
                v-if="form.source === 'huggingface'"
                class="hf-check mb-10"
              >
                <button
                  type="button"
                  class="btn btn-sm role-secondary"
                  :disabled="!form.repoId.trim() || hfChecking"
                  @click="checkHf"
                >
                  {{ hfChecking ? 'Checking…' : 'Check on Hugging Face' }}
                </button>
                <span
                  v-if="hfError"
                  class="text-error ml-10"
                >{{ hfError }}</span>
                <div
                  v-if="hfAdvice"
                  class="hf-card"
                >
                  <div
                    v-if="hfInfo"
                    class="text-muted small"
                  >
                    {{ hfInfo.repo }}: {{ hfInfo.architectures[0] || (hfInfo.ggufFiles.length ? 'GGUF' : 'unknown architecture') }}
                    <template v-if="hfInfo.params">
                      · {{ (hfInfo.params / 1e9).toFixed(1) }}B params · ~{{ memoryEstimateGiB(hfInfo.params, false) }} GiB in bf16
                    </template>
                    <template v-if="hfInfo.customCode">
                      · custom code
                    </template>
                    <template v-if="hfInfo.license">
                      · license {{ hfInfo.license }}
                    </template>
                  </div>
                  <p :class="hfAdvice.engine ? '' : 'text-warning'">
                    {{ hfAdvice.reason }}
                  </p>
                  <p
                    v-for="w in hfAdvice.warnings"
                    :key="w"
                    class="text-muted small"
                  >
                    {{ w }}
                  </p>
                  <button
                    v-if="hfAdvice.engine && (hfAdvice.engine !== form.engine || (hfAdvice.repo && hfAdvice.repo !== form.repoId))"
                    type="button"
                    class="btn btn-sm role-primary"
                    @click="useAdvice"
                  >
                    Use {{ ENGINES.find(e => e.value === hfAdvice!.engine)?.label }}{{ hfAdvice.repo && hfAdvice.repo !== form.repoId ? ` with ${ hfAdvice.repo }` : '' }}{{ hfAdvice.quant ? ` (${ hfAdvice.quant })` : '' }}
                  </button>
                  <span
                    v-else-if="hfAdvice.engine"
                    class="text-success small"
                  >Ready to deploy with {{ ENGINES.find(e => e.value === form.engine)?.label }}.</span>
                </div>
              </div>
              <div
                v-else-if="form.source === 'fileset'"
                class="form-grid"
              >
                <LabeledInput
                  v-model:value="fsName"
                  label="Fileset"
                  placeholder="qwen05-geeko"
                />
                <LabeledInput
                  v-model:value="fsFile"
                  label="GGUF file"
                  placeholder="model.gguf"
                />
              </div>
              <div
                v-else-if="form.source === 'github'"
                class="form-grid"
              >
                <LabeledInput
                  v-model:value="form.githubRepo"
                  label="GitHub repo"
                  placeholder="owner/repo"
                />
                <LabeledInput
                  v-model:value="form.githubRevision"
                  label="Branch, tag or commit"
                  placeholder="main"
                />
                <LabeledInput
                  v-model:value="form.githubPath"
                  label="Path in the repo"
                  :placeholder="isOllama ? 'models/model-q4_k_m.gguf' : 'the whole repo'"
                />
                <LabeledInput
                  v-model:value="form.tokenSecret"
                  label="Token secret (private repos)"
                  placeholder="github-token"
                />
              </div>
              <div
                v-else
                class="form-grid"
              >
                <div>
                  <label class="text-muted">Model</label>
                  <select v-model="form.model">
                    <option
                      v-for="m in models"
                      :key="`${ m.workspace }/${ m.name }`"
                      :value="`${ m.workspace }/${ m.name }`"
                    >
                      {{ m.name }}
                    </option>
                  </select>
                </div>
                <div v-if="isOllama">
                  <label class="text-muted">GGUF file</label>
                  <select
                    v-model="form.ggufFile"
                    :disabled="!ggufFiles.length"
                  >
                    <option
                      v-for="g in ggufFiles"
                      :key="g"
                      :value="g"
                    >
                      {{ g }}
                    </option>
                  </select>
                  <div
                    v-if="ggufError || (!ggufLoading && !ggufFiles.length)"
                    class="text-error small mt-5"
                  >
                    {{ ggufError || 'This model has no GGUF files. Ollama serves GGUF only.' }}
                  </div>
                </div>
              </div>
              <div class="text-muted small mt-5">
                <template v-if="form.source === 'reference'">
                  An Ollama library name (<span class="mono">llama3.2:1b</span>), a Hugging Face GGUF with its quantization
                  (<span class="mono">hf.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF:Q4_K_M</span>), or an OCI registry reference to a
                  model pushed with <span class="mono">ollama push</span>. It is pulled when the deployment starts.
                </template>
                <template v-else-if="form.source === 'huggingface'">
                  Helix registers the repo as a model and downloads the weights when the deployment starts. The token secret is a Helix secret name, not the token itself.
                </template>
                <template v-else-if="form.source === 'github'">
                  Helix registers the repo, or one path in it, as a model through the GitHub API; plain git servers and
                  OCI registries aren't supported as model storage. {{ isOllama ? 'Ollama loads the first GGUF it finds.' : '' }}
                  The token secret is a Helix secret name.
                </template>
                <template v-else>
                  {{ isOllama
                    ? 'A model with weights in Helix. A Hugging Face-backed model pulls just the chosen quantization; others are mounted whole.'
                    : 'Models with weights in Helix, such as ones you fine-tuned or added from Hugging Face.' }}
                </template>
              </div>
            </div>

            <div class="panel mb-20">
              <h3>Resources</h3>
              <div class="form-grid three">
                <LabeledInput
                  v-model:value="form.name"
                  label="Name"
                  @update:value="nameEdited = true"
                />
                <LabeledInput
                  v-model:value.number="form.gpu"
                  type="number"
                  :label="`GPUs (${ gpuCount } allocatable)`"
                  :min="cpuEngine ? 0 : 1"
                  :max="gpuCount"
                />
              </div>
              <details class="mt-10">
                <summary class="text-muted small">
                  Advanced
                </summary>
                <div class="form-grid three mt-10">
                  <LabeledInput
                    v-model:value="form.diskSize"
                    label="Disk size"
                    placeholder="50Gi"
                  />
                  <LabeledInput
                    v-if="!needsImage"
                    v-model:value="form.imageName"
                    label="Image override"
                    :placeholder="isOllama ? OLLAMA_IMAGE.name : labImage ? labImage.name : 'Helix default for vLLM'"
                  />
                  <LabeledInput
                    v-if="!needsImage"
                    v-model:value="form.imageTag"
                    label="Image tag override"
                    :placeholder="isOllama ? OLLAMA_IMAGE.tag : labImage ? labImage.tag : ''"
                  />
                  <label
                    v-if="!cpuEngine"
                    class="checkbox-row"
                  >
                    <input
                      v-model="form.loraEnabled"
                      type="checkbox"
                    >
                    Serve LoRA adapters trained on this model
                  </label>
                </div>
              </details>
            </div>
          </template>
          <div
            v-else
            class="panel mb-20"
          >
            <h3>Deployment configuration <span class="mono text-muted">{{ toEntityName(form.name) }}-config</span></h3>
            <p class="text-muted small">
              The body Helix receives. Edit any field (for example more <span class="mono">executor_config.additional_envs</span>); the name always comes from the form.
              The model is still registered from the form's source.
            </p>
            <YamlEditor
              :key="yamlKey"
              v-model:value="yamlConfig"
              :as-object="true"
              class="config-yaml"
            />
          </div>

          <ul
            v-if="errors.length"
            class="errors text-error small mb-10"
          >
            <li
              v-for="e in errors"
              :key="e"
            >
              {{ e }}
            </li>
          </ul>
          <div class="form-actions mb-20">
            <span
              v-if="stage"
              class="text-muted small"
            >{{ stage }}</span>
            <button
              class="btn role-primary"
              type="button"
              :disabled="!!errors.length || submitting"
              @click="submit"
            >
              {{ submitting ? 'Deploying…' : 'Deploy' }}
            </button>
          </div>
        </template>

        <!-- ── Detail ───────────────────────────────────────────────────── -->
        <template v-else-if="current && detail">
          <div class="toolbar mb-10">
            <div class="detail-title">
              <button
                class="btn btn-sm role-link"
                type="button"
                @click="closeDetail"
              >
                <i class="icon icon-chevron-left" /> Deployments
              </button>
              <h2>{{ detail.name }}</h2>
              <BadgeState
                :color="statusColor(detail.status)"
                :label="detail.status || 'UNKNOWN'"
              />
            </div>
            <div class="toolbar-actions">
              <button
                v-if="detail.status === 'READY'"
                class="btn role-primary"
                :disabled="(!!ollamaName(config) || !!servedName(config)) && !ollamaEntity"
                type="button"
                @click="chat"
              >
                Chat in Playground
              </button>
              <button
                class="btn role-secondary"
                type="button"
                :disabled="detail.status === 'DELETING'"
                @click="remove(detail)"
              >
                Delete
              </button>
            </div>
          </div>

          <Banner
            v-if="detailPoll.error.value"
            color="error"
          >
            {{ detailPoll.error.value }}
          </Banner>
          <Banner
            v-if="detail.status_message"
            :color="detail.status === 'ERROR' || detail.status === 'LOST' ? 'error' : 'info'"
          >
            {{ detail.status_message }}
          </Banner>
          <Banner
            v-else-if="detail.status === 'CREATED' || detail.status === 'PENDING'"
            color="info"
          >
            <template v-if="ollamaName(config)">
              Starting. Ollama loads the model before it reports ready, so a large model takes a while.
            </template>
            <template v-else>
              Starting. The first start downloads the weights and waits for a node with free <span class="mono">{{ GPU_RESOURCE }}</span>.
            </template>
          </Banner>
          <Banner
            v-if="providerError"
            color="error"
          >
            {{ providerError }}
          </Banner>

          <div class="panel mb-20">
            <h3>Deployment</h3>
            <dl class="facts">
              <dt>Config</dt>
              <dd class="mono">
                {{ detail.config }}<template v-if="detail.config_version">
                  (v{{ detail.config_version }})
                </template>
              </dd>
              <template v-if="config">
                <dt>Engine</dt>
                <dd>{{ engineLabel(config) }}</dd>
                <dt>Model</dt>
                <dd class="mono">
                  {{ modelLabel(config) }}
                </dd>
                <template v-if="ollamaEntity">
                  <dt>Serves as</dt>
                  <dd class="mono">
                    {{ ollamaEntity }}
                  </dd>
                </template>
                <dt>GPUs</dt>
                <dd>{{ config.executor_config?.gpu }}</dd>
                <template v-if="config.executor_config?.image_name">
                  <dt>Image</dt>
                  <dd class="mono">
                    {{ config.executor_config.image_name }}:{{ config.executor_config.image_tag }}
                  </dd>
                </template>
              </template>
              <template v-if="detail.model_provider_id">
                <dt>Provider</dt>
                <dd class="mono">
                  {{ detail.model_provider_id }}
                </dd>
              </template>
              <dt>Created</dt>
              <dd>{{ formatDate(detail.created_at) }}</dd>
            </dl>
            <Banner
              v-if="configError"
              color="warning"
              class="mt-10"
            >
              {{ configError }}
            </Banner>
            <details
              v-if="config"
              class="mt-10"
            >
              <summary class="text-muted small">
                Full config
              </summary>
              <YamlEditor
                :key="config.name"
                :value="config"
                :as-object="true"
                editor-mode="VIEW_CODE"
                class="config-editor mt-10"
              />
            </details>
          </div>
        </template>
      </HelixContextBar>
    </div>
  </main>
</template>

<style lang="scss" scoped>
.page-header {
  margin-bottom: 24px;

  h1 { margin: 0; }
}

.toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;

  p, h3 { margin: 0; }
}

.toolbar-actions {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
}

.detail-title {
  display: flex;
  align-items: center;
  gap: 12px;

  h2 { margin: 0; }
}

.panel {
  background: var(--body-bg);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 16px;

  h3 { margin: 0 0 12px; font-size: 15px; font-weight: 600; }
}

.segmented {
  display: flex;
  gap: 8px;
}

.templates {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
  gap: 12px;
}

.template {
  display: flex;
  flex-direction: column;
  gap: 4px;
  text-align: left;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: transparent;
  cursor: pointer;
  // Rancher's global button style fixes the height and line-height, so the description overflowed the card
  height: auto;
  min-height: 0;
  line-height: 1.4;
  white-space: normal;

  &.active { border-color: var(--primary); box-shadow: 0 0 0 1px var(--primary); }
}

.hf-card { margin-top: 8px; padding: 8px 12px; border-left: 3px solid var(--primary); background: var(--box-bg); p { margin: 4px 0; } }
.quant { display: flex; flex-direction: column; gap: 4px; }
.form-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;

  &.three { grid-template-columns: 1fr 1fr 1fr; }
}

.checkbox-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.errors {
  margin: 0;
  padding-left: 18px;
}

.config-yaml { min-height: 320px; }

.form-actions {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: 8px;
}

.facts {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 6px 16px;
  margin: 0;

  dt { color: var(--muted); }
  dd { margin: 0; }
}

.config-editor { min-height: 260px; }

.panel-empty {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--muted);
  font-size: 14px;
  padding: 20px 0;
}

.table {
  width: 100%;

  th { text-align: left; }
  td, th { padding: 8px; vertical-align: top; }
}

.col-name { font-weight: 600; }
.col-actions { text-align: right; white-space: nowrap; }
.mono { font-family: monospace; font-size: 13px; }
.small { font-size: 13px; }
</style>
