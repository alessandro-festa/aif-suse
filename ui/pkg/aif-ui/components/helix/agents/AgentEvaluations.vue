<script lang="ts" setup>
// Evaluate one running deployment of an agent over a dataset. Each row becomes
// a task; a job pod sends its instruction to the deployment and scores the
// reply. The list shows every evaluation that targets this agent, including
// ones created in Studio.
import { ref, computed, watch } from 'vue';
import { Banner }       from '@components/Banner';
import { BadgeState }   from '@components/BadgeState';
import { LabeledInput } from '@components/Form/LabeledInput';
import { isTerminalJobStatus, type HelixInstance } from '../../../services/helix/helix-client';
import { listModels, listAll, type HelixModel } from '../../../services/helix/models';
import {
  parseDataset, datasetColumns, EVAL_METRICS, type EvalJobStatus, type EvalMetric, type JobLogPage,
} from '../../../services/helix/evaluations';
import {
  agentEvaluateJobs, listAgentEvalJobs, deleteAgentEvalJob, getAgentEvalResult, fetchAgentEvalRows, buildAgentEvaluateRequest, summaryScores,
  type AgentEvalJob, type AgentEvalResult, type AgentEvalRow,
} from '../../../services/helix/agent-evaluations';
import type { AgentDeployment } from '../../../services/helix/agent-deployments';
import { pendingDataset, takeDataset } from '../../../services/helix/dataset-handoff';
import { useJobPolling } from '../../../composables/useJobPolling';

const props = defineProps<{ inst: HelixInstance; workspace: string; agent: string; deployments: AgentDeployment[] }>();

type View = 'list' | 'create' | 'detail';
const view        = ref<View>('list');
const actionError = ref<string | null>(null);

const running = computed(() => props.deployments.filter(d => d.status === 'running'));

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
const jobPoll = useJobPolling<AgentEvalJob[]>(
  async() => (await listAgentEvalJobs(props.inst, props.workspace, props.agent)).data,
  list => list.some(j => !isTerminalJobStatus(j.status)),
);
const jobs = computed(() => jobPoll.data.value || []);

function restartJobPoll() {
  jobPoll.stop();
  jobPoll.start();
}

async function cancelJob(j: AgentEvalJob) {
  actionError.value = null;
  try {
    await agentEvaluateJobs(props.inst, props.workspace).cancel(j.name);
    restartJobPoll();
    if (current.value?.name === j.name) restartStatusPoll();
  } catch (e: any) {
    actionError.value = e?.message || `Failed to cancel ${ j.name }`;
  }
}

async function removeJob(j: AgentEvalJob) {
  if (!confirm(`Delete evaluation ${ j.name }?`)) return;
  actionError.value = null;
  try {
    await deleteAgentEvalJob(props.inst, props.workspace, j.name);
    if (current.value?.name === j.name) closeDetail();
    restartJobPoll();
  } catch (e: any) {
    actionError.value = e?.message || `Failed to delete ${ j.name }`;
  }
}

// ── Create ──────────────────────────────────────────────────────────────────
const SAMPLE_DATASET = [
  { input: 'What is the capital of France? Answer with one word.', reference: 'Paris' },
  { input: 'What is 12 times 12? Answer with the number only.', reference: '144' },
];

const models      = ref<HelixModel[]>([]);
const datasetText = ref('');
const handedFrom  = ref<string | null>(null);
const saving      = ref(false);
const form = ref({
  name:            '',
  deployment:      '',
  inputColumn:     'input',
  referenceColumn: 'reference',
  metrics:         ['string-check'] as EvalMetric[],
  judgeModel:      '',
  judgeScore:      { name: 'correctness', description: '', minimum: 1, maximum: 5 },
  parallelism:     1,
  requestTimeout:  600,
});

const parsed = computed<{ rows: Record<string, unknown>[] | null; error: string | null }>(() => {
  if (!datasetText.value.trim()) return { rows: null, error: null };
  try {
    return { rows: parseDataset(datasetText.value), error: null };
  } catch (e: any) {
    return { rows: null, error: e?.message || 'Invalid dataset' };
  }
});
const columns = computed(() => (parsed.value.rows ? datasetColumns(parsed.value.rows) : []));

watch(columns, (cols) => {
  if (!cols.length) return;
  if (!cols.includes(form.value.inputColumn)) form.value.inputColumn = cols[0];
  if (form.value.referenceColumn && !cols.includes(form.value.referenceColumn)) {
    form.value.referenceColumn = cols.includes('reference') ? 'reference' : '';
  }
});

