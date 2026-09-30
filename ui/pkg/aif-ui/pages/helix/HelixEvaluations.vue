<script lang="ts" setup>
import { ref, computed, watch, getCurrentInstance } from 'vue';
import { Banner }       from '@components/Banner';
import { BadgeState }   from '@components/BadgeState';
import { LabeledInput } from '@components/Form/LabeledInput';
import HelixContextBar from '../../components/helix/HelixContextBar.vue';
import { helixInstanceKey, isTerminalJobStatus } from '../../services/helix/helix-client';
import { listModels, listAll, type HelixModel } from '../../services/helix/models';
import {
  evaluateJobs, deleteEvaluateJob, listEvalResults, fetchRowScores, rowScoreValues, jobLogs,
  parseDataset, datasetColumns, buildEvaluateRequest, EVAL_METRICS,
  type EvalJob, type EvalJobStatus, type EvalMetric, type EvalResult, type RowScore, type JobLogPage,
} from '../../services/helix/evaluations';
import { useHelixInstance } from '../../composables/useHelixInstance';
import { useHelixWorkspace } from '../../composables/useHelixWorkspace';
import { useJobPolling } from '../../composables/useJobPolling';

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

function formatScore(v: number | string | null | undefined): string {
  if (v === null || v === undefined) return '—';
  return typeof v === 'number' ? (Number.isInteger(v) ? String(v) : v.toFixed(3)) : v;
}

// ── Job list ────────────────────────────────────────────────────────────────
const jobPoll = useJobPolling<EvalJob[]>(
  () => listAll(p => evaluateJobs(selected.value!, workspace.value).list<EvalJob>({ ...p, sort: '-created_at' })),
  list => list.some(j => !isTerminalJobStatus(j.status)),
);
const jobs = computed(() => jobPoll.data.value || []);

function restartJobPoll() {
  jobPoll.stop();
  jobPoll.start();
}

async function cancelJob(j: EvalJob) {
  actionError.value = null;
  try {
    await evaluateJobs(selected.value!, workspace.value).cancel(j.name);
    restartJobPoll();
  } catch (e: any) {
    actionError.value = e?.message || `Failed to cancel ${ j.name }`;
  }
}

async function removeJob(j: EvalJob) {
  if (!confirm(`Delete evaluation ${ j.name }?`)) return;
  actionError.value = null;
  try {
    await deleteEvaluateJob(selected.value!, workspace.value, j.name);
    if (view.value === 'detail' && current.value?.name === j.name) closeDetail();
    restartJobPoll();
  } catch (e: any) {
    actionError.value = e?.message || `Failed to delete ${ j.name }`;
  }
}

// ── Create ──────────────────────────────────────────────────────────────────
const models = ref<HelixModel[]>([]);

const SAMPLE_DATASET = [
  { input: 'What is the capital of France?', reference: 'Paris' },
  { input: 'How many legs does a spider have?', reference: '8' },
  { input: 'What is 12 times 12?', reference: '144' },
];

const datasetSource = ref<'inline' | 'fileset'>('inline');
const datasetText   = ref('');
const filesetRef    = ref('');
const form = ref({
  name:            '',
  model:           '',
  inputColumn:     'input',
  referenceColumn: 'reference',
  metrics:         ['exact-match'] as EvalMetric[],
  judgeModel:      '',
  judgeScore:      { name: 'correctness', description: '', minimum: 1, maximum: 5 },
  parallelism:     2,
  limitSamples:    null as number | null,
});
const saving = ref(false);

const parsed = computed<{ rows: Record<string, unknown>[] | null; error: string | null }>(() => {
  if (datasetSource.value !== 'inline' || !datasetText.value.trim()) return { rows: null, error: null };
  try {
    return { rows: parseDataset(datasetText.value), error: null };
  } catch (e: any) {
    return { rows: null, error: e?.message || 'Invalid dataset' };
  }
});
const columns = computed(() => (parsed.value.rows ? datasetColumns(parsed.value.rows) : []));

// A column picker only makes sense when the inline rows are known
watch(columns, (cols) => {
  if (!cols.length) return;
  if (!cols.includes(form.value.inputColumn)) form.value.inputColumn = cols[0];
  if (form.value.referenceColumn && !cols.includes(form.value.referenceColumn)) {
    form.value.referenceColumn = cols.includes('reference') ? 'reference' : '';
  }
});

function toggleMetric(m: EvalMetric) {
  const i = form.value.metrics.indexOf(m);
  if (i >= 0) form.value.metrics.splice(i, 1);
  else form.value.metrics.push(m);
}

function metricDisabled(needsReference: boolean): boolean {
  return needsReference && !form.value.referenceColumn;
}

