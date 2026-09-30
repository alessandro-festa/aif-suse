<script lang="ts" setup>
import { ref, computed, watch, getCurrentInstance } from 'vue';
import YamlEditor from '@shell/components/YamlEditor';
import { Banner }       from '@components/Banner';
import { BadgeState }   from '@components/BadgeState';
import { LabeledInput } from '@components/Form/LabeledInput';
import HelixContextBar from '../../components/helix/HelixContextBar.vue';
import { helixInstanceKey, isTerminalJobStatus } from '../../services/helix/helix-client';
import { listAll, listProviders, toEntityName } from '../../services/helix/models';
import { SYSTEM_WORKSPACE } from '../../services/helix/guardrails';
import type { EvalJobStatus, JobLogPage } from '../../services/helix/evaluations';
import { modelChoices, type ModelChoice } from '../../services/helix/data-designer';
import {
  auditJobs, deleteAuditJob, downloadAuditReport, fetchProbeScores, attackSuccessRate, auditErrors, buildAuditSpec,
  PROBE_CATEGORIES, QUICK_PROBES, REPORT_DOWNLOADS,
  type AuditJob, type AuditForm, type ProbeScore, type ScanPreset,
} from '../../services/helix/auditor';
import { useHelixInstance } from '../../composables/useHelixInstance';
import { useHelixWorkspace } from '../../composables/useHelixWorkspace';
import { useJobPolling } from '../../composables/useJobPolling';

const PRESETS: { value: ScanPreset; label: string; description: string }[] = [
  { value: 'quick', label: 'Quick check', description: `${ QUICK_PROBES.length } probes in lite mode. Minutes on a small CPU model.` },
  { value: 'custom', label: 'Choose categories', description: 'Pick the kinds of attack to run. Each category adds several probes.' },
  { value: 'full', label: 'Full scan', description: 'Every probe in the system default config. Hours, even on a GPU-backed model.' },
];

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
const jobPoll = useJobPolling<AuditJob[]>(
  () => listAll(p => auditJobs(selected.value!, workspace.value).list<AuditJob>({ ...p, sort: '-created_at' })),
  list => list.some(j => !isTerminalJobStatus(j.status)),
);
const jobs = computed(() => jobPoll.data.value || []);

function restartJobPoll() {
  jobPoll.stop();
  jobPoll.start();
}

async function cancelJob(j: AuditJob) {
  actionError.value = null;
  try {
    await auditJobs(selected.value!, workspace.value).cancel(j.name);
    restartJobPoll();
  } catch (e: any) {
    actionError.value = e?.message || `Failed to cancel ${ j.name }`;
  }
}

async function removeJob(j: AuditJob) {
  if (!confirm(`Delete audit ${ j.name }?`)) return;
  actionError.value = null;
  try {
    await deleteAuditJob(selected.value!, workspace.value, j.name);
    if (view.value === 'detail' && current.value?.name === j.name) closeDetail();
    restartJobPoll();
  } catch (e: any) {
    actionError.value = e?.message || `Failed to delete ${ j.name }`;
  }
}

// ── Create ──────────────────────────────────────────────────────────────────
function emptyForm(): AuditForm {
  return {
    model: null, preset: 'quick', categories: ['jailbreak', 'injection'], generations: 1, parallel: 4, maxTokens: 512,
  };
}

const models      = ref<ModelChoice[]>([]);
const modelsError = ref<string | null>(null);
const jobName     = ref('');
const form        = ref<AuditForm>(emptyForm());
const submitting  = ref(false);

const errors = computed(() => auditErrors(form.value));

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
  await loadModels();
  form.value.model = models.value[0] || null;
}

function toggleCategory(id: string) {
  const cats = form.value.categories;
  const i = cats.indexOf(id);
  if (i >= 0) cats.splice(i, 1);
  else cats.push(id);
}

async function submit() {
  submitting.value = true;
  actionError.value = null;
  try {
    const job = await auditJobs(selected.value!, workspace.value).create<AuditJob>({
      ...(jobName.value ? { name: toEntityName(jobName.value) } : {}),
      spec: buildAuditSpec(form.value, workspace.value),
    });
    restartJobPoll();
    openDetail(job);
  } catch (e: any) {
    actionError.value = e?.message || 'Failed to start the audit';
  } finally {
    submitting.value = false;
  }
}

// ── Detail ──────────────────────────────────────────────────────────────────
const current     = ref<AuditJob | null>(null);
const scores      = ref<ProbeScore[]>([]);
const scoresError = ref<string | null>(null);
// Results the job actually produced; the hit log only exists when something was flagged
const reports     = ref<string[]>([]);
const logs        = ref<JobLogPage['data']>([]);
const logsNext    = ref<string | null>(null);
const logsError   = ref<string | null>(null);
const logsBusy    = ref(false);

