<script lang="ts" setup>
import { ref, computed, watch, onUnmounted, getCurrentInstance } from 'vue';
import YamlEditor from '@shell/components/YamlEditor';
import { Banner }       from '@components/Banner';
import { BadgeState }   from '@components/BadgeState';
import { LabeledInput } from '@components/Form/LabeledInput';
import HelixContextBar from '../../components/helix/HelixContextBar.vue';
import { helixInstanceKey, isTerminalJobStatus } from '../../services/helix/helix-client';
import { listAll, listProviders, toEntityName } from '../../services/helix/models';
import { SYSTEM_WORKSPACE } from '../../services/helix/guardrails';
import type { EvalJobStatus, JobLogPage } from '../../services/helix/evaluations';
import { modelChoices, type ModelChoice, type JobResult } from '../../services/helix/data-designer';
import {
  parseFilesetRef, listResultFiles, downloadFilesetFile, ensureFileset, uploadFilesetFile, csvHeader, type FilesetLocation,
} from '../../services/helix/files';
import {
  anonymizerJobs, deleteAnonymizerJob, listEntityLabels, isDetectorModel, anonymizerErrors, buildAnonymizerSpec,
  previewAnonymizer, outputText, recordEntities, spanSegments, STRATEGIES, RISK_TOLERANCES, ANON_PREVIEW_MAX_RECORDS,
  type AnonymizerJob, type AnonForm, type Strategy,
} from '../../services/helix/anonymizer';
import { useHelixInstance } from '../../composables/useHelixInstance';
import { useHelixWorkspace } from '../../composables/useHelixWorkspace';
import { useJobPolling } from '../../composables/useJobPolling';

const INPUT_FILESET = 'anonymizer-inputs';

const vm = getCurrentInstance()!.proxy as any;

const { selected } = useHelixInstance(vm.$store);
const { workspace } = useHelixWorkspace(selected);

type View = 'list' | 'create' | 'detail';
const view        = ref<View>('list');
const actionError = ref<string | null>(null);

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

function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

// ── Job list ────────────────────────────────────────────────────────────────
const jobPoll = useJobPolling<AnonymizerJob[]>(
  () => listAll(p => anonymizerJobs(selected.value!, workspace.value).list<AnonymizerJob>({ ...p, sort: '-created_at' })),
  list => list.some(j => !isTerminalJobStatus(j.status)),
);
const jobs = computed(() => jobPoll.data.value || []);

function restartJobPoll() {
  jobPoll.stop();
  jobPoll.start();
}

async function cancelJob(j: AnonymizerJob) {
  actionError.value = null;
  try {
    await anonymizerJobs(selected.value!, workspace.value).cancel(j.name);
    restartJobPoll();
  } catch (e: any) {
    actionError.value = e?.message || `Failed to cancel ${ j.name }`;
  }
}

async function removeJob(j: AnonymizerJob) {
  if (!confirm(`Delete anonymizer job ${ j.name }?`)) return;
  actionError.value = null;
  try {
    await deleteAnonymizerJob(selected.value!, workspace.value, j.name);
    if (view.value === 'detail' && current.value?.name === j.name) closeDetail();
    restartJobPoll();
  } catch (e: any) {
    actionError.value = e?.message || `Failed to delete ${ j.name }`;
  }
}

// ── Create ──────────────────────────────────────────────────────────────────
function emptyForm(): AnonForm {
  return {
    source: '', textColumn: 'text', strategy: 'redact', template: STRATEGIES[0].template, riskTolerance: 'low', entityLabels: [],
    detector: null, llm: null, temperature: 0.3, maxTokens: 2048,
  };
}

const models        = ref<ModelChoice[]>([]);
const modelsError   = ref<string | null>(null);
const allLabels     = ref<string[]>([]);
const jobName       = ref('');
const form          = ref<AnonForm>(emptyForm());
const sourceMode    = ref<'upload' | 'ref'>('upload');
const uploading     = ref(false);
const uploadedName  = ref('');
const columns       = ref<string[]>([]);
const customLabels  = ref(false);
const previewCount  = ref(3);
const submitting    = ref(false);

const errors       = computed(() => anonymizerErrors(form.value));
const strategyInfo = computed(() => STRATEGIES.find(s => s.value === form.value.strategy)!);
const hasTemplate  = computed(() => ['redact', 'annotate', 'hash'].includes(form.value.strategy));
const usesLlmText  = computed(() => form.value.strategy === 'substitute' || form.value.strategy === 'rewrite');
const noDetector   = computed(() => !!models.value.length && !models.value.some(isDetectorModel));

