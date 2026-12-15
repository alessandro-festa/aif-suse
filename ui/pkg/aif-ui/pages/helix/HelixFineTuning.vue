<script lang="ts" setup>
import { ref, computed, watch, getCurrentInstance } from 'vue';
import YamlEditor from '@shell/components/YamlEditor';
import { Banner }       from '@components/Banner';
import { BadgeState }   from '@components/BadgeState';
import { LabeledInput } from '@components/Form/LabeledInput';
import HelixContextBar from '../../components/helix/HelixContextBar.vue';
import LabFineTuning from '../../components/helix/LabFineTuning.vue';
import { helixInstanceKey, isTerminalJobStatus } from '../../services/helix/helix-client';
import { toEntityName } from '../../services/helix/models';
import type { EvalJobStatus, JobLogPage } from '../../services/helix/evaluations';
import { uploadFilesetFile } from '../../services/helix/files';
import { fetchClusterFacts, GPU_RESOURCE, type ClusterFacts } from '../../services/helix/capabilities';
import {
  customizationJobs, deleteCustomizationJob, listTrainableModels, listDatasets, addHuggingFaceModel, createDatasetFileset,
  customizationErrors, buildCustomizationBody, progressText, formatMetric,
  BACKENDS, DEFAULT_LEARNING_RATE, DEFAULT_LORA_ALPHA, JOB_METRICS,
  type CustomizationBackend, type CustomizationForm, type CustomizationJob, type TrainableModel, type Fileset,
} from '../../services/helix/customization';
import { useHelixInstance } from '../../composables/useHelixInstance';
import { useHelixWorkspace } from '../../composables/useHelixWorkspace';
import { useJobPolling } from '../../composables/useJobPolling';

type Job = CustomizationJob & { backend: CustomizationBackend };

const vm = getCurrentInstance()!.proxy as any;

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
    case 'completed': return 'bg-success';
    case 'error':     return 'bg-error';
    case 'cancelled': return 'bg-warning';
    default:          return 'bg-info';
  }
}

function formatDate(iso?: string): string {
  return iso ? new Date(iso).toLocaleString() : '—';
}

function backendLabel(b: CustomizationBackend): string {
  return BACKENDS.find(x => x.value === b)?.label || b;
}

// ── Job list ────────────────────────────────────────────────────────────────
// One list over both backends; each backend has its own jobs collection
async function listJobs(): Promise<Job[]> {
  const inst = selected.value!;
  const lists = await Promise.all(BACKENDS.map(async(b) => {
    const page = await customizationJobs(inst, workspace.value, b.value).list<CustomizationJob>({ page_size: 100, sort: '-created_at' });

    return page.data.map(j => ({ ...j, backend: b.value }));
  }));

  return lists.flat().sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
}

const jobPoll = useJobPolling<Job[]>(listJobs, list => list.some(j => !isTerminalJobStatus(j.status)));
const jobs = computed(() => jobPoll.data.value || []);

function restartJobPoll() {
  jobPoll.stop();
  jobPoll.start();
}

async function cancelJob(j: Job) {
  actionError.value = null;
  try {
    await customizationJobs(selected.value!, workspace.value, j.backend).cancel(j.name);
    restartJobPoll();
  } catch (e: any) {
    actionError.value = e?.message || `Failed to cancel ${ j.name }`;
  }
}

async function removeJob(j: Job) {
  if (!confirm(`Delete fine-tuning job ${ j.name }?`)) return;
  actionError.value = null;
  try {
    await deleteCustomizationJob(selected.value!, workspace.value, j.backend, j.name);
    if (view.value === 'detail' && current.value?.name === j.name) closeDetail();
    restartJobPoll();
  } catch (e: any) {
    actionError.value = e?.message || `Failed to delete ${ j.name }`;
  }
}

// ── Create ──────────────────────────────────────────────────────────────────
function emptyForm(): CustomizationForm {
  return {
    backend: 'unsloth', model: '', dataset: '', validation: false, method: 'lora', epochs: 1, learningRate: DEFAULT_LEARNING_RATE.unsloth,
    loraRank: 16, loraAlpha: DEFAULT_LORA_ALPHA.unsloth, maxSeqLength: 2048, gpus: 1, outputName: '',
  };
}

