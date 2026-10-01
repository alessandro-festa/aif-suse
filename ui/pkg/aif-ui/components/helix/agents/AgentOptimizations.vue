<script lang="ts" setup>
// Preview. Tune an agent's model settings with an Optuna study: a job pod runs
// the agent over a dataset once per combination of settings, a judge model
// scores the answers, and the best settings win. The agent runs inside the job
// pod, not in its sandbox, so its model is reached through the in-cluster
// gateway; the generated YAML does that, and it can be edited before launch.
import { ref, computed, watch } from 'vue';
import { Banner }       from '@components/Banner';
import { BadgeState }   from '@components/BadgeState';
import { LabeledInput } from '@components/Form/LabeledInput';
import { isTerminalJobStatus, type HelixInstance } from '../../../services/helix/helix-client';
import { listModels, listAll, type HelixModel } from '../../../services/helix/models';
import {
  parseDataset, datasetColumns, type EvalJobStatus, type JobLogPage,
} from '../../../services/helix/evaluations';
import {
  runStrategyJobs, listOptimizeJobs, deleteOptimizeJob, launchStudy, fetchStudyResults, buildOptimizeConfig, buildOptimizeDataset,
  optimizeConfigYaml, optimizeConfigProblems, optimizeFormProblem, agentModelDefaults, type OptimizeJob, type OptimizeForm, type StudyResults,
} from '../../../services/helix/agent-optimization';
import { useJobPolling } from '../../../composables/useJobPolling';

const props = defineProps<{ inst: HelixInstance; workspace: string; agent: string; config?: Record<string, any> }>();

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

function formatValue(v: unknown): string {
  if (v === null || v === undefined || v === '') return '—';
  const n = Number(v);

  return typeof v !== 'boolean' && !Number.isNaN(n) && !Number.isInteger(n) ? n.toFixed(3) : String(v);
}

// ── Job list ────────────────────────────────────────────────────────────────
const jobPoll = useJobPolling<OptimizeJob[]>(
  async() => (await listOptimizeJobs(props.inst, props.workspace, props.agent)).data,
  list => list.some(j => !isTerminalJobStatus(j.status)),
);
const jobs = computed(() => jobPoll.data.value || []);

function restartJobPoll() {
  jobPoll.stop();
  jobPoll.start();
}

async function cancelJob(j: OptimizeJob) {
  actionError.value = null;
  try {
    await runStrategyJobs(props.inst, props.workspace).cancel(j.name);
    restartJobPoll();
    if (current.value?.name === j.name) restartStatusPoll();
  } catch (e: any) {
    actionError.value = e?.message || `Failed to cancel ${ j.name }`;
  }
}

async function removeJob(j: OptimizeJob) {
  if (!confirm(`Delete study ${ j.name } and its uploaded bundle?`)) return;
  actionError.value = null;
  try {
    await deleteOptimizeJob(props.inst, props.workspace, j);
    if (current.value?.name === j.name) closeDetail();
    restartJobPoll();
  } catch (e: any) {
    actionError.value = e?.message || `Failed to delete ${ j.name }`;
  }
}

// ── Create ──────────────────────────────────────────────────────────────────
const SAMPLE_DATASET = [
  { question: 'What is the capital of France? Answer with one word.', answer: 'Paris' },
];

const models      = ref<HelixModel[]>([]);
const datasetText = ref('');
const saving      = ref(false);
const editYaml    = ref(false);
const yamlText    = ref('');
const form = ref<Omit<OptimizeForm, 'rows'>>({
  name:           '',
  model:          '',
  keyEnv:         '',
  temperatures:   '0, 0.7',
  topPs:          '',
  trials:         2,
  reps:           1,
  judgeModel:     '',
  questionColumn: 'question',
  answerColumn:   'answer',
  timeoutSeconds: 300,
});

const modelRefs = computed(() => models.value.map(m => `${ m.workspace || props.workspace }/${ m.name }`));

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
  if (!cols.includes(form.value.questionColumn)) form.value.questionColumn = cols[0];
  if (!cols.includes(form.value.answerColumn)) form.value.answerColumn = cols[1] || cols[0];
});

const fullForm = computed<OptimizeForm>(() => ({ ...form.value, rows: parsed.value.rows || [] }));
const formProblem = computed(() => optimizeFormProblem(fullForm.value));
const yamlProblems = computed(() => (editYaml.value ? optimizeConfigProblems(yamlText.value) : []));

const canCreate = computed(() => !formProblem.value && !yamlProblems.value.length && !saving.value);

async function loadFile(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (file) datasetText.value = await file.text();
}

function toggleYaml() {
  editYaml.value = !editYaml.value;
  if (editYaml.value) yamlText.value = optimizeConfigYaml(buildOptimizeConfig(fullForm.value, props.inst, props.workspace));
}