async function loadModels() {
  const inst = selected.value!;
  modelsError.value = null;
  try {
    const workspaces = [...new Set([workspace.value, SYSTEM_WORKSPACE])];
    const lists = await Promise.all(workspaces.map(ws => listAll(p => listProviders(inst, ws, p)).catch(() => [])));
    models.value = modelChoices(lists.flat());
  } catch (e: any) {
    modelsError.value = e?.message || 'Failed to list models';
  }
}

async function openCreate() {
  actionError.value = null;
  view.value = 'create';
  jobName.value = '';
  form.value = emptyForm();
  sourceMode.value = 'upload';
  uploadedName.value = '';
  columns.value = [];
  customLabels.value = false;
  resetPreview();
  await loadModels();
  const chat = models.value.filter(m => !isDetectorModel(m));
  form.value.detector = models.value.find(isDetectorModel) || chat[0] || null;
  form.value.llm = chat[0] || models.value[0] || null;
  if (!allLabels.value.length) allLabels.value = await listEntityLabels(selected.value!, workspace.value).catch(() => []);
}

function setStrategy(s: Strategy) {
  form.value.strategy = s;
  form.value.template = STRATEGIES.find(x => x.value === s)?.template;
  form.value.instructions = '';
}

function toggleCustomLabels(on: boolean) {
  customLabels.value = on;
  form.value.entityLabels = on ? [...allLabels.value] : [];
}

function toggleLabel(label: string) {
  const labels = form.value.entityLabels;
  const i = labels.indexOf(label);
  if (i >= 0) labels.splice(i, 1);
  else labels.push(label);
}

async function onFile(ev: Event) {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  uploading.value = true;
  actionError.value = null;
  try {
    const inst = selected.value!;
    await ensureFileset(inst, workspace.value, INPUT_FILESET, 'Anonymizer input files uploaded from SUSE AI Factory');
    form.value.source = await uploadFilesetFile(inst, { workspace: workspace.value, fileset: INPUT_FILESET }, file.name, file);
    uploadedName.value = file.name;
    columns.value = /\.csv$/i.test(file.name) ? csvHeader(await file.slice(0, 65536).text()) : [];
    if (columns.value.length && !columns.value.includes(form.value.textColumn)) form.value.textColumn = columns.value[0];
  } catch (e: any) {
    actionError.value = e?.message || `Failed to upload ${ file.name }`;
  } finally {
    uploading.value = false;
    input.value = '';
  }
}

async function submit() {
  submitting.value = true;
  actionError.value = null;
  try {
    const job = await anonymizerJobs(selected.value!, workspace.value).create<AnonymizerJob>({
      ...(jobName.value ? { name: toEntityName(jobName.value) } : {}),
      spec: buildAnonymizerSpec(form.value),
    });
    stopPreview();
    restartJobPoll();
    openDetail(job);
  } catch (e: any) {
    actionError.value = e?.message || 'Failed to create the job';
  } finally {
    submitting.value = false;
  }
}

// ── Preview ─────────────────────────────────────────────────────────────────
const previewRows    = ref<Record<string, unknown>[]>([]);
const previewFailed  = ref(0);
const previewLogs    = ref<string[]>([]);
const previewError   = ref<string | null>(null);
const previewing     = ref(false);
const previewStarted = ref<number | null>(null);
const now            = ref(Date.now());
let previewAbort: AbortController | null = null;
let ticker: ReturnType<typeof setInterval> | null = null;

const previewWaited = computed(() => (previewStarted.value ? Math.floor((now.value - previewStarted.value) / 1000) : 0));
const recentLogs    = computed(() => previewLogs.value.slice(-8));

function resetPreview() {
  stopPreview();
  previewRows.value = [];
  previewFailed.value = 0;
  previewLogs.value = [];
  previewError.value = null;
}

function stopPreview() {
  previewAbort?.abort();
  previewAbort = null;
}

async function runPreview() {
  resetPreview();
  previewing.value = true;
  previewAbort = new AbortController();
  previewStarted.value = Date.now();
  now.value = previewStarted.value;
  ticker = setInterval(() => {
    now.value = Date.now();
  }, 1000);
  try {
    const out = await previewAnonymizer(selected.value!, workspace.value, buildAnonymizerSpec(form.value), Number(previewCount.value), (_level, message) => {
      previewLogs.value.push(message);
    }, previewAbort.signal);
    previewRows.value = out.records;
    previewFailed.value = out.failed.length;
  } catch (e: any) {
    if (e?.name !== 'AbortError') previewError.value = e?.message || 'Preview failed';
  } finally {
    if (ticker) clearInterval(ticker);
    ticker = null;
    previewStarted.value = null;
    previewing.value = false;
  }
}