async function loadFile(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (file) datasetText.value = await file.text();
}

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
  const judgeOk = !f.metrics.includes('llm-judge') || (!!f.judgeModel && !!f.judgeScore.name && f.judgeScore.maximum > f.judgeScore.minimum);

  return !!parsed.value.rows?.length && judgeOk && !!f.deployment && !!f.inputColumn && effectiveMetrics.value.length > 0 &&
    f.parallelism > 0 && f.requestTimeout > 0 && !saving.value;
});

async function openCreate() {
  view.value = 'create';
  actionError.value = null;
  const handed = takeDataset();

  handedFrom.value = handed ? `Loaded ${ handed.rows.length } rows from ${ handed.source }.` : null;
  datasetText.value = JSON.stringify(handed?.rows || SAMPLE_DATASET, null, 2);
  form.value.name = '';
  form.value.metrics = ['string-check'];
  if (!running.value.some(d => d.name === form.value.deployment)) form.value.deployment = running.value[0]?.name || '';
  try {
    models.value = await listAll(p => listModels(props.inst, props.workspace, p));
  } catch (e: any) {
    models.value = [];
    actionError.value = e?.message || 'Failed to list models';
  }
  if (!models.value.some(m => m.name === form.value.judgeModel)) form.value.judgeModel = models.value[0]?.name || '';
}

async function createJob() {
  saving.value = true;
  actionError.value = null;
  try {
    const body = buildAgentEvaluateRequest({
      ...form.value,
      name:    form.value.name.trim(),
      agent:   props.agent,
      rows:    parsed.value.rows!,
      metrics: effectiveMetrics.value,
    }, props.inst, props.workspace);
    const job = await agentEvaluateJobs(props.inst, props.workspace).create<AgentEvalJob>(body);
    restartJobPoll();
    openDetail(job);
  } catch (e: any) {
    actionError.value = e?.message || 'Failed to create the evaluation';
  } finally {
    saving.value = false;
  }
}

// ── Detail ──────────────────────────────────────────────────────────────────
const current   = ref<AgentEvalJob | null>(null);
const result    = ref<AgentEvalResult | null>(null);
const rows      = ref<AgentEvalRow[]>([]);
const rowsError = ref<string | null>(null);
const logs      = ref<JobLogPage['data']>([]);
const logsNext  = ref<string | null>(null);
const logsError = ref<string | null>(null);
const logsBusy  = ref(false);

const statusPoll = useJobPolling<EvalJobStatus>(
  () => agentEvaluateJobs(props.inst, props.workspace).status<EvalJobStatus>(current.value!.name),
  s => !isTerminalJobStatus(s.status),
);
const jobStatus = computed(() => statusPoll.data.value);
const scores = computed(() => summaryScores(result.value));

const rowColumns = computed(() => {
  const cols = new Set<string>();
  rows.value.forEach(r => Object.keys(r.scores).forEach(k => cols.add(k)));

  return [...cols];
});

function restartStatusPoll() {
  statusPoll.stop();
  statusPoll.start();
}

async function loadLogs(more = false) {
  logsBusy.value = true;
  logsError.value = null;
  try {
    const page = await agentEvaluateJobs(props.inst, props.workspace).logs<JobLogPage>(current.value!.name, more ? logsNext.value || undefined : undefined);
    logs.value = more ? [...logs.value, ...page.data] : page.data;
    logsNext.value = page.next_page;
  } catch (e: any) {
    logsError.value = e?.message || 'Failed to load logs';
  } finally {
    logsBusy.value = false;
  }
}

async function loadResults() {
  rowsError.value = null;
  try {
    result.value = await getAgentEvalResult(props.inst, props.workspace, current.value!.name);
  } catch {
    result.value = null;
    rowsError.value = 'Helix saved no result for this evaluation. The logs may say why.';

    return;
  }
  if (!result.value.bundle_ref) return;
  try {
    rows.value = await fetchAgentEvalRows(props.inst, result.value.bundle_ref);
  } catch (e: any) {
    rowsError.value = e?.message || 'Failed to load the per-task results';
  }
}