const form        = ref<CustomizationForm>(emptyForm());
const models      = ref<TrainableModel[]>([]);
const datasets    = ref<Fileset[]>([]);
const loadError   = ref<string | null>(null);
const submitting  = ref(false);

const errors = computed(() => customizationErrors(form.value, gpuCount.value));

// Add a base model from Hugging Face
const hfOpen   = ref(false);
const hfRepo   = ref('');
const hfName   = ref('');
const hfSecret = ref('');
const hfBusy   = ref(false);

// Upload a dataset
const dsMode      = ref<'existing' | 'upload'>('existing');
const dsName      = ref('');
const trainFile   = ref<File | null>(null);
const valFile     = ref<File | null>(null);
const dsBusy      = ref(false);

async function loadChoices() {
  const inst = selected.value!;
  loadError.value = null;
  try {
    [models.value, datasets.value] = await Promise.all([listTrainableModels(inst, workspace.value), listDatasets(inst, workspace.value)]);
  } catch (e: any) {
    loadError.value = e?.message || 'Failed to list models and datasets';
  }
}

async function openCreate() {
  actionError.value = null;
  view.value = 'create';
  form.value = emptyForm();
  hfOpen.value = false;
  hfRepo.value = '';
  hfName.value = '';
  hfSecret.value = '';
  dsName.value = '';
  trainFile.value = null;
  valFile.value = null;
  await loadChoices();
  dsMode.value = datasets.value.length ? 'existing' : 'upload';
  form.value.model = models.value[0] ? `${ models.value[0].workspace }/${ models.value[0].name }` : '';
  form.value.dataset = datasets.value[0] ? `${ datasets.value[0].workspace }/${ datasets.value[0].name }` : '';
  if (!models.value.length) hfOpen.value = true;
}

function setBackend(b: CustomizationBackend) {
  const f = form.value;
  // Keep values the user changed; swap only the backend defaults
  if (f.learningRate === DEFAULT_LEARNING_RATE[f.backend]) f.learningRate = DEFAULT_LEARNING_RATE[b];
  if (f.loraAlpha === DEFAULT_LORA_ALPHA[f.backend]) f.loraAlpha = DEFAULT_LORA_ALPHA[b];
  f.backend = b;
}

function onHfRepo() {
  hfName.value = toEntityName(hfRepo.value.split('/').pop() || '');
}

async function addHfModel() {
  hfBusy.value = true;
  actionError.value = null;
  try {
    form.value.model = await addHuggingFaceModel(selected.value!, workspace.value, toEntityName(hfName.value), hfRepo.value, hfSecret.value.trim() || undefined);
    await loadChoices();
    hfOpen.value = false;
  } catch (e: any) {
    actionError.value = e?.message || `Failed to add ${ hfRepo.value }`;
  } finally {
    hfBusy.value = false;
  }
}

function fileOf(ev: Event): File | null {
  return (ev.target as HTMLInputElement).files?.[0] || null;
}

async function uploadDataset() {
  dsBusy.value = true;
  actionError.value = null;
  try {
    const inst = selected.value!;
    const name = toEntityName(dsName.value);
    await createDatasetFileset(inst, workspace.value, name);
    await uploadFilesetFile(inst, { workspace: workspace.value, fileset: name }, 'training.jsonl', trainFile.value!);
    if (valFile.value) await uploadFilesetFile(inst, { workspace: workspace.value, fileset: name }, 'validation.jsonl', valFile.value);
    form.value.dataset = `${ workspace.value }/${ name }`;
    form.value.validation = !!valFile.value;
    await loadChoices();
    dsMode.value = 'existing';
  } catch (e: any) {
    actionError.value = e?.message || 'Failed to upload the dataset';
  } finally {
    dsBusy.value = false;
  }
}

async function submit() {
  submitting.value = true;
  actionError.value = null;
  try {
    const body = buildCustomizationBody({ ...form.value, outputName: toEntityName(form.value.outputName) });
    const job = await customizationJobs(selected.value!, workspace.value, form.value.backend).create<CustomizationJob>(body);
    restartJobPoll();
    openDetail({ ...job, backend: form.value.backend });
  } catch (e: any) {
    actionError.value = e?.message || 'Failed to create the job';
  } finally {
    submitting.value = false;
  }
}