// ── Detail ──────────────────────────────────────────────────────────────────
const current      = ref<AnonymizerJob | null>(null);
const files        = ref<{ path: string; size?: number; loc: FilesetLocation }[]>([]);
const resultsError = ref<string | null>(null);
const logs         = ref<JobLogPage['data']>([]);
const logsNext     = ref<string | null>(null);
const logsError    = ref<string | null>(null);
const logsBusy     = ref(false);

const statusPoll = useJobPolling<EvalJobStatus>(
  () => anonymizerJobs(selected.value!, workspace.value).status<EvalJobStatus>(current.value!.name),
  s => !isTerminalJobStatus(s.status),
);
const jobStatus = computed(() => statusPoll.data.value);

const errorDetail = computed(() => {
  const s = jobStatus.value;
  if (!s || s.status !== 'error') return null;
  const step = s.steps?.find(st => st.status === 'error');
  return step?.status_details?.message || (s.error_details ? JSON.stringify(s.error_details) : null);
});

const request = computed(() => current.value?.spec?.request);
const requestStrategy = computed(() => {
  const c = request.value?.config as Record<string, any> | undefined;
  if (!c) return '';
  const kind = c.rewrite ? 'rewrite' : c.replace?.kind;
  return STRATEGIES.find(s => s.value === kind)?.label || kind || '';
});

async function loadLogs(more = false) {
  logsBusy.value = true;
  logsError.value = null;
  try {
    const page = await anonymizerJobs(selected.value!, workspace.value).logs<JobLogPage>(current.value!.name, more ? logsNext.value || undefined : undefined);
    logs.value = more ? [...logs.value, ...page.data] : page.data;
    logsNext.value = page.next_page;
  } catch (e: any) {
    logsError.value = e?.message || 'Failed to load logs';
  } finally {
    logsBusy.value = false;
  }
}

async function loadResults() {
  const inst = selected.value!;
  resultsError.value = null;
  try {
    const results = await anonymizerJobs(inst, workspace.value).results<{ data: JobResult[] }>(current.value!.name);
    const art = results.data.find(r => r.name === 'artifacts');
    const loc = art ? parseFilesetRef(art.artifact_url) : null;
    files.value = loc ? (await listResultFiles(inst, loc)).map(f => ({ ...f, loc })) : [];
  } catch (e: any) {
    files.value = [];
    resultsError.value = e?.message || 'Failed to list the output files';
  }
}

async function download(f: { path: string; loc: FilesetLocation }) {
  actionError.value = null;
  try {
    const blob = await downloadFilesetFile(selected.value!, f.loc, f.path);
    saveBlob(blob, `${ current.value?.name }-${ f.path.split('/').pop() }`);
  } catch (e: any) {
    actionError.value = e?.message || `Failed to download ${ f.path }`;
  }
}

function shortPath(f: { path: string; loc: FilesetLocation }): string {
  return f.path.startsWith(`${ f.loc.path }/`) ? f.path.slice(f.loc.path.length + 1) : f.path;
}

function openDetail(j: AnonymizerJob) {
  current.value = j;
  view.value = 'detail';
  files.value = [];
  resultsError.value = null;
  logs.value = [];
  logsNext.value = null;
  statusPoll.data.value = null;
  statusPoll.stop();
  statusPoll.start();
  void loadLogs();
  // The list entry has no spec; fetch the job for its request
  anonymizerJobs(selected.value!, workspace.value).get<AnonymizerJob>(j.name).then((full) => {
    if (current.value?.name === j.name) current.value = full;
  }).catch(() => {});
}

function closeDetail() {
  statusPoll.stop();
  current.value = null;
  view.value = 'list';
}

// Once the job settles, pull the files and the final logs
watch(() => jobStatus.value?.status, (status, prev) => {
  if (!current.value || !isTerminalJobStatus(status)) return;
  if (status === 'completed') void loadResults();
  if (prev) void loadLogs();
});

watch(() => `${ selected.value ? helixInstanceKey(selected.value) : '' }|${ workspace.value }`, () => {
  resetPreview();
  statusPoll.stop();
  current.value = null;
  allLabels.value = [];
  view.value = 'list';
  jobPoll.stop();
  jobPoll.data.value = null;
  if (selected.value) jobPoll.start();
}, { immediate: true });