function openDetail(j: AgentEvalJob) {
  current.value = j;
  view.value = 'detail';
  result.value = null;
  rows.value = [];
  rowsError.value = null;
  logs.value = [];
  logsNext.value = null;
  statusPoll.data.value = null;
  restartStatusPoll();
  void loadLogs();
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

const errorDetail = computed(() => {
  const s = jobStatus.value;
  if (!s || s.status !== 'error') return null;
  const step = s.steps?.find(st => st.status === 'error');

  return step?.status_details?.message || (s.error_details ? JSON.stringify(s.error_details) : null);
});

jobPoll.start();
// Rows handed over from another page (Data Designer) open the form straight away
if (pendingDataset.value) void openCreate();
</script>

<template>
  <div>
    <Banner
      v-if="actionError"
      color="error"
    >
      {{ actionError }}
    </Banner>

    <!-- ── List ─────────────────────────────────────────────────────────── -->
    <template v-if="view === 'list'">
      <div class="toolbar mb-10">
        <p class="text-muted">
          Send each row of a dataset to a running deployment and score the replies. On CPU each task can take minutes.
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
            :disabled="!running.length"
            :title="running.length ? '' : 'Deploy the agent first'"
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
        {{ jobPoll.data.value ? `No evaluations of ${ agent } yet.` : 'Loading evaluations…' }}
      </div>
      <table
        v-else
        class="table"
        aria-label="Agent evaluations"
      >
        <thead>
          <tr>
            <th>Name</th>
            <th>Deployment</th>
            <th>Tasks</th>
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
              {{ j.spec?.labels?.deployment || '—' }}
            </td>
            <td>{{ j.spec?.tasks?.length ?? '—' }}</td>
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

    <!-- ── Create ───────────────────────────────────────────────────────── -->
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
          <label class="text-muted">Deployment to evaluate</label>
          <select
            v-model="form.deployment"
            aria-label="Deployment to evaluate"
          >
            <option
              v-for="d in running"
              :key="d.name"
              :value="d.name"
            >
              {{ d.name }}
            </option>
          </select>
        </div>
      </div>

      <h3>Dataset</h3>
      <Banner
        v-if="handedFrom"
        color="info"
      >
        {{ handedFrom }} Pick the input and reference columns below.
      </Banner>
      <div class="toolbar mb-10">
        <span class="text-muted small">Rows as a JSON array or JSONL. Each row becomes one task.</span>
        <label class="btn btn-sm role-secondary file-btn">
          Load file
          <input
            type="file"
            accept=".json,.jsonl,application/json"
            @change="loadFile"
          >
        </label>
      </div>
      <textarea
        v-model="datasetText"
        class="dataset mono"
        rows="8"
        spellcheck="false"
        aria-label="Dataset"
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

      <div class="form-grid mt-10 mb-20">
        <div>
          <label class="text-muted">Instruction column</label>
          <select
            v-model="form.inputColumn"
            aria-label="Instruction column"
          >
            <option
              v-for="c in columns"
              :key="c"
              :value="c"
            >
              {{ c }}
            </option>
          </select>
        </div>
        <div>
          <label class="text-muted">Reference column</label>
          <select
            v-model="form.referenceColumn"
            aria-label="Reference column"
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
        class="form-grid mb-20"
      >
        <div>
          <label class="text-muted">Judge model</label>
          <select
            v-model="form.judgeModel"
            aria-label="Judge model"
          >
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
          label="Tasks at a time"
          type="number"
        />
        <LabeledInput
          v-model:value.number="form.requestTimeout"
          label="Timeout per task (seconds)"
          type="number"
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

    <!-- ── Detail ───────────────────────────────────────────────────────── -->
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
          <h3>{{ current.name }}</h3>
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

      <div class="panel mb-20">
        <h3>Scores</h3>
        <div
          v-if="!scores.length"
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
              <th>Tasks</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="s in scores"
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
        <h3>Tasks</h3>
        <Banner
          v-if="rowsError"
          color="warning"
        >
          {{ rowsError }}
        </Banner>
        <table
          v-else
          class="table"
          aria-label="Task results"
        >
          <thead>
            <tr>
              <th>Instruction</th>
              <th>Reference</th>
              <th>Reply</th>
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
              :key="r.taskId"
            >
              <td class="cell-text">
                {{ r.input }}
              </td>
              <td class="cell-text">
                {{ r.reference ?? '—' }}
              </td>
              <td class="cell-text">
                <template v-if="r.output !== null">
                  {{ r.output }}
                </template>
                <span
                  v-else
                  class="text-error"
                >{{ r.status }}{{ r.error ? `: ${ r.error }` : '' }}</span>
              </td>
              <td
                v-for="c in rowColumns"
                :key="c"
              >
                {{ formatScore(r.scores[c]) }}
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
  </div>
</template>

<style lang="scss" scoped>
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

  h3 { margin: 0; }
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

.checks {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 20px;

  label { display: flex; align-items: center; gap: 6px; margin: 0; }
}

.file-btn input { display: none; }

.dataset { width: 100%; resize: vertical; }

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