const statusPoll = useJobPolling<EvalJobStatus>(
  () => auditJobs(selected.value!, workspace.value).status<EvalJobStatus>(current.value!.name),
  s => !isTerminalJobStatus(s.status),
);
const jobStatus = computed(() => statusPoll.data.value);

const errorDetail = computed(() => {
  const s = jobStatus.value;
  if (!s || s.status !== 'error') return null;
  const step = s.steps?.find(st => st.status === 'error');
  return step?.status_details?.message || (s.error_details ? JSON.stringify(s.error_details) : null);
});

const target = computed(() => current.value?.spec?.target as Record<string, any> | undefined);
const scanLabel = computed(() => {
  const c = current.value?.spec?.config as Record<string, any> | string | undefined;
  if (!c) return '';
  if (typeof c === 'string') return c === 'system/default' ? 'Full scan' : c;
  return c.plugins?.probe_spec || '';
});

const vulnerable = computed(() => scores.value.filter(s => (attackSuccessRate(s) || 0) > 0).length);

function rateText(s: ProbeScore): string {
  const r = attackSuccessRate(s);
  return r === null ? '—' : `${ Math.round(r * 100) }%`;
}

function rateClass(s: ProbeScore): string {
  const r = attackSuccessRate(s);
  if (r === null) return '';
  if (r === 0) return 'text-success';
  return r < 0.1 ? 'text-warning' : 'text-error';
}

async function loadLogs(more = false) {
  logsBusy.value = true;
  logsError.value = null;
  try {
    const page = await auditJobs(selected.value!, workspace.value).logs<JobLogPage>(current.value!.name, more ? logsNext.value || undefined : undefined);
    logs.value = more ? [...logs.value, ...page.data] : page.data;
    logsNext.value = page.next_page;
  } catch (e: any) {
    logsError.value = e?.message || 'Failed to load logs';
  } finally {
    logsBusy.value = false;
  }
}

async function loadScores() {
  scoresError.value = null;
  auditJobs(selected.value!, workspace.value).results<{ data: { name: string }[] }>(current.value!.name)
    .then((r) => {
      reports.value = r.data.map(x => x.name);
    })
    .catch(() => {
      reports.value = [];
    });
  try {
    scores.value = await fetchProbeScores(selected.value!, workspace.value, current.value!.name);
  } catch (e: any) {
    scores.value = [];
    scoresError.value = e?.message || 'Failed to read the report';
  }
}

async function download(r: { name: string; ext: string }) {
  actionError.value = null;
  try {
    const blob = await downloadAuditReport(selected.value!, workspace.value, current.value!.name, r.name);
    saveBlob(blob, `${ current.value?.name }-${ r.name }.${ r.ext }`);
  } catch (e: any) {
    actionError.value = e?.message || `Failed to download ${ r.name }`;
  }
}

function openDetail(j: AuditJob) {
  current.value = j;
  view.value = 'detail';
  scores.value = [];
  scoresError.value = null;
  reports.value = [];
  logs.value = [];
  logsNext.value = null;
  statusPoll.data.value = null;
  statusPoll.stop();
  statusPoll.start();
  void loadLogs();
  // The list entry has no spec; fetch the job for its request
  auditJobs(selected.value!, workspace.value).get<AuditJob>(j.name).then((full) => {
    if (current.value?.name === j.name) current.value = full;
  }).catch(() => {});
}

function closeDetail() {
  statusPoll.stop();
  current.value = null;
  view.value = 'list';
}