onUnmounted(() => {
  stopPreview();
  if (ticker) clearInterval(ticker);
});
</script>

<template>
  <main class="main-layout">
    <div class="outlet">
      <header class="page-header">
        <h1>Anonymizer</h1>
      </header>

      <HelixContextBar>
        <Banner
          v-if="actionError"
          color="error"
        >
          {{ actionError }}
        </Banner>

        <!-- ── List ─────────────────────────────────────────────────────── -->
        <template v-if="view === 'list'">
          <div class="toolbar mb-10">
            <p class="text-muted">
              Find personal data in a text column and redact, hash, replace or rewrite it with NeMo Anonymizer.
            </p>
            <div class="toolbar-actions">
              <button
                class="btn role-primary"
                type="button"
                @click="openCreate"
              >
                Anonymize data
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
            {{ jobPoll.data.value ? `No anonymizer jobs in workspace ${ workspace }.` : 'Loading jobs…' }}
          </div>
          <table
            v-else
            class="table"
            aria-label="Anonymizer jobs"
          >
            <thead>
              <tr>
                <th>Name</th>
                <th>Status</th>
                <th>Created</th>
                <th />
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="j in jobs"
                :key="j.name"
              >
                <td class="col-name">
                  <a
                    href="#"
                    @click.prevent="openDetail(j)"
                  >{{ j.name }}</a>
                </td>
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
                @click="stopPreview(); view = 'list'"
              >
                <i class="icon icon-chevron-left" /> Anonymizer
              </button>
              <h2>Anonymize data</h2>
            </div>
          </div>

          <div class="panel mb-20">
            <h3>Input</h3>
            <div class="segmented mb-10">
              <button
                type="button"
                :class="['btn btn-sm', sourceMode === 'upload' ? 'role-primary' : 'role-secondary']"
                @click="sourceMode = 'upload'"
              >
                Upload a file
              </button>
              <button
                type="button"
                :class="['btn btn-sm', sourceMode === 'ref' ? 'role-primary' : 'role-secondary']"
                @click="sourceMode = 'ref'"
              >
                Fileset or URL
              </button>
            </div>
            <div
              v-if="sourceMode === 'upload'"
              class="mb-10"
            >
              <input
                type="file"
                accept=".csv,.parquet"
                :disabled="uploading"
                aria-label="CSV or Parquet file"
                @change="onFile"
              >
              <div class="text-muted small mt-5">
                <template v-if="uploading">
                  <i class="icon icon-spinner icon-spin" /> Uploading…
                </template>
                <template v-else-if="uploadedName">
                  Uploaded {{ uploadedName }} to <span class="mono">{{ form.source }}</span>
                </template>
                <template v-else>
                  CSV or Parquet. The file goes to the <span class="mono">{{ INPUT_FILESET }}</span> fileset in workspace {{ workspace }}.
                </template>
              </div>
            </div>
            <LabeledInput
              v-else
              v-model:value="form.source"
              label="Source"
              placeholder="workspace/fileset#data.csv or https://…/data.csv"
              class="mb-10"
            />
            <div class="form-grid">
              <div v-if="columns.length">
                <label class="text-muted">Text column</label>
                <select v-model="form.textColumn">
                  <option
                    v-for="c in columns"
                    :key="c"
                    :value="c"
                  >
                    {{ c }}
                  </option>
                </select>
              </div>
              <LabeledInput
                v-else
                v-model:value="form.textColumn"
                label="Text column"
              />
              <LabeledInput
                v-model:value="form.dataSummary"
                label="What the data is (optional)"
                placeholder="Customer support emails"
              />
            </div>
          </div>

          <div class="panel mb-20">
            <h3>How to anonymize</h3>
            <div class="templates mb-10">
              <button
                v-for="s in STRATEGIES"
                :key="s.value"
                type="button"
                :class="['template', { active: form.strategy === s.value }]"
                @click="setStrategy(s.value)"
              >
                <b>{{ s.label }}</b>
                <span class="text-muted small">{{ s.description }}</span>
              </button>
            </div>
            <div
              v-if="hasTemplate"
              class="form-grid"
            >
              <LabeledInput
                v-model:value="form.template"
                label="Replacement template"
                :placeholder="strategyInfo.template"
              />
              <LabeledInput
                v-if="form.strategy === 'hash'"
                v-model:value.number="form.digestLength"
                type="number"
                label="Digest length"
                placeholder="12"
              />
            </div>
            <div
              v-else
              class="form-grid"
            >
              <LabeledInput
                v-model:value="form.instructions"
                :label="form.strategy === 'rewrite' ? 'Rewrite instructions (optional)' : 'Replacement instructions (optional)'"
              />
              <div v-if="form.strategy === 'rewrite'">
                <label class="text-muted">Risk tolerance</label>
                <select v-model="form.riskTolerance">
                  <option
                    v-for="r in RISK_TOLERANCES"
                    :key="r"
                    :value="r"
                  >
                    {{ r }}
                  </option>
                </select>
              </div>
            </div>
          </div>

          <div class="panel mb-20">
            <h3>What to find</h3>
            <label class="checkbox-row">
              <input
                type="radio"
                :checked="!customLabels"
                @change="toggleCustomLabels(false)"
              >
              All {{ allLabels.length || '' }} standard entity types (names, emails, phone numbers, addresses, IDs, …), plus any the LLM finds
            </label>
            <label class="checkbox-row">
              <input
                type="radio"
                :checked="customLabels"
                @change="toggleCustomLabels(true)"
              >
              Only the types I choose
            </label>
            <div
              v-if="customLabels"
              class="labels mt-10"
            >
              <label
                v-for="l in allLabels"
                :key="l"
                class="label-chip"
              >
                <input
                  type="checkbox"
                  :checked="form.entityLabels.includes(l)"
                  @change="toggleLabel(l)"
                >
                {{ l }}
              </label>
            </div>
          </div>

          <div class="panel mb-20">
            <h3>Models</h3>
            <Banner
              v-if="modelsError"
              color="error"
            >
              {{ modelsError }}
            </Banner>
            <Banner
              v-else-if="!models.length"
              color="warning"
            >
              No served models found. Add a provider on the Models page first.
            </Banner>
            <Banner
              v-else-if="noDetector"
              color="info"
            >
              No NER model (such as GLiNER) is registered, so the chat model also acts as the detector.
              Detection still works through the LLM, but it's slower and less precise.
            </Banner>
            <div class="form-grid">
              <div>
                <label class="text-muted">Entity detector</label>
                <select v-model="form.detector">
                  <option
                    v-for="m in models"
                    :key="`${ m.provider }|${ m.model }`"
                    :value="m"
                  >
                    {{ m.label }}{{ isDetectorModel(m) ? ' — NER' : '' }}
                  </option>
                </select>
              </div>
              <div>
                <label class="text-muted">LLM for validation{{ usesLlmText ? ` and ${ form.strategy === 'rewrite' ? 'rewriting' : 'replacement values' }` : '' }}</label>
                <select v-model="form.llm">
                  <option
                    v-for="m in models"
                    :key="`${ m.provider }|${ m.model }`"
                    :value="m"
                  >
                    {{ m.label }}
                  </option>
                </select>
              </div>
            </div>
            <details class="mt-10">
              <summary class="text-muted small">
                Advanced
              </summary>
              <div class="form-grid three mt-10">
                <LabeledInput
                  v-model:value.number="form.threshold"
                  type="number"
                  label="Detection threshold"
                  placeholder="0.3"
                  step="0.05"
                />
                <LabeledInput
                  v-model:value.number="form.temperature"
                  type="number"
                  label="LLM temperature"
                  step="0.1"
                />
                <LabeledInput
                  v-model:value.number="form.maxTokens"
                  type="number"
                  label="LLM max tokens"
                />
              </div>
            </details>
          </div>

          <div class="panel mb-20">
            <LabeledInput
              v-model:value="jobName"
              label="Job name"
              placeholder="Generated when empty"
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
            <LabeledInput
              v-model:value.number="previewCount"
              type="number"
              label="Preview rows"
              :min="1"
              :max="ANON_PREVIEW_MAX_RECORDS"
              class="preview-count"
            />
            <button
              v-if="previewing"
              class="btn role-secondary"
              type="button"
              @click="stopPreview"
            >
              Stop preview
            </button>
            <button
              v-else
              class="btn role-secondary"
              type="button"
              :disabled="!!errors.length"
              @click="runPreview"
            >
              Preview
            </button>
            <button
              class="btn role-primary"
              type="button"
              :disabled="!!errors.length || submitting"
              @click="submit"
            >
              {{ submitting ? 'Creating…' : 'Anonymize the whole file' }}
            </button>
          </div>

          <div
            v-if="previewing || previewRows.length || previewError || previewLogs.length"
            class="panel"
          >
            <h3>
              Preview
              <span
                v-if="previewing"
                class="text-muted small"
              ><i class="icon icon-spinner icon-spin" /> {{ previewWaited }} s — LLM detection takes a minute or two on CPU</span>
            </h3>
            <Banner
              v-if="previewError"
              color="error"
            >
              {{ previewError }}
            </Banner>
            <Banner
              v-if="previewFailed"
              color="warning"
            >
              {{ previewFailed }} row(s) failed. The job logs have the reasons.
            </Banner>
            <pre
              v-if="previewing && recentLogs.length"
              class="logs mb-10"
            ><template
              v-for="(l, i) in recentLogs"
              :key="i"
            >{{ l }}