async function openCreate() {
  view.value = 'create';
  actionError.value = null;
  editYaml.value = false;
  datasetText.value = JSON.stringify(SAMPLE_DATASET, null, 2);
  const defaults = agentModelDefaults(props.config);
  form.value.name = '';
  form.value.model = defaults.model;
  form.value.keyEnv = defaults.keyEnv;
  try {
    models.value = await listAll(p => listModels(props.inst, props.workspace, p));
  } catch (e: any) {
    models.value = [];
    actionError.value = e?.message || 'Failed to list models';
  }
  if (!form.value.model) form.value.model = modelRefs.value[0] || '';
  if (!modelRefs.value.includes(form.value.judgeModel)) form.value.judgeModel = form.value.model || modelRefs.value[0] || '';
}

async function createJob() {
  saving.value = true;
  actionError.value = null;
  try {
    const f = fullForm.value;
    const configYaml = editYaml.value ? yamlText.value : optimizeConfigYaml(buildOptimizeConfig(f, props.inst, props.workspace));
    const job = await launchStudy(
      props.inst, props.workspace, props.agent, configYaml, buildOptimizeDataset(f.rows, f.questionColumn, f.answerColumn), f.name.trim(),
    );
    restartJobPoll();
    openDetail(job);
  } catch (e: any) {
    actionError.value = e?.message || 'Failed to start the study';
  } finally {
    saving.value = false;
  }
}

// ── Detail ──────────────────────────────────────────────────────────────────
const current      = ref<OptimizeJob | null>(null);
const results      = ref<StudyResults | null>(null);
const resultsError = ref<string | null>(null);
const logs         = ref<JobLogPage['data']>([]);
const logsNext     = ref<string | null>(null);
const logsError    = ref<string | null>(null);
const logsBusy     = ref(false);

const statusPoll = useJobPolling<EvalJobStatus>(
  () => runStrategyJobs(props.inst, props.workspace).status<EvalJobStatus>(current.value!.name),
  s => !isTerminalJobStatus(s.status),
);
const jobStatus = computed(() => statusPoll.data.value);

const trialColumns = computed(() => {
  const keys = Object.keys(results.value?.trials[0] || {});

  return keys.filter(k => k.startsWith('params_') || k.startsWith('values_'));
});

function restartStatusPoll() {
  statusPoll.stop();
  statusPoll.start();
}

async function loadLogs(more = false) {
  logsBusy.value = true;
  logsError.value = null;
  try {
    const page = await runStrategyJobs(props.inst, props.workspace).logs<JobLogPage>(current.value!.name, more ? logsNext.value || undefined : undefined);
    logs.value = more ? [...logs.value, ...page.data] : page.data;
    logsNext.value = page.next_page;
  } catch (e: any) {
    logsError.value = e?.message || 'Failed to load logs';
  } finally {
    logsBusy.value = false;
  }
}

async function loadResults() {
  resultsError.value = null;
  try {
    results.value = await fetchStudyResults(props.inst, props.workspace, current.value!.name);
    if (!results.value) resultsError.value = 'The job saved no study results. The logs may say why.';
  } catch (e: any) {
    resultsError.value = e?.message || 'Failed to load the study results';
  }
}

