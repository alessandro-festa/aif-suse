<script lang="ts" setup>
import { ref, computed, watch, getCurrentInstance } from 'vue';
import YamlEditor from '@shell/components/YamlEditor';
import { Banner }       from '@components/Banner';
import { BadgeState }   from '@components/BadgeState';
import { LabeledInput } from '@components/Form/LabeledInput';
import HelixContextBar from '../../components/helix/HelixContextBar.vue';
import { helixInstanceKey, isTerminalJobStatus } from '../../services/helix/helix-client';
import { listAll, toEntityName } from '../../services/helix/models';
import type { EvalJobStatus, JobLogPage } from '../../services/helix/evaluations';
import { ensureFileset, uploadFilesetFile, csvHeader } from '../../services/helix/files';
import { fetchClusterFacts, GPU_RESOURCE, type ClusterFacts } from '../../services/helix/capabilities';
import {
  safeSynthJobs, deleteSafeSynthJob, fetchSafeSynthSummary, downloadSafeSynthResult, safeSynthErrors, buildSafeSynthSpec, formatScore,
  SUMMARY_SCORES, RESULT_DOWNLOADS, DEFAULT_PRETRAINED_MODEL,
  type SafeSynthJob, type SafeSynthForm, type SafeSynthSummary,
} from '../../services/helix/safe-synthesizer';
import { useHelixInstance } from '../../composables/useHelixInstance';
import { useHelixWorkspace } from '../../composables/useHelixWorkspace';
import { useJobPolling } from '../../composables/useJobPolling';

const INPUT_FILESET = 'safe-synthesizer-inputs';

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

function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

// ── Job list ────────────────────────────────────────────────────────────────
const jobPoll = useJobPolling<SafeSynthJob[]>(
  () => listAll(p => safeSynthJobs(selected.value!, workspace.value).list<SafeSynthJob>({ ...p, sort: '-created_at' })),
  list => list.some(j => !isTerminalJobStatus(j.status)),
);
const jobs = computed(() => jobPoll.data.value || []);

function restartJobPoll() {
  jobPoll.stop();
  jobPoll.start();
}

async function cancelJob(j: SafeSynthJob) {
  actionError.value = null;
  try {
    await safeSynthJobs(selected.value!, workspace.value).cancel(j.name);
    restartJobPoll();
  } catch (e: any) {
    actionError.value = e?.message || `Failed to cancel ${ j.name }`;
  }
}

async function removeJob(j: SafeSynthJob) {
  if (!confirm(`Delete Safe Synthesizer job ${ j.name }?`)) return;
  actionError.value = null;
  try {
    await deleteSafeSynthJob(selected.value!, workspace.value, j.name);
    if (view.value === 'detail' && current.value?.name === j.name) closeDetail();
    restartJobPoll();
  } catch (e: any) {
    actionError.value = e?.message || `Failed to delete ${ j.name }`;
  }
}

// ── Create ──────────────────────────────────────────────────────────────────
function emptyForm(): SafeSynthForm {
  return {
    source: '', synthesize: true, replacePii: true, numRecords: 1000, pretrainedModel: DEFAULT_PRETRAINED_MODEL,
    dpEnabled: false, epsilon: 8, evaluate: true,
  };
}

const jobName      = ref('');
const form         = ref<SafeSynthForm>(emptyForm());
const sourceMode   = ref<'upload' | 'ref'>('upload');
const uploading    = ref(false);
const uploadedName = ref('');
const columns      = ref<string[]>([]);
const submitting   = ref(false);

const errors = computed(() => safeSynthErrors(form.value));

function openCreate() {
  actionError.value = null;
  view.value = 'create';
  jobName.value = '';
  form.value = emptyForm();
  sourceMode.value = 'upload';
  uploadedName.value = '';
  columns.value = [];
}

async function onFile(ev: Event) {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  uploading.value = true;
  actionError.value = null;
  try {
    const inst = selected.value!;
    await ensureFileset(inst, workspace.value, INPUT_FILESET, 'Safe Synthesizer input files uploaded from SUSE AI Factory');
    form.value.source = await uploadFilesetFile(inst, { workspace: workspace.value, fileset: INPUT_FILESET }, file.name, file);
    uploadedName.value = file.name;
    columns.value = /\.csv$/i.test(file.name) ? csvHeader(await file.slice(0, 65536).text()) : [];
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
    const job = await safeSynthJobs(selected.value!, workspace.value).create<SafeSynthJob>({
      ...(jobName.value ? { name: toEntityName(jobName.value) } : {}),
      spec: buildSafeSynthSpec(form.value),
    });
    restartJobPoll();
    openDetail(job);
  } catch (e: any) {
    actionError.value = e?.message || 'Failed to create the job';
  } finally {
    submitting.value = false;
  }
}