</template></pre>
            <div
              v-for="(r, i) in previewRows"
              :key="i"
              class="record"
            >
              <div>
                <div class="text-muted small">
                  Original
                </div>
                <p class="record-text">
                  <template
                    v-for="(seg, k) in spanSegments(String(r.text_with_spans ?? r[form.textColumn] ?? ''))"
                    :key="k"
                  >
                    <mark
                      v-if="seg.label"
                      :title="seg.label"
                    >{{ seg.text }}<sup>{{ seg.label }}</sup></mark>
                    <template v-else>{{ seg.text }}</template>
                  </template>
                </p>
              </div>
              <div>
                <div class="text-muted small">
                  Anonymized
                </div>
                <p class="record-text">{{ outputText(r, form.textColumn) }}</p>
              </div>
              <div class="text-muted small record-entities">
                {{ recordEntities(r).length }} found<template v-if="recordEntities(r).length">:
                  {{ recordEntities(r).map(e => `${ e.value } (${ e.label })`).join(', ') }}</template>
              </div>
            </div>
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
                <i class="icon icon-chevron-left" /> Anonymizer
              </button>
              <h2>{{ current.name }}</h2>
              <BadgeState
                :color="statusColor(jobStatus?.status || current.status)"
                :label="jobStatus?.status || current.status"
              />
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

          <div
            v-if="request"
            class="panel mb-20"
          >
            <h3>Request</h3>
            <dl class="facts">
              <dt>Input</dt>
              <dd class="mono">
                {{ request.data.source }}
              </dd>
              <dt>Text column</dt>
              <dd class="mono">
                {{ request.data.text_column }}
              </dd>
              <dt>Strategy</dt>
              <dd>{{ requestStrategy }}</dd>
            </dl>
            <details class="mt-10">
              <summary class="text-muted small">
                Full request
              </summary>
              <YamlEditor
                :key="current.name"
                :value="request"
                :as-object="true"
                editor-mode="VIEW_CODE"
                class="config-editor mt-10"
              />
            </details>
          </div>

          <div class="panel mb-20">
            <h3>Output files</h3>
            <Banner
              v-if="resultsError"
              color="error"
            >
              {{ resultsError }}
            </Banner>
            <div
              v-else-if="!files.length"
              class="panel-empty"
            >
              {{ jobStatus?.status === 'completed' ? 'No output files.' : 'Files appear when the job completes.' }}
            </div>
            <table
              v-else
              class="table"
              aria-label="Output files"
            >
              <tbody>
                <tr
                  v-for="f in files"
                  :key="f.path"
                >
                  <td class="mono">
                    {{ shortPath(f) }}
                  </td>
                  <td>{{ f.size !== undefined ? `${ (f.size / 1024).toFixed(1) } KiB` : '' }}</td>
                  <td class="col-actions">
                    <button
                      class="btn btn-sm role-secondary"
                      type="button"
                      @click="download(f)"
                    >
                      Download
                    </button>
                  </td>
                </tr>
              </tbody>
            </table>
            <div
              v-if="files.length"
              class="text-muted small mt-10"
            >
              dataset.parquet holds the anonymized rows; trace.parquet records every detection step.
            </div>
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
  margin-bottom: 6px;
}

.labels {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
}

.label-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 13px;
  font-family: monospace;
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

.preview-count { max-width: 130px; }

.record {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px 16px;
  padding: 12px 0;
  border-top: 1px solid var(--border);

  &:first-of-type { border-top: 0; }
}

.record-text {
  margin: 4px 0 0;
  white-space: pre-wrap;
  word-break: break-word;
}

.record-entities { grid-column: 1 / -1; }

mark {
  background: var(--warning-banner-bg, #fff3cd);
  border-radius: 3px;
  padding: 0 2px;

  sup { font-size: 10px; margin-left: 2px; opacity: 0.7; }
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