const effectiveMetrics = computed(() => form.value.metrics.filter(m => !metricDisabled(EVAL_METRICS.find(x => x.type === m)!.needsReference)));

const canCreate = computed(() => {
  const f = form.value;
  const datasetOk = datasetSource.value === 'inline' ? !!parsed.value.rows : /^[^/\s]+\/[^/\s]+$/.test(filesetRef.value.trim());
  const judgeOk = !f.metrics.includes('llm-judge') || (!!f.judgeModel && !!f.judgeScore.name && f.judgeScore.maximum > f.judgeScore.minimum);
  return datasetOk && judgeOk && !!f.model && !!f.inputColumn && effectiveMetrics.value.length > 0 && f.parallelism > 0 && !saving.value;
});

async function openCreate() {
  view.value = 'create';
  actionError.value = null;
  datasetSource.value = 'inline';
  datasetText.value = JSON.stringify(SAMPLE_DATASET, null, 2);
  filesetRef.value = '';
  form.value.name = '';
  form.value.metrics = ['exact-match'];
  try {
    models.value = await listAll(p => listModels(selected.value!, workspace.value, p));
  } catch (e: any) {
    models.value = [];
    actionError.value = e?.message || 'Failed to list models';
  }
  const first = models.value[0]?.name || '';
  if (!models.value.some(m => m.name === form.value.model)) form.value.model = first;
  if (!models.value.some(m => m.name === form.value.judgeModel)) form.value.judgeModel = first;
}

async function createJob() {
  saving.value = true;
  actionError.value = null;
  try {
    const body = buildEvaluateRequest({
      ...form.value,
      name:    form.value.name.trim(),
      metrics: effectiveMetrics.value,
      dataset: datasetSource.value === 'inline' ? parsed.value.rows! : filesetRef.value.trim(),
    }, selected.value!, workspace.value);
    const job = await evaluateJobs(selected.value!, workspace.value).create<EvalJob>(body);
    restartJobPoll();
    openDetail(job);
  } catch (e: any) {
    actionError.value = e?.message || 'Failed to create the evaluation';
  } finally {
    saving.value = false;
  }
}

// ── Detail ──────────────────────────────────────────────────────────────────
const current   = ref<EvalJob | null>(null);
const result    = ref<EvalResult | null>(null);
const rows      = ref<RowScore[]>([]);
const rowsError = ref<string | null>(null);
const logs      = ref<JobLogPage['data']>([]);
const logsNext  = ref<string | null>(null);
const logsError = ref<string | null>(null);
const logsBusy  = ref(false);

const statusPoll = useJobPolling<EvalJobStatus>(
  () => evaluateJobs(selected.value!, workspace.value).status<EvalJobStatus>(current.value!.name),
  s => !isTerminalJobStatus(s.status),
);
const jobStatus = computed(() => statusPoll.data.value);

const rowColumns = computed(() => {
  const cols = new Set<string>();
  rows.value.forEach(r => Object.keys(rowScoreValues(r)).forEach(k => cols.add(k)));
  return [...cols];
});

function inputOf(r: RowScore): string {
  const v = r.item?.[form.value.inputColumn] ?? r.item?.input ?? Object.values(r.item || {})[0];
  return typeof v === 'string' ? v : JSON.stringify(v);
}