// ── Detail ──────────────────────────────────────────────────────────────────
const current      = ref<SafeSynthJob | null>(null);
const summary      = ref<SafeSynthSummary | null>(null);
const resultNames  = ref<string[]>([]);
const resultsError = ref<string | null>(null);
const logs         = ref<JobLogPage['data']>([]);
const logsNext     = ref<string | null>(null);
const logsError    = ref<string | null>(null);
const logsBusy     = ref(false);

const statusPoll = useJobPolling<EvalJobStatus>(
  () => safeSynthJobs(selected.value!, workspace.value).status<EvalJobStatus>(current.value!.name),
  s => !isTerminalJobStatus(s.status),
);
const jobStatus = computed(() => statusPoll.data.value);

const errorDetail = computed(() => {
  const s = jobStatus.value;
  if (!s || s.status !== 'error') return null;
  const step = s.steps?.find(st => st.status === 'error');
  return step?.status_details?.message || (s.error_details ? JSON.stringify(s.error_details) : null);
});

const request   = computed(() => current.value?.spec);
const downloads = computed(() => RESULT_DOWNLOADS.filter(d => resultNames.value.includes(d.name)));
const scores    = computed(() => SUMMARY_SCORES.filter(s => typeof summary.value?.[s.key] === 'number'));

async function loadLogs(more = false) {
  logsBusy.value = true;
  logsError.value = null;
  try {
    const page = await safeSynthJobs(selected.value!, workspace.value).logs<JobLogPage>(current.value!.name, more ? logsNext.value || undefined : undefined);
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
  const name = current.value!.name;
  resultsError.value = null;
  try {
    const results = await safeSynthJobs(inst, workspace.value).results<{ data: { name: string }[] }>(name);
    resultNames.value = results.data.map(r => r.name);
    if (resultNames.value.includes('summary')) summary.value = await fetchSafeSynthSummary(inst, workspace.value, name);
  } catch (e: any) {
    resultsError.value = e?.message || 'Failed to load the results';
  }
}

async function download(d: { name: string; ext: string }) {
  actionError.value = null;
  try {
    const blob = await downloadSafeSynthResult(selected.value!, workspace.value, current.value!.name, d.name);
    saveBlob(blob, `${ current.value?.name }-${ d.name }.${ d.ext }`);
  } catch (e: any) {
    actionError.value = e?.message || `Failed to download ${ d.name }`;
  }
}

function openDetail(j: SafeSynthJob) {
  current.value = j;
  view.value = 'detail';
  summary.value = null;
  resultNames.value = [];
  resultsError.value = null;
  logs.value = [];
  logsNext.value = null;
  statusPoll.data.value = null;
  statusPoll.stop();
  statusPoll.start();
  void loadLogs();
  safeSynthJobs(selected.value!, workspace.value).get<SafeSynthJob>(j.name).then((full) => {
    if (current.value?.name === j.name) current.value = full;
  }).catch(() => {});
}

function closeDetail() {
  statusPoll.stop();
  current.value = null;
  view.value = 'list';
}

watch(() => jobStatus.value?.status, (status, prev) => {
  if (!current.value || !isTerminalJobStatus(status)) return;
  if (status === 'completed') void loadResults();
  if (prev) void loadLogs();
});

watch(() => `${ selected.value ? helixInstanceKey(selected.value) : '' }|${ workspace.value }`, () => {
  statusPoll.stop();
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
        <h1>Safe Synthesizer</h1>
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
          Safe Synthesizer trains a model on a GPU, and cluster {{ selected?.clusterId }} has no
          <span class="mono">{{ GPU_RESOURCE }}</span> allocatable. Install the NVIDIA GPU Operator to enable it.
        </Banner>

        <!-- ── List ─────────────────────────────────────────────────────── -->
        <template v-if="view === 'list'">
          <div class="toolbar mb-10">
            <p class="text-muted">
              Train a model on a private table and generate a synthetic copy that keeps its statistics, with optional differential privacy.
            </p>
            <div class="toolbar-actions">
              <button
                class="btn role-primary"
                type="button"
                :disabled="noGpu"
                @click="openCreate"
              >
                Synthesize data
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
            {{ jobPoll.data.value ? `No Safe Synthesizer jobs in workspace ${ workspace }.` : 'Loading jobs…' }}
          </div>
          <table
            v-else
            class="table"
            aria-label="Safe Synthesizer jobs"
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
                @click="view = 'list'"
              >
                <i class="icon icon-chevron-left" /> Safe Synthesizer
              </button>
              <h2>Synthesize data</h2>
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
            <div v-if="sourceMode === 'upload'">
              <input
                type="file"
                accept=".csv,.parquet,.json,.jsonl"
                :disabled="uploading"
                aria-label="Tabular data file"
                @change="onFile"
              >
              <div class="text-muted small mt-5">
                <template v-if="uploading">
                  <i class="icon icon-spinner icon-spin" /> Uploading…
                </template>
                <template v-else-if="uploadedName">
                  Uploaded {{ uploadedName }} to <span class="mono">{{ form.source }}</span><template v-if="columns.length">
                    ({{ columns.length }} columns)</template>
                </template>
                <template v-else>
                  A table as CSV, Parquet or JSONL. The file goes to the <span class="mono">{{ INPUT_FILESET }}</span> fileset in workspace {{ workspace }}.
                </template>
              </div>
            </div>
            <LabeledInput
              v-else
              v-model:value="form.source"
              label="Source"
              placeholder="workspace/fileset#data.csv or https://…/data.csv"
            />
          </div>

          <div class="panel mb-20">
            <h3>What to do</h3>
            <label class="checkbox-row">
              <input
                v-model="form.replacePii"
                type="checkbox"
              >
              Replace personal data (names, emails, IDs, …) before training
            </label>
            <label class="checkbox-row">
              <input
                v-model="form.synthesize"
                type="checkbox"
              >
              Generate synthetic records. Turn this off to only replace personal data.
            </label>
          </div>

          <div
            v-if="form.synthesize"
            class="panel mb-20"
          >
            <h3>Generation</h3>
            <div class="form-grid">
              <LabeledInput
                v-model:value.number="form.numRecords"
                type="number"
                label="Records to generate"
                :min="1"
              />
              <LabeledInput
                v-model:value="form.pretrainedModel"
                label="Base model to fine-tune"
                :placeholder="DEFAULT_PRETRAINED_MODEL"
              />
            </div>
            <label class="checkbox-row mt-10">
              <input
                v-model="form.dpEnabled"
                type="checkbox"
              >
              Train with differential privacy (DP-SGD)
            </label>
            <div
              v-if="form.dpEnabled"
              class="form-grid mb-10"
            >
              <LabeledInput
                v-model:value.number="form.epsilon"
                type="number"
                label="Privacy budget (epsilon)"
                step="0.5"
                sub-label="Lower is more private and less faithful. 8 is the default."
              />
            </div>
            <label class="checkbox-row">
              <input
                v-model="form.evaluate"
                type="checkbox"
              >
              Score quality and privacy, and write an evaluation report
            </label>
            <details class="mt-10">
              <summary class="text-muted small">
                Advanced
              </summary>
              <div class="form-grid three mt-10">
                <div v-if="columns.length">
                  <label class="text-muted">Group records by</label>
                  <select v-model="form.groupBy">
                    <option :value="undefined">
                      None
                    </option>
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
                  v-model:value="form.groupBy"
                  label="Group records by (optional)"
                />
                <div v-if="columns.length">
                  <label class="text-muted">Order within a group by</label>
                  <select v-model="form.orderBy">
                    <option :value="undefined">
                      None
                    </option>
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
                  v-model:value="form.orderBy"
                  label="Order within a group by (optional)"
                />
                <LabeledInput
                  v-model:value="form.hfTokenSecret"
                  label="HuggingFace token secret (optional)"
                  placeholder="Platform secret name, for gated models"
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
            <button
              class="btn role-primary"
              type="button"
              :disabled="!!errors.length || submitting || noGpu"
              @click="submit"
            >
              {{ submitting ? 'Creating…' : 'Start job' }}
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
                <i class="icon icon-chevron-left" /> Safe Synthesizer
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

          <div class="panel mb-20">
            <h3>Results</h3>
            <Banner
              v-if="resultsError"
              color="error"
            >
              {{ resultsError }}
            </Banner>
            <div
              v-else-if="!resultNames.length"
              class="panel-empty"
            >
              {{ jobStatus?.status === 'completed' ? 'No results.' : 'Results appear when the job completes.' }}
            </div>
            <template v-else>
              <div
                v-if="scores.length"
                class="scores mb-10"
              >
                <div
                  v-for="s in scores"
                  :key="s.key"
                  class="score"
                >
                  <b>{{ formatScore(summary?.[s.key]) }}</b>
                  <span class="text-muted small">{{ s.label }}</span>
                </div>
              </div>
              <div
                v-if="summary && typeof summary.num_valid_records === 'number'"
                class="text-muted small mb-10"
              >
                {{ summary.num_valid_records }} valid records<template v-if="typeof summary.num_invalid_records === 'number'">, {{ summary.num_invalid_records }} invalid</template>.
              </div>
              <div class="toolbar-actions">
                <button
                  v-for="d in downloads"
                  :key="d.name"
                  class="btn btn-sm role-secondary"
                  type="button"
                  @click="download(d)"
                >
                  <i class="icon icon-download" /> {{ d.label }}
                </button>
              </div>
            </template>
          </div>

          <div
            v-if="request"
            class="panel mb-20"
          >
            <h3>Request</h3>
            <dl class="facts">
              <dt>Input</dt>
              <dd class="mono">
                {{ request.data_source }}
              </dd>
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

.scores {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
  gap: 12px;
}

.score {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 6px;

  b { font-size: 20px; }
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