function openDetail(j: OptimizeJob) {
  current.value = j;
  view.value = 'detail';
  results.value = null;
  resultsError.value = null;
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

// A failed study still writes its trials and the failure record
watch(() => jobStatus.value?.status, (status, prev) => {
  if (!current.value || !isTerminalJobStatus(status)) return;
  if (status !== 'cancelled') void loadResults();
  if (prev) void loadLogs();
});

jobPoll.start();
</script>

<template>
  <div>
    <Banner color="info">
      Preview. Each trial runs the agent over the whole dataset, so a study of 2 trials on CPU takes a few minutes.
    </Banner>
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
          Try model settings on a dataset and keep the ones a judge model scores best. No deployment is needed.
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
            New study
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
        {{ jobPoll.data.value ? `No studies of ${ agent } yet.` : 'Loading studies…' }}
      </div>
      <table
        v-else
        class="table"
        aria-label="Optimization studies"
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

    <!-- ── Create ───────────────────────────────────────────────────────── -->
    <div
      v-else-if="view === 'create'"
      class="panel"
    >
      <h3>New study</h3>
      <div class="form-grid mb-20">
        <LabeledInput
          v-model:value="form.name"
          label="Name"
          placeholder="Generated when empty"
        />
        <div>
          <label class="text-muted">Model the agent runs on</label>
          <select
            v-model="form.model"
            aria-label="Model the agent runs on"
            :disabled="editYaml"
          >
            <option
              v-if="form.model && !modelRefs.includes(form.model)"
              :value="form.model"
            >
              {{ form.model }}
            </option>
            <option
              v-for="m in modelRefs"
              :key="m"
              :value="m"
            >
              {{ m }}
            </option>
          </select>
        </div>
      </div>

      <h3>Settings to try</h3>
      <div class="form-grid mb-20">
        <LabeledInput
          v-model:value="form.temperatures"
          label="Temperatures"
          placeholder="0, 0.7"
          :disabled="editYaml"
        />
        <LabeledInput
          v-model:value="form.topPs"
          label="Top-p values"
          placeholder="Optional, e.g. 0.9, 1"
          :disabled="editYaml"
        />
        <LabeledInput
          v-model:value.number="form.trials"
          label="Trials"
          type="number"
          :disabled="editYaml"
        />
        <LabeledInput
          v-model:value.number="form.reps"
          label="Runs per trial"
          type="number"
          :disabled="editYaml"
        />
      </div>

      <h3>Dataset</h3>
      <div class="toolbar mb-10">
        <span class="text-muted small">Rows as a JSON array or JSONL, each with a question and its expected answer. Every trial answers every row.</span>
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
        rows="6"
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
          <label class="text-muted">Question column</label>
          <select
            v-model="form.questionColumn"
            aria-label="Question column"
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
          <label class="text-muted">Answer column</label>
          <select
            v-model="form.answerColumn"
            aria-label="Answer column"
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
          <label class="text-muted">Judge model</label>
          <select
            v-model="form.judgeModel"
            aria-label="Judge model"
            :disabled="editYaml"
          >
            <option
              v-for="m in modelRefs"
              :key="m"
              :value="m"
            >
              {{ m }}
            </option>
          </select>
        </div>
        <LabeledInput
          v-model:value.number="form.timeoutSeconds"
          label="Timeout per row (seconds)"
          type="number"
          :disabled="editYaml"
        />
      </div>

      <div class="toolbar mb-10">
        <h3>Optimize YAML</h3>
        <button
          class="btn btn-sm role-secondary"
          type="button"
          @click="toggleYaml"
        >
          {{ editYaml ? 'Back to the form' : 'Edit YAML' }}
        </button>
      </div>
      <template v-if="editYaml">
        <p class="text-muted small">
          Generated from the form. Keep the <code>models</code> entries on the gateway URL: the agent runs in the job pod, where
          <code>inference.local</code> does not exist. The dataset is uploaded as <code>dataset.json</code>.
        </p>
        <textarea
          v-model="yamlText"
          class="dataset mono mb-10"
          rows="16"
          spellcheck="false"
          aria-label="Optimize YAML"
        />
        <div
          v-for="p in yamlProblems"
          :key="p"
          class="text-error small"
        >
          {{ p }}
        </div>
      </template>
      <p
        v-else
        class="text-muted small"
      >
        The form writes the YAML. Edit it to change the evaluator, the judge prompt or the search space.
      </p>

      <div
        v-if="formProblem && parsed.rows"
        class="text-error small mb-10"
      >
        {{ formProblem }}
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
          {{ saving ? 'Starting…' : 'Start study' }}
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
            <i class="icon icon-chevron-left" /> Studies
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
        v-if="results?.summary?.status === 'failed'"
        color="error"
      >
        {{ results.summary.error || 'The study failed.' }}<template v-if="results.trialError">
          First trial error: {{ results.trialError }}
        </template>
      </Banner>
      <Banner
        v-else-if="resultsError"
        color="warning"
      >
        {{ resultsError }}
      </Banner>

      <div class="panel mb-20">
        <h3>Best settings</h3>
        <div
          v-if="!results?.summary?.best_params"
          class="panel-empty"
        >
          {{ isTerminalJobStatus(jobStatus?.status) ? 'No completed trial.' : 'Results appear when the study finishes. The job reports no progress while it runs.' }}
        </div>
        <table
          v-else
          class="table"
          aria-label="Best settings"
        >
          <tbody>
            <tr
              v-for="(v, k) in results.summary.best_params"
              :key="k"
            >
              <td class="mono">
                {{ k }}
              </td>
              <td class="col-name">
                {{ formatValue(v) }}
              </td>
            </tr>
            <tr
              v-for="(m, i) in results.summary.metric_names || []"
              :key="m"
            >
              <td class="mono">
                {{ m }}
              </td>
              <td>{{ formatValue(results.summary.best_values?.[i]) }}</td>
            </tr>
            <tr>
              <td>Trials run</td>
              <td>{{ results.summary.executed_trials ?? '—' }} of {{ results.summary.n_trials ?? '—' }} (best: #{{ results.summary.best_trial }})</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div
        v-if="results?.trials.length"
        class="panel mb-20"
      >
        <h3>Trials</h3>
        <table
          class="table"
          aria-label="Trials"
        >
          <thead>
            <tr>
              <th>#</th>
              <th>State</th>
              <th
                v-for="c in trialColumns"
                :key="c"
                class="mono"
              >
                {{ c.replace(/^(params|values)_/, '') }}
              </th>
              <th>Duration</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="t in results.trials"
              :key="t.number"
            >
              <td>{{ t.number }}</td>
              <td>{{ t.state }}</td>
              <td
                v-for="c in trialColumns"
                :key="c"
              >
                {{ formatValue(t[c]) }}
              </td>
              <td>{{ (t.duration || '').replace(/\.\d+$/, '') || '—' }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div
        v-if="results?.finalConfig"
        class="panel mb-20"
      >
        <h3>Optimized config</h3>
        <pre class="logs">{{ results.finalConfig }}</pre>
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