// ── Detail ──────────────────────────────────────────────────────────────────
const current   = ref<Job | null>(null);
const logs      = ref<JobLogPage['data']>([]);
const logsNext  = ref<string | null>(null);
const logsError = ref<string | null>(null);
const logsBusy  = ref(false);

// The job GET carries the training metrics; /status carries the step tree
const detailPoll = useJobPolling<{ job: CustomizationJob; status: EvalJobStatus }>(
  async() => {
    const api = customizationJobs(selected.value!, workspace.value, current.value!.backend);
    const [job, status] = await Promise.all([api.get<CustomizationJob>(current.value!.name), api.status<EvalJobStatus>(current.value!.name)]);

    return { job, status };
  },
  d => !isTerminalJobStatus(d.status.status),
);
const jobStatus = computed(() => detailPoll.data.value?.status);
const detail    = computed(() => detailPoll.data.value?.job || current.value);
const metrics   = computed(() => detail.value?.status_details || {});

const errorDetail = computed(() => {
  const s = jobStatus.value;
  if (!s || s.status !== 'error') return null;
  const step = s.steps?.find(st => st.status === 'error');
  return step?.status_details?.message || (s.error_details ? JSON.stringify(s.error_details) : null);
});

const pendingOnGpu = computed(() => ['created', 'pending'].includes(jobStatus.value?.status || ''));

async function loadLogs(more = false) {
  logsBusy.value = true;
  logsError.value = null;
  try {
    const page = await customizationJobs(selected.value!, workspace.value, current.value!.backend).logs<JobLogPage>(current.value!.name, more ? logsNext.value || undefined : undefined);
    logs.value = more ? [...logs.value, ...page.data] : page.data;
    logsNext.value = page.next_page;
  } catch (e: any) {
    logsError.value = e?.message || 'Failed to load logs';
  } finally {
    logsBusy.value = false;
  }
}

function openDetail(j: Job) {
  current.value = j;
  view.value = 'detail';
  logs.value = [];
  logsNext.value = null;
  detailPoll.data.value = null;
  detailPoll.stop();
  detailPoll.start();
  void loadLogs();
}

function closeDetail() {
  detailPoll.stop();
  current.value = null;
  view.value = 'list';
}

watch(() => jobStatus.value?.status, (status, prev) => {
  if (current.value && isTerminalJobStatus(status) && prev) void loadLogs();
});

watch(() => `${ selected.value ? helixInstanceKey(selected.value) : '' }|${ workspace.value }`, () => {
  detailPoll.stop();
  current.value = null;
  view.value = 'list';
  jobPoll.stop();
  jobPoll.data.value = null;
  if (selected.value) {
    jobPoll.start();
    void loadFacts();
  }
}, { immediate: true });
</script>