async function loadLogs(more = false) {
  logsBusy.value = true;
  logsError.value = null;
  try {
    const page = await jobLogs(selected.value!, workspace.value, current.value!.name, more ? logsNext.value || undefined : undefined);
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
  const job = current.value!;
  rowsError.value = null;
  try {
    const all = await listAll(p => listEvalResults(inst, workspace.value, p));
    result.value = all.find(r => (job.id && r.job_id === job.id) || r.job_id === job.name) || null;
  } catch {
    result.value = null;
  }
  try {
    rows.value = await fetchRowScores(inst, workspace.value, job.name);
  } catch (e: any) {
    rows.value = [];
    rowsError.value = e?.message || 'Failed to load row scores';
  }
}

function openDetail(j: EvalJob) {
  current.value = j;
  view.value = 'detail';
  result.value = null;
  rows.value = [];
  rowsError.value = null;
  logs.value = [];
  logsNext.value = null;
  statusPoll.data.value = null;
  statusPoll.stop();
  statusPoll.start();
  void loadLogs();
}

function closeDetail() {
  statusPoll.stop();
  current.value = null;
  view.value = 'list';
}

// Once the job settles, pull the scores and the final logs
watch(() => jobStatus.value?.status, (status, prev) => {
  if (!current.value || !isTerminalJobStatus(status)) return;
  if (status === 'completed') void loadResults();
  if (prev) void loadLogs();
});

const errorDetail = computed(() => {
  const s = jobStatus.value;
  if (!s || s.status !== 'error') return null;
  const step = s.steps?.find(st => st.status === 'error');
  return step?.status_details?.message || (s.error_details ? JSON.stringify(s.error_details) : null);
});

watch(() => `${ selected.value ? helixInstanceKey(selected.value) : '' }|${ workspace.value }`, () => {
  statusPoll.stop();
  current.value = null;
  view.value = 'list';
  jobPoll.stop();
  jobPoll.data.value = null;
  if (selected.value) jobPoll.start();
}, { immediate: true });
</script>

<template>
  <main class="main-layout">
    <div class="outlet">
      <header class="page-header">
        <h1>Evaluations</h1>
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
              Run a model over a dataset and score its answers. Jobs run in the Helix cluster and call the model through the inference gateway.
            </p>
            <div class="toolbar-actions">
              <button
                class="btn role-secondary"
                type="button"
                @click="restartJobPoll"
              >
                <i class="icon icon-refresh" /> Refresh
              </button>
              <button
                class="btn role-primary"
                type="button"
                @click="openCreate"
              >
                New evaluation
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
            {{ jobPoll.data.value ? `No evaluations in workspace ${ workspace }.` : 'Loading evaluations…' }}
          </div>
          <table
            v-else
            class="table"
            aria-label="Evaluations"
          >
            <thead>
              <tr>
                <th>Name</th>
                <th>Model</th>
                <th>Metrics</th>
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
                <td class="mono">
                  {{ j.spec?.target?.name || '—' }}
                </td>
                <td>{{ (j.spec?.metrics || []).map(m => m.metric_type).join(', ') || '—' }}</td>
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
        <div
          v-else-if="view === 'create'"
          class="panel"
        >
          <h3>New evaluation</h3>
          <div class="form-grid mb-10">
            <LabeledInput
              v-model:value="form.name"
              label="Name"
              placeholder="Generated when empty"
            />
            <div>
              <label class="text-muted">Model to evaluate</label>
              <select v-model="form.model">
                <option
                  v-if="!models.length"
                  value=""
                >
                  No models in {{ workspace }}
                </option>
                <option
                  v-for="m in models"
                  :key="m.name"
                  :value="m.name"
                >
                  {{ m.name }}
                </option>
              </select>
            </div>
          </div>

          <h3>Dataset</h3>
          <div class="radio-row mb-10">
            <label><input
              v-model="datasetSource"
              type="radio"
              value="inline"
            > Inline rows (JSON array or JSONL)</label>
            <label><input
              v-model="datasetSource"
              type="radio"
              value="fileset"
            > Fileset</label>
          </div>
          <template v-if="datasetSource === 'inline'">
            <textarea
              v-model="datasetText"
              class="dataset mono"
              rows="8"
              spellcheck="false"
            />
            <div
              v-if="parsed.error"
              class="text-error small"
            >
              {{ parsed.error }}
            </div>
            <div
              v-else-if="parsed.rows"
              class="text-muted small"
            >
              {{ parsed.rows.length }} rows · columns: {{ columns.join(', ') }}
            </div>
          </template>
          <LabeledInput
            v-else
            v-model:value="filesetRef"
            label="Fileset"
            placeholder="workspace/fileset"
          />

          <div class="form-grid mt-10 mb-20">
            <div>
              <label class="text-muted">Input column</label>
              <select
                v-if="columns.length"
                v-model="form.inputColumn"
              >
                <option
                  v-for="c in columns"
                  :key="c"
                  :value="c"
                >
                  {{ c }}
                </option>
              </select>
              <input
                v-else
                v-model="form.inputColumn"
                type="text"
              >
            </div>
            <div>
              <label class="text-muted">Reference column</label>
              <select
                v-if="columns.length"
                v-model="form.referenceColumn"
              >
                <option value="">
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
              <input
                v-else
                v-model="form.referenceColumn"
                type="text"
                placeholder="None"
              >
            </div>
          </div>

          <h3>Metrics</h3>
          <div class="checks mb-10">
            <label
              v-for="m in EVAL_METRICS"
              :key="m.type"
              :class="{ 'text-muted': metricDisabled(m.needsReference) }"
              :title="metricDisabled(m.needsReference) ? 'Needs a reference column' : ''"
            >
              <input
                type="checkbox"
                :checked="form.metrics.includes(m.type)"
                :disabled="metricDisabled(m.needsReference)"
                @change="toggleMetric(m.type)"
              >
              {{ m.label }}
            </label>
          </div>
          <div
            v-if="form.metrics.includes('llm-judge')"
            class="form-grid judge mb-20"
          >
            <div>
              <label class="text-muted">Judge model</label>
              <select v-model="form.judgeModel">
                <option
                  v-for="m in models"
                  :key="m.name"
                  :value="m.name"
                >
                  {{ m.name }}
                </option>
              </select>
            </div>
            <LabeledInput
              v-model:value="form.judgeScore.name"
              label="Score name"
            />
            <LabeledInput
              v-model:value="form.judgeScore.description"
              label="What the score means"
              placeholder="Optional"
            />
            <div class="range">
              <LabeledInput
                v-model:value.number="form.judgeScore.minimum"
                label="Min"
                type="number"
              />
              <LabeledInput
                v-model:value.number="form.judgeScore.maximum"
                label="Max"
                type="number"
              />
            </div>
          </div>

          <div class="form-grid mb-20">
            <LabeledInput
              v-model:value.number="form.parallelism"
              label="Parallel requests"
              type="number"
            />
            <LabeledInput
              v-model:value.number="form.limitSamples"
              label="Limit rows"
              type="number"
              placeholder="All"
            />
          </div>

          <div class="form-actions">
            <button
              class="btn role-secondary"
              type="button"
              @click="view = 'list'"
            >
              Cancel
            </button>
            <button
              class="btn role-primary"
              type="button"
              :disabled="!canCreate"
              @click="createJob"
            >
              {{ saving ? 'Creating…' : 'Run evaluation' }}
            </button>
          </div>
        </div>

        <!-- ── Detail ───────────────────────────────────────────────────── -->
        <template v-else-if="current">
          <div class="toolbar mb-10">
            <div class="detail-title">
              <button
                class="btn btn-sm role-link"
                type="button"
                @click="closeDetail"
              >
                <i class="icon icon-chevron-left" /> Evaluations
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
            <h3>Scores</h3>
            <div
              v-if="!result?.scores?.scores?.length"
              class="panel-empty"
            >
              {{ jobStatus?.status === 'completed' ? 'No aggregate scores recorded.' : 'Scores appear when the job completes.' }}
            </div>
            <table
              v-else
              class="table"
              aria-label="Aggregate scores"
            >
              <thead>
                <tr>
                  <th>Score</th>
                  <th>Mean</th>
                  <th>Min</th>
                  <th>Max</th>
                  <th>Rows</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="s in result.scores.scores"
                  :key="s.name"
                >
                  <td class="mono">
                    {{ s.name }}
                  </td>
                  <td class="col-name">
                    {{ formatScore(s.mean) }}
                  </td>
                  <td>{{ formatScore(s.min) }}</td>
                  <td>{{ formatScore(s.max) }}</td>
                  <td>
                    {{ s.count }}<span
                      v-if="s.nan_count"
                      class="text-muted"
                    > ({{ s.nan_count }} failed)</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <div
            v-if="rows.length || rowsError"
            class="panel mb-20"
          >
            <h3>Rows</h3>
            <Banner
              v-if="rowsError"
              color="error"
            >
              {{ rowsError }}
            </Banner>
            <table
              v-else
              class="table"
              aria-label="Row scores"
            >
              <thead>
                <tr>
                  <th>#</th>
                  <th>Input</th>
                  <th>Response</th>
                  <th
                    v-for="c in rowColumns"
                    :key="c"
                    class="mono"
                  >
                    {{ c }}
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="r in rows"
                  :key="r.row_index"
                >
                  <td>{{ r.row_index }}</td>
                  <td class="cell-text">
                    {{ inputOf(r) }}
                  </td>
                  <td class="cell-text">
                    {{ r.sample?.output_text ?? '—' }}
                  </td>
                  <td
                    v-for="c in rowColumns"
                    :key="c"
                  >
                    {{ formatScore(rowScoreValues(r)[c]) }}
                  </td>
                </tr>
              </tbody>
            </table>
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

.form-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;

  label { margin: 0; }
}

.range {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}

.form-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.radio-row, .checks {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 20px;

  label { display: flex; align-items: center; gap: 6px; margin: 0; }
}

.dataset { width: 100%; resize: vertical; }

.steps {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 20px;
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

.cell-text {
  max-width: 360px;
  white-space: pre-wrap;
  word-break: break-word;
}

.logs {
  max-height: 360px;
  overflow: auto;
  font-size: 12px;
  white-space: pre-wrap;
  margin: 0;
}

.col-name { font-weight: 600; }
.col-actions { text-align: right; }
.mono { font-family: monospace; font-size: 13px; }
.small { font-size: 13px; }
</style>
