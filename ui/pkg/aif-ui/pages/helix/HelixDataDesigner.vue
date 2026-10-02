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
import {
  dataDesignerJobs, deleteDataDesignerJob, modelChoices, buildConfig, builderErrors, previewDataset,
  fetchAnalysis, columnSummary,
  COLUMN_KINDS, DD_TEMPLATES, PREVIEW_MAX_RECORDS,
  type DataDesignerJob, type DataDesignerConfig, type DatasetAnalysis, type BuilderColumn, type BuilderForm,
  type ColumnKind, type ModelChoice, type JobResult,
} from '../../services/helix/data-designer';
import { parseFilesetRef, listResultFiles, downloadFilesetFile, type FilesetLocation } from '../../services/helix/files';
import { offerDataset } from '../../services/helix/dataset-handoff';
import { PRODUCT, PAGE_TYPES } from '../../config/suseai';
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

function cell(v: unknown): string {
  if (v === null || v === undefined) return '';
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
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
const jobPoll = useJobPolling<DataDesignerJob[]>(
  () => listAll(p => dataDesignerJobs(selected.value!, workspace.value).list<DataDesignerJob>({ ...p, sort: '-created_at' })),
  list => list.some(j => !isTerminalJobStatus(j.status)),
);
const jobs = computed(() => jobPoll.data.value || []);

function restartJobPoll() {
  jobPoll.stop();
  jobPoll.start();
}

async function cancelJob(j: DataDesignerJob) {
  actionError.value = null;
  try {
    await dataDesignerJobs(selected.value!, workspace.value).cancel(j.name);
    restartJobPoll();
  } catch (e: any) {
    actionError.value = e?.message || `Failed to cancel ${ j.name }`;
  }
}

async function removeJob(j: DataDesignerJob) {
  if (!confirm(`Delete dataset job ${ j.name }?`)) return;
  actionError.value = null;
  try {
    await deleteDataDesignerJob(selected.value!, workspace.value, j.name);
    if (view.value === 'detail' && current.value?.name === j.name) closeDetail();
    restartJobPoll();
  } catch (e: any) {
    actionError.value = e?.message || `Failed to delete ${ j.name }`;
  }
}

// ── Create ──────────────────────────────────────────────────────────────────
const models      = ref<ModelChoice[]>([]);
const modelsError = ref<string | null>(null);
const jobName     = ref('');
const numRecords  = ref(50);
const form        = ref<BuilderForm>({ model: null, temperature: 0.7, maxTokens: 512, columns: [] });
const template    = ref<string>('');
const yamlMode    = ref(false);
const yamlConfig  = ref<DataDesignerConfig>({ columns: [] });
const editorKey   = ref(0);
const submitting  = ref(false);

const usesLlm = computed(() => form.value.columns.some(c => c.kind === 'llm-text'));
const errors  = computed(() => (yamlMode.value ? [] : builderErrors(form.value)));
const config  = computed<DataDesignerConfig>(() => (yamlMode.value ? yamlConfig.value : buildConfig(form.value)));
const canRun  = computed(() => !errors.value.length && !!config.value?.columns?.length);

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

function applyTemplate(id: string) {
  const t = DD_TEMPLATES.find(x => x.id === id);
  if (!t) return;
  if (form.value.columns.length && template.value !== id && !confirm('Replace the current columns with this template?')) return;
  template.value = id;
  form.value.columns = JSON.parse(JSON.stringify(t.columns));
  if (!jobName.value) jobName.value = `${ t.id }-${ Date.now().toString(36) }`;
}

async function openCreate() {
  actionError.value = null;
  view.value = 'create';
  jobName.value = '';
  numRecords.value = 50;
  template.value = '';
  yamlMode.value = false;
  form.value = { model: null, temperature: 0.7, maxTokens: 512, columns: [] };
  resetPreview();
  await loadModels();
  // Default to the first model; small CPU models answer fastest
  form.value.model = models.value[0] || null;
  applyTemplate('support-qa');
}

function addColumn(kind: ColumnKind = 'category') {
  const n = form.value.columns.length + 1;
  form.value.columns.push({ name: `column_${ n }`, kind });
}

function moveColumn(i: number, delta: number) {
  const cols = form.value.columns;
  const j = i + delta;
  if (j < 0 || j >= cols.length) return;
  [cols[i], cols[j]] = [cols[j], cols[i]];
}

function referenceHint(c: BuilderColumn): string {
  const others = form.value.columns.filter(o => o !== c && o.name).map(o => (o.kind === 'person' ? `{{ ${ o.name }.first_name }}` : `{{ ${ o.name } }}`));
  return others.length ? `Reference other columns: ${ others.join(', ') }` : '';
}

function toYaml() {
  yamlConfig.value = JSON.parse(JSON.stringify(buildConfig(form.value)));
  editorKey.value++;
  yamlMode.value = true;
}

function toBuilder() {
  if (!confirm('Discard the YAML edits and go back to the column builder?')) return;
  yamlMode.value = false;
}

async function submit() {
  submitting.value = true;
  actionError.value = null;
  try {
    const job = await dataDesignerJobs(selected.value!, workspace.value).create<DataDesignerJob>({
      ...(jobName.value ? { name: toEntityName(jobName.value) } : {}),
      spec: { num_records: Number(numRecords.value), config: config.value },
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
const previewLogs    = ref<{ level: string; message: string }[]>([]);
const previewError   = ref<string | null>(null);
const previewing     = ref(false);
const previewStarted = ref<number | null>(null);
const now            = ref(Date.now());
let previewAbort: AbortController | null = null;
let ticker: ReturnType<typeof setInterval> | null = null;

const previewCount   = computed(() => Math.min(Number(numRecords.value) || 1, PREVIEW_MAX_RECORDS));
const previewColumns = computed(() => [...new Set(previewRows.value.flatMap(r => Object.keys(r)))]);
const previewWaited  = computed(() => (previewStarted.value ? Math.floor((now.value - previewStarted.value) / 1000) : 0));
const recentLogs     = computed(() => previewLogs.value.slice(-8));

function resetPreview() {
  stopPreview();
  previewRows.value = [];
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
    const out = await previewDataset(selected.value!, workspace.value, config.value, previewCount.value, (level, message) => {
      previewLogs.value.push({ level, message });
    }, previewAbort.signal);
    previewRows.value = out.records;
  } catch (e: any) {
    if (e?.name !== 'AbortError') previewError.value = e?.message || 'Preview failed';
  } finally {
    if (ticker) clearInterval(ticker);
    ticker = null;
    previewStarted.value = null;
    previewing.value = false;
  }
}

function evaluateAgentWithPreview() {
  offerDataset(previewRows.value, 'Data Designer');
  vm.$router.push({ name: `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_AGENTS }`, params: { cluster: vm.$route?.params?.cluster || '_' } });
}

// ── Detail ──────────────────────────────────────────────────────────────────
const current       = ref<DataDesignerJob | null>(null);
const analysis      = ref<DatasetAnalysis | null>(null);
const files         = ref<{ path: string; size?: number; loc: FilesetLocation }[]>([]);
const resultsError  = ref<string | null>(null);
const logs          = ref<JobLogPage['data']>([]);
const logsNext      = ref<string | null>(null);
const logsError     = ref<string | null>(null);
const logsBusy      = ref(false);

const statusPoll = useJobPolling<EvalJobStatus>(
  () => dataDesignerJobs(selected.value!, workspace.value).status<EvalJobStatus>(current.value!.name),
  s => !isTerminalJobStatus(s.status),
);
const jobStatus = computed(() => statusPoll.data.value);

const errorDetail = computed(() => {
  const s = jobStatus.value;
  if (!s || s.status !== 'error') return null;
  const step = s.steps?.find(st => st.status === 'error');
  return step?.status_details?.message || (s.error_details ? JSON.stringify(s.error_details) : null);
});

async function loadLogs(more = false) {
  logsBusy.value = true;
  logsError.value = null;
  try {
    const page = await dataDesignerJobs(selected.value!, workspace.value).logs<JobLogPage>(current.value!.name, more ? logsNext.value || undefined : undefined);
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
  resultsError.value = null;
  try {
    analysis.value = await fetchAnalysis(inst, workspace.value, job.name);
  } catch {
    analysis.value = null;
  }
  try {
    const results = await dataDesignerJobs(inst, workspace.value).results<{ data: JobResult[] }>(job.name);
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

function openDetail(j: DataDesignerJob) {
  current.value = j;
  view.value = 'detail';
  analysis.value = null;
  files.value = [];
  resultsError.value = null;
  logs.value = [];
  logsNext.value = null;
  statusPoll.data.value = null;
  statusPoll.stop();
  statusPoll.start();
  void loadLogs();
  // The list entry has no spec; fetch the job for its config and size
  dataDesignerJobs(selected.value!, workspace.value).get<DataDesignerJob>(j.name).then((full) => {
    if (current.value?.name === j.name) current.value = full;
  }).catch(() => {});
}

function closeDetail() {
  statusPoll.stop();
  current.value = null;
  view.value = 'list';
}

// Once the job settles, pull the profile, the files and the final logs
watch(() => jobStatus.value?.status, (status, prev) => {
  if (!current.value || !isTerminalJobStatus(status)) return;
  if (status === 'completed') void loadResults();
  if (prev) void loadLogs();
});

watch(() => `${ selected.value ? helixInstanceKey(selected.value) : '' }|${ workspace.value }`, () => {
  resetPreview();
  statusPoll.stop();
  current.value = null;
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
        <h1>Synthetic Data</h1>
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
              Generate datasets with NeMo Data Designer: describe the columns, preview a few rows, then run a job.
            </p>
            <div class="toolbar-actions">
              <button
                class="btn role-primary"
                type="button"
                @click="openCreate"
              >
                New dataset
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
            {{ jobPoll.data.value ? `No dataset jobs in workspace ${ workspace }.` : 'Loading jobs…' }}
          </div>
          <table
            v-else
            class="table"
            aria-label="Dataset jobs"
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
                <i class="icon icon-chevron-left" /> Synthetic Data
              </button>
              <h2>New dataset</h2>
            </div>
          </div>

          <div class="panel mb-20">
            <h3>Start from</h3>
            <div class="templates">
              <button
                v-for="t in DD_TEMPLATES"
                :key="t.id"
                type="button"
                :class="['template', { active: template === t.id }]"
                :disabled="yamlMode"
                @click="applyTemplate(t.id)"
              >
                <b>{{ t.label }}</b>
                <span class="text-muted small">{{ t.description }}</span>
              </button>
            </div>
          </div>

          <div class="panel mb-20">
            <div class="form-grid">
              <LabeledInput
                v-model:value="jobName"
                label="Name"
                placeholder="Generated when empty"
              />
              <LabeledInput
                v-model:value="numRecords"
                type="number"
                label="Rows to generate"
                min="1"
              />
            </div>
          </div>

          <div
            v-if="usesLlm && !yamlMode"
            class="panel mb-20"
          >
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
            <div class="form-grid three">
              <div>
                <label class="text-muted">Model for LLM columns</label>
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
              <LabeledInput
                v-model:value.number="form.temperature"
                type="number"
                label="Temperature"
                step="0.1"
              />
              <LabeledInput
                v-model:value.number="form.maxTokens"
                type="number"
                label="Max tokens per value"
              />
            </div>
          </div>

          <div class="panel mb-20">
            <div class="toolbar mb-10">
              <h3>{{ yamlMode ? 'Config (YAML)' : 'Columns' }}</h3>
              <button
                v-if="!yamlMode"
                class="btn btn-sm role-link"
                type="button"
                @click="toYaml"
              >
                Edit as YAML
              </button>
              <button
                v-else
                class="btn btn-sm role-link"
                type="button"
                @click="toBuilder"
              >
                Back to the column builder
              </button>
            </div>

            <template v-if="!yamlMode">
              <div
                v-if="!form.columns.length"
                class="panel-empty"
              >
                No columns yet. Add one below; each column is a field in every generated record.
              </div>
              <div
                v-for="(c, i) in form.columns"
                :key="i"
                class="column-card"
              >
                <div class="column-head">
                  <LabeledInput
                    v-model:value="c.name"
                    label="Column name"
                  />
                  <div>
                    <label class="text-muted">Type</label>
                    <select v-model="c.kind">
                      <option
                        v-for="k in COLUMN_KINDS"
                        :key="k.kind"
                        :value="k.kind"
                      >
                        {{ k.label }}
                      </option>
                    </select>
                  </div>
                  <div class="column-actions">
                    <button
                      class="btn btn-sm role-link"
                      type="button"
                      :disabled="i === 0"
                      aria-label="Move up"
                      @click="moveColumn(i, -1)"
                    >
                      <i class="icon icon-chevron-up" />
                    </button>
                    <button
                      class="btn btn-sm role-link"
                      type="button"
                      :disabled="i === form.columns.length - 1"
                      aria-label="Move down"
                      @click="moveColumn(i, 1)"
                    >
                      <i class="icon icon-chevron-down" />
                    </button>
                    <button
                      class="btn btn-sm role-link"
                      type="button"
                      aria-label="Remove column"
                      @click="form.columns.splice(i, 1)"
                    >
                      <i class="icon icon-trash" />
                    </button>
                  </div>
                </div>

                <LabeledInput
                  v-if="c.kind === 'category'"
                  v-model:value="c.values"
                  label="Values (comma-separated)"
                />
                <div
                  v-else-if="c.kind === 'uniform'"
                  class="form-grid three"
                >
                  <LabeledInput
                    v-model:value.number="c.low"
                    type="number"
                    label="Low"
                  />
                  <LabeledInput
                    v-model:value.number="c.high"
                    type="number"
                    label="High"
                  />
                  <LabeledInput
                    v-model:value.number="c.decimals"
                    type="number"
                    label="Decimal places"
                    placeholder="Any"
                  />
                </div>
                <div v-else-if="c.kind === 'person'">
                  <LabeledInput
                    v-model:value="c.locale"
                    label="Locale"
                    placeholder="en_US"
                  />
                  <div class="text-muted small mt-5">
                    Fields: first_name, last_name, sex, age, birth_date, city, state, country, occupation, education_level, phone_number.
                  </div>
                </div>
                <div
                  v-else-if="c.kind === 'datetime'"
                  class="form-grid"
                >
                  <LabeledInput
                    v-model:value="c.start"
                    label="From"
                    placeholder="2025-01-01"
                  />
                  <LabeledInput
                    v-model:value="c.end"
                    label="To"
                    placeholder="2025-12-31"
                  />
                </div>
                <LabeledInput
                  v-else-if="c.kind === 'expression'"
                  v-model:value="c.expr"
                  label="Expression"
                  placeholder="{{ person.first_name }} {{ person.last_name }}"
                />
                <template v-else-if="c.kind === 'llm-text'">
                  <LabeledInput
                    v-model:value="c.prompt"
                    type="multiline"
                    label="Prompt"
                  />
                  <LabeledInput
                    v-model:value="c.systemPrompt"
                    label="System prompt (optional)"
                    class="mt-10"
                  />
                </template>
                <div
                  v-if="c.kind === 'expression' || c.kind === 'llm-text'"
                  class="text-muted small mt-5"
                >
                  {{ referenceHint(c) }}
                </div>
              </div>

              <div class="add-column">
                <select
                  :value="''"
                  @change="addColumn(($event.target as HTMLSelectElement).value as ColumnKind); ($event.target as HTMLSelectElement).value = ''"
                >
                  <option
                    value=""
                    disabled
                  >
                    + Add column…
                  </option>
                  <option
                    v-for="k in COLUMN_KINDS"
                    :key="k.kind"
                    :value="k.kind"
                  >
                    {{ k.label }}
                  </option>
                </select>
              </div>

              <ul
                v-if="errors.length"
                class="errors text-error small"
              >
                <li
                  v-for="e in errors"
                  :key="e"
                >
                  {{ e }}
                </li>
              </ul>
            </template>
            <YamlEditor
              v-else
              :key="editorKey"
              v-model:value="yamlConfig"
              :as-object="true"
              class="config-editor"
            />
          </div>

          <div class="form-actions mb-20">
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
              :disabled="!canRun"
              @click="runPreview"
            >
              Preview {{ previewCount }} rows
            </button>
            <button
              class="btn role-primary"
              type="button"
              :disabled="!canRun || submitting || !(Number(numRecords) > 0)"
              @click="submit"
            >
              {{ submitting ? 'Creating…' : `Generate ${ numRecords } rows` }}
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
              ><i class="icon icon-spinner icon-spin" /> {{ previewWaited }} s</span>
            </h3>
            <Banner
              v-if="previewError"
              color="error"
            >
              {{ previewError }}
            </Banner>
            <pre
              v-if="previewing && recentLogs.length"
              class="logs mb-10"
            ><template
              v-for="(l, i) in recentLogs"
              :key="i"
            >{{ l.message }}
</template></pre>
            <div
              v-if="previewRows.length && !previewing"
              class="toolbar mb-10"
            >
              <span class="text-muted small">Use these rows as the dataset of an agent evaluation.</span>
              <button
                class="btn btn-sm role-secondary"
                type="button"
                @click="evaluateAgentWithPreview"
              >
                Evaluate an agent with these rows
              </button>
            </div>
            <div
              v-if="previewRows.length"
              class="table-scroll"
            >
              <table
                class="table"
                aria-label="Preview rows"
              >
                <thead>
                  <tr>
                    <th
                      v-for="col in previewColumns"
                      :key="col"
                    >
                      {{ col }}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  <tr
                    v-for="(r, i) in previewRows"
                    :key="i"
                  >
                    <td
                      v-for="col in previewColumns"
                      :key="col"
                      class="cell"
                    >
                      {{ cell(r[col]) }}
                    </td>
                  </tr>
                </tbody>
              </table>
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
                <i class="icon icon-chevron-left" /> Synthetic Data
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
            <h3>
              Dataset profile
              <span
                v-if="analysis"
                class="text-muted small"
              >{{ analysis.num_records }} of {{ analysis.target_num_records }} rows</span>
            </h3>
            <div
              v-if="!analysis?.column_statistics?.length"
              class="panel-empty"
            >
              {{ jobStatus?.status === 'completed' ? 'No profile recorded.' : 'The profile appears when the job completes.' }}
            </div>
            <table
              v-else
              class="table"
              aria-label="Column profile"
            >
              <thead>
                <tr>
                  <th>Column</th>
                  <th>Type</th>
                  <th>Unique</th>
                  <th>Empty</th>
                  <th>Summary</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="s in analysis.column_statistics"
                  :key="s.column_name"
                >
                  <td class="mono">
                    {{ s.column_name }}
                  </td>
                  <td>{{ s.sampler_type || s.column_type }}</td>
                  <td>{{ s.num_unique ?? '—' }}</td>
                  <td>{{ s.num_null ?? '—' }}</td>
                  <td class="small">
                    {{ columnSummary(s) }}
                  </td>
                </tr>
              </tbody>
            </table>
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
              The dataset is in the parquet files. They stay in the job's fileset, so later jobs can use them as a seed.
            </div>
          </div>

          <div
            v-if="current.spec?.job_config?.config"
            class="panel mb-20"
          >
            <h3>Config <span class="text-muted small">{{ current.spec.job_config.num_records }} rows</span></h3>
            <YamlEditor
              :key="current.name"
              :value="current.spec.job_config.config"
              :as-object="true"
              editor-mode="VIEW_CODE"
              class="config-editor"
            />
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
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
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
  &:disabled { cursor: not-allowed; opacity: 0.6; }
}

.form-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;

  &.three { grid-template-columns: 2fr 1fr 1fr; }
}

.column-card {
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 12px;
  margin-bottom: 12px;
}

.column-head {
  display: grid;
  grid-template-columns: 1fr 1fr auto;
  gap: 12px;
  align-items: end;
  margin-bottom: 10px;
}

.column-actions {
  display: flex;
  gap: 4px;
}

.add-column select { max-width: 320px; }

.errors {
  margin: 12px 0 0;
  padding-left: 18px;
}

.form-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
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

.table-scroll { overflow-x: auto; }

.table {
  width: 100%;

  th { text-align: left; }
  td, th { padding: 8px; vertical-align: top; }
  td.cell { max-width: 420px; white-space: pre-wrap; word-break: break-word; font-size: 13px; }
}

.col-name { font-weight: 600; }
.col-actions { text-align: right; white-space: nowrap; }
.mono { font-family: monospace; font-size: 13px; }
.small { font-size: 13px; }
</style>