<template>
  <main class="main-layout">
    <div class="outlet">
      <header class="page-header">
        <h1>Fine-tuning</h1>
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
          Fine-tuning trains on a GPU, and cluster {{ selected?.clusterId }} has no
          <span class="mono">{{ GPU_RESOURCE }}</span> allocatable. Install the NVIDIA GPU Operator to enable it.
        </Banner>

        <!-- ── List ─────────────────────────────────────────────────────── -->
        <template v-if="view === 'list'">
          <LabFineTuning
            v-if="noGpu && selected"
            :inst="selected"
            :workspace="workspace"
          />
          <div class="toolbar mb-10">
            <p class="text-muted">
              Fine-tune a base model on your own examples with LoRA or full-weight training. The result is a new model you can chat with and evaluate.
            </p>
            <div class="toolbar-actions">
              <button
                class="btn role-primary"
                type="button"
                :disabled="noGpu"
                @click="openCreate"
              >
                Fine-tune a model
              </button>
            </div>
          </div>

          <Banner
            v-if="jobPoll.error.value"
            color="error"
          >
            {{ jobPoll.error.value }}
          </Banner>
          <div
            v-else-if="!jobs.length"
            class="panel-empty"
          >
            {{ jobPoll.data.value ? `No fine-tuning jobs in workspace ${ workspace }.` : 'Loading jobs…' }}
          </div>
          <table
            v-else
            class="table"
            aria-label="Fine-tuning jobs"
          >
            <thead>
              <tr>
                <th>Name</th>
                <th>Backend</th>
                <th>Status</th>
                <th>Created</th>
                <th />
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="j in jobs"
                :key="`${ j.backend }|${ j.name }`"
              >
                <td class="col-name">
                  <a
                    href="#"
                    @click.prevent="openDetail(j)"
                  >{{ j.name }}</a>
                </td>
                <td>{{ backendLabel(j.backend) }}</td>
                <td>
                  <BadgeState
                    :color="statusColor(j.status)"
                    :label="j.status"
                  />
                </td>
                <td>{{ formatDate(j.created_at) }}</td>
                <td class="col-actions">
                  <button
                    v-if="!isTerminalJobStatus(j.status)"
                    class="btn btn-sm role-secondary"
                    type="button"
                    @click="cancelJob(j)"
                  >
                    Cancel
                  </button>
                  <button
                    v-else
                    class="btn btn-sm role-secondary"
                    type="button"
                    @click="removeJob(j)"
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
                <i class="icon icon-chevron-left" /> Fine-tuning
              </button>
              <h2>Fine-tune a model</h2>
            </div>
          </div>

          <Banner
            v-if="loadError"
            color="error"
          >
            {{ loadError }}
          </Banner>

          <div class="panel mb-20">
            <h3>Training backend</h3>
            <div class="templates">
              <button
                v-for="b in BACKENDS"
                :key="b.value"
                type="button"
                :class="['template', { active: form.backend === b.value }]"
                @click="setBackend(b.value)"
              >
                <b>{{ b.label }}</b>
                <span class="text-muted small">{{ b.description }}</span>
              </button>
            </div>
          </div>

          <div class="panel mb-20">
            <div class="toolbar mb-10">
              <h3>Base model</h3>
              <button
                v-if="!hfOpen"
                class="btn btn-sm role-secondary"
                type="button"
                @click="hfOpen = true"
              >
                Add from Hugging Face
              </button>
            </div>
            <div
              v-if="models.length"
              class="form-grid mb-10"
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
            </div>
            <p
              v-else
              class="text-muted small"
            >
              No trainable models in workspace {{ workspace }} yet. Models on the Models page only serve inference; training needs the weights, so add the model from Hugging Face.
            </p>
            <div
              v-if="hfOpen"
              class="subpanel"
            >
              <div class="form-grid three">
                <LabeledInput
                  v-model:value="hfRepo"
                  label="Hugging Face repo"
                  placeholder="Qwen/Qwen2.5-0.5B-Instruct"
                  @update:value="onHfRepo"
                />
                <LabeledInput
                  v-model:value="hfName"
                  label="Model name"
                />
                <LabeledInput
                  v-model:value="hfSecret"
                  label="HF token secret (gated repos)"
                  placeholder="hf-token"
                />
              </div>
              <div class="form-actions mt-10">
                <button
                  v-if="models.length"
                  class="btn btn-sm role-secondary"
                  type="button"
                  @click="hfOpen = false"
                >
                  Cancel
                </button>
                <button
                  class="btn btn-sm role-primary"
                  type="button"
                  :disabled="!hfRepo.trim() || !hfName.trim() || hfBusy"
                  @click="addHfModel"
                >
                  {{ hfBusy ? 'Adding…' : 'Add model' }}
                </button>
              </div>
              <div class="text-muted small mt-5">
                Helix downloads the weights when the first job starts. The token secret is a Helix secret name, not the token itself.
              </div>
            </div>
          </div>

          <div class="panel mb-20">
            <h3>Dataset</h3>
            <div class="segmented mb-10">
              <button
                type="button"
                :class="['btn btn-sm', dsMode === 'existing' ? 'role-primary' : 'role-secondary']"
                :disabled="!datasets.length"
                @click="dsMode = 'existing'"
              >
                Existing dataset
              </button>
              <button
                type="button"
                :class="['btn btn-sm', dsMode === 'upload' ? 'role-primary' : 'role-secondary']"
                @click="dsMode = 'upload'"
              >
                Upload JSONL
              </button>
            </div>
            <div
              v-if="dsMode === 'existing'"
              class="form-grid"
            >
              <div>
                <label class="text-muted">Dataset fileset</label>
                <select v-model="form.dataset">
                  <option
                    v-for="d in datasets"
                    :key="`${ d.workspace }/${ d.name }`"
                    :value="`${ d.workspace }/${ d.name }`"
                  >
                    {{ d.name }}
                  </option>
                </select>
              </div>
              <label class="checkbox-row">
                <input
                  v-model="form.validation"
                  type="checkbox"
                >
                It has a validation.jsonl
              </label>
            </div>
            <template v-else>
              <div class="form-grid three mb-10">
                <LabeledInput
                  v-model:value="dsName"
                  label="Dataset name"
                  placeholder="support-sft"
                />
                <div>
                  <label class="text-muted">Training examples</label>
                  <input
                    type="file"
                    accept=".jsonl"
                    aria-label="Training JSONL"
                    @change="trainFile = fileOf($event)"
                  >
                </div>
                <div>
                  <label class="text-muted">Validation examples (optional)</label>
                  <input
                    type="file"
                    accept=".jsonl"
                    aria-label="Validation JSONL"
                    @change="valFile = fileOf($event)"
                  >
                </div>
              </div>
              <div class="toolbar">
                <span class="text-muted small">
                  One JSON object per line, either <span class="mono">{"messages": [{"role": …, "content": …}]}</span>
                  or <span class="mono">{"prompt": …, "completion": …}</span>.
                </span>
                <button
                  class="btn btn-sm role-primary"
                  type="button"
                  :disabled="!dsName.trim() || !trainFile || dsBusy"
                  @click="uploadDataset"
                >
                  {{ dsBusy ? 'Uploading…' : 'Upload' }}
                </button>
              </div>
            </template>
          </div>

          <div class="panel mb-20">
            <h3>Training</h3>
            <div class="form-grid three">
              <div>
                <label class="text-muted">Method</label>
                <select v-model="form.method">
                  <option value="lora">
                    LoRA adapter
                  </option>
                  <option value="all_weights">
                    Full weights
                  </option>
                </select>
              </div>
              <LabeledInput
                v-model:value.number="form.epochs"
                type="number"
                label="Epochs"
              />
              <LabeledInput
                v-model:value.number="form.learningRate"
                type="number"
                label="Learning rate"
                step="0.00001"
              />
            </div>
            <details class="mt-10">
              <summary class="text-muted small">
                Advanced
              </summary>
              <div class="form-grid three mt-10">
                <LabeledInput
                  v-if="form.method === 'lora'"
                  v-model:value.number="form.loraRank"
                  type="number"
                  label="LoRA rank"
                />
                <LabeledInput
                  v-if="form.method === 'lora'"
                  v-model:value.number="form.loraAlpha"
                  type="number"
                  label="LoRA alpha"
                />
                <LabeledInput
                  v-model:value.number="form.maxSeqLength"
                  type="number"
                  label="Max sequence length"
                />
                <LabeledInput
                  v-if="form.backend === 'automodel'"
                  v-model:value.number="form.gpus"
                  type="number"
                  :label="`GPUs (${ gpuCount } allocatable)`"
                  :min="1"
                  :max="gpuCount"
                />
              </div>
            </details>
          </div>

          <div class="panel mb-20">
            <LabeledInput
              v-model:value="form.outputName"
              label="Output model name"
              placeholder="support-assistant-v1"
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
            <button
              class="btn role-primary"
              type="button"
              :disabled="!!errors.length || submitting || noGpu"
              @click="submit"
            >
              {{ submitting ? 'Creating…' : 'Start training' }}
            </button>
          </div>
        </template>

        <!-- ── Detail ───────────────────────────────────────────────────── -->
        <template v-else-if="current">
          <div class="toolbar mb-10">
            <div class="detail-title">
              <button
                class="btn btn-sm role-link"
                type="button"
                @click="closeDetail"
              >
                <i class="icon icon-chevron-left" /> Fine-tuning
              </button>
              <h2>{{ current.name }}</h2>
              <BadgeState
                :color="statusColor(jobStatus?.status || current.status)"
                :label="jobStatus?.status || current.status"
              />
              <span class="text-muted small">{{ progressText(metrics) }}</span>
            </div>
            <div class="toolbar-actions">
              <button
                v-if="!isTerminalJobStatus(jobStatus?.status || current.status)"
                class="btn role-secondary"
                type="button"
                @click="cancelJob(current)"
              >
                Cancel
              </button>
              <button
                v-else
                class="btn role-secondary"
                type="button"
                @click="removeJob(current)"
              >
                Delete
              </button>
            </div>
          </div>

          <Banner
            v-if="errorDetail"
            color="error"
          >
            {{ errorDetail }}
          </Banner>
          <Banner
            v-else-if="pendingOnGpu"
            color="info"
          >
            Waiting for a GPU. The job stays pending until a node with free <span class="mono">{{ GPU_RESOURCE }}</span> can run it.
          </Banner>
          <div
            v-if="jobStatus?.steps?.length"
            class="steps text-muted small mb-20"
          >
            <span
              v-for="s in jobStatus.steps"
              :key="s.name"
            >
              {{ s.name }}: <b>{{ s.status }}</b><template v-if="s.status_details?.message && s.status !== 'error'"> — {{ s.status_details.message }}</template>
            </span>
          </div>

          <div class="tiles mb-20">
            <div
              v-for="m in JOB_METRICS"
              :key="m.key"
              class="tile"
            >
              <div class="text-muted small">
                {{ m.label }}
              </div>
              <div class="tile-value">
                {{ formatMetric(metrics[m.key], m.digits) }}
              </div>
            </div>
          </div>

          <div
            v-if="detail?.spec"
            class="panel mb-20"
          >
            <h3>Job</h3>
            <dl class="facts">
              <dt>Backend</dt>
              <dd>{{ backendLabel(current.backend) }}</dd>
              <dt>Base model</dt>
              <dd class="mono">
                {{ typeof detail.spec.model === 'string' ? detail.spec.model : detail.spec.model?.name }}
              </dd>
              <dt>Output</dt>
              <dd class="mono">
                {{ detail.spec.output?.name }}<template v-if="detail.spec.output?.type">
                  ({{ detail.spec.output.type }})
                </template>
              </dd>
            </dl>
            <p
              v-if="jobStatus?.status === 'completed'"
              class="small mt-10"
            >
              The trained {{ detail.spec.output?.type || 'model' }} is registered in workspace {{ workspace }}. Deploy it to chat with it in the Playground.
            </p>
            <details class="mt-10">
              <summary class="text-muted small">
                Full spec
              </summary>
              <YamlEditor
                :key="current.name"
                :value="detail.spec"
                :as-object="true"
                editor-mode="VIEW_CODE"
                class="config-editor mt-10"
              />
            </details>
          </div>

          <div class="panel">
            <div class="toolbar mb-10">
              <h3>Logs</h3>
              <button
                class="btn btn-sm role-secondary"
                type="button"
                :disabled="logsBusy"
                @click="loadLogs()"
              >
                <i :class="['icon', logsBusy ? 'icon-spinner icon-spin' : 'icon-refresh']" /> Refresh
              </button>
            </div>
            <Banner
              v-if="logsError"
              color="error"
            >
              {{ logsError }}
            </Banner>
            <pre
              v-else-if="logs.length"
              class="logs"
            ><template
              v-for="(l, i) in logs"
              :key="i"
            >{{ l.timestamp }} {{ l.job_step ? `[${ l.job_step }] ` : '' }}{{ l.message }}
</template></pre>
            <div
              v-else
              class="panel-empty"
            >
              {{ logsBusy ? 'Loading logs…' : 'No logs yet.' }}
            </div>
            <button
              v-if="logsNext"
              class="btn btn-sm role-secondary mt-10"
              type="button"
              :disabled="logsBusy"
              @click="loadLogs(true)"
            >
              Load more
            </button>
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

.subpanel {
  border-top: 1px solid var(--border);
  padding-top: 12px;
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

.form-actions {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: 8px;
}

.tiles {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 12px;
}

.tile {
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 12px;
}

.tile-value {
  font-size: 20px;
  font-weight: 600;
  margin-top: 4px;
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

.steps {
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
}

.logs {
  max-height: 400px;
  overflow: auto;
  font-size: 12px;
  white-space: pre-wrap;
  margin: 0;
}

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