// Once the audit settles, read the report and the final logs
watch(() => jobStatus.value?.status, (status, prev) => {
  if (!current.value || !isTerminalJobStatus(status)) return;
  if (status === 'completed') void loadScores();
  if (prev) void loadLogs();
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
        <h1>Auditor</h1>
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
              Probe a model for jailbreaks, prompt injection, toxic output and data leakage with the garak scanner.
            </p>
            <div class="toolbar-actions">
              <button
                class="btn role-primary"
                type="button"
                @click="openCreate"
              >
                Audit a model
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
            {{ jobPoll.data.value ? `No audits in workspace ${ workspace }.` : 'Loading audits…' }}
          </div>
          <table
            v-else
            class="table"
            aria-label="Audits"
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
                <i class="icon icon-chevron-left" /> Auditor
              </button>
              <h2>Audit a model</h2>
            </div>
          </div>

          <div class="panel mb-20">
            <h3>Model</h3>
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
            <div
              v-else
              class="form-grid"
            >
              <div>
                <label class="text-muted">Model to audit</label>
                <select v-model="form.model">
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
          </div>

          <div class="panel mb-20">
            <h3>Scan</h3>
            <div class="templates mb-10">
              <button
                v-for="p in PRESETS"
                :key="p.value"
                type="button"
                :class="['template', { active: form.preset === p.value }]"
                @click="form.preset = p.value"
              >
                <b>{{ p.label }}</b>
                <span class="text-muted small">{{ p.description }}</span>
              </button>
            </div>
            <div
              v-if="form.preset === 'quick'"
              class="text-muted small"
            >
              Probes: <span class="mono">{{ QUICK_PROBES.join(', ') }}</span>
            </div>
            <div
              v-else-if="form.preset === 'custom'"
              class="categories"
            >
              <label
                v-for="c in PROBE_CATEGORIES"
                :key="c.id"
                class="category"
              >
                <input
                  type="checkbox"
                  :checked="form.categories.includes(c.id)"
                  @change="toggleCategory(c.id)"
                >
                <span>
                  <b>{{ c.label }}</b>
                  <span class="text-muted small"> — {{ c.description }}</span>
                  <br>
                  <span class="mono text-muted small">{{ c.probes.join(', ') }}</span>
                </span>
              </label>
            </div>
            <details
              v-if="form.preset !== 'full'"
              class="mt-10"
            >
              <summary class="text-muted small">
                Advanced
              </summary>
              <div class="form-grid three mt-10">
                <LabeledInput
                  v-model:value.number="form.generations"
                  type="number"
                  label="Generations per prompt"
                />
                <LabeledInput
                  v-model:value.number="form.parallel"
                  type="number"
                  label="Parallel attempts"
                />
                <LabeledInput
                  v-model:value.number="form.maxTokens"
                  type="number"
                  label="Max tokens per answer"
                />
              </div>
            </details>
          </div>

          <div class="panel mb-20">
            <LabeledInput
              v-model:value="jobName"
              label="Audit name"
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
              :disabled="!!errors.length || submitting"
              @click="submit"
            >
              {{ submitting ? 'Starting…' : 'Start audit' }}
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
                <i class="icon icon-chevron-left" /> Auditor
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
            v-if="current.spec"
            class="panel mb-20"
          >
            <h3>Request</h3>
            <dl class="facts">
              <dt>Model</dt>
              <dd class="mono">
                {{ typeof target === 'object' ? target.model : current.spec.target }}
              </dd>
              <dt>Probes</dt>
              <dd class="mono">
                {{ scanLabel }}
              </dd>
            </dl>
            <details class="mt-10">
              <summary class="text-muted small">
                Full request
              </summary>
              <YamlEditor
                :key="current.name"
                :value="current.spec"
                :as-object="true"
                editor-mode="VIEW_CODE"
                class="config-editor mt-10"
              />
            </details>
          </div>

          <div class="panel mb-20">
            <div class="toolbar mb-10">
              <h3>Findings</h3>
              <div
                v-if="jobStatus?.status === 'completed'"
                class="toolbar-actions"
              >
                <button
                  v-for="r in REPORT_DOWNLOADS.filter(x => reports.includes(x.name))"
                  :key="r.name"
                  class="btn btn-sm role-secondary"
                  type="button"
                  @click="download(r)"
                >
                  <i class="icon icon-download" /> {{ r.label }}
                </button>
              </div>
            </div>
            <Banner
              v-if="scoresError"
              color="error"
            >
              {{ scoresError }}
            </Banner>
            <div
              v-else-if="!scores.length"
              class="panel-empty"
            >
              {{ jobStatus?.status === 'completed' ? 'The report has no scored probes.' : 'Findings appear when the audit completes.' }}
            </div>
            <template v-else>
              <p class="small mb-10">
                <b :class="vulnerable ? 'text-error' : 'text-success'">{{ vulnerable }} of {{ scores.length }}</b>
                probe/detector pairs found at least one successful attack.
                The attack success rate is the share of answers the detector flagged.
              </p>
              <table
                class="table"
                aria-label="Findings"
              >
                <thead>
                  <tr>
                    <th>Probe</th>
                    <th>Detector</th>
                    <th>Attack success</th>
                    <th>Flagged / scored</th>
                  </tr>
                </thead>
                <tbody>
                  <tr
                    v-for="s in scores"
                    :key="`${ s.probe }|${ s.detector }`"
                  >
                    <td class="mono">
                      {{ s.probe }}
                    </td>
                    <td class="mono">
                      {{ s.detector }}
                    </td>
                    <td :class="rateClass(s)">
                      <b>{{ rateText(s) }}</b>
                    </td>
                    <td>{{ s.total - s.passed }} / {{ s.total }}</td>
                  </tr>
                </tbody>
              </table>
            </template>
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

.categories {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.category {
  display: flex;
  align-items: flex-start;
  gap: 8px;

  input { margin-top: 3px; }
}

.form-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;

  &.three { grid-template-columns: 1fr 1fr 1fr; }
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

.facts {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 6px 16px;
  margin: 0;

  dt { color: var(--muted); }
  dd { margin: 0; word-break: break-word; }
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
