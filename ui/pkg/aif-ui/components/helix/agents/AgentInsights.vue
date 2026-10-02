<script lang="ts" setup>
// Preview. Insights: an analyst agent reads this agent's traces in Intake and
// files findings. With analysis on, Helix runs it on a schedule once at least
// 10 new traces have arrived; "Analyze now" starts a run straight away. Only
// agents whose config sends telemetry to Intake produce traces to analyze.
import { ref, computed, watch } from 'vue';
import { Banner }     from '@components/Banner';
import { BadgeState } from '@components/BadgeState';
import type { HelixInstance } from '../../../services/helix/helix-client';
import { listModels, listAll, type HelixModel } from '../../../services/helix/models';
import {
  getAnalysisConfig, enableAnalysis, disableAnalysis, getRunStatus, startAnalysisRun, listInsights, setInsightStatus, deleteInsight,
  type AnalysisConfig, type AnalysisRunStatus, type Insight,
} from '../../../services/helix/insights';
import { FABRIC_FORMAT } from '../../../services/helix/agents';
import { useJobPolling } from '../../../composables/useJobPolling';

const props = defineProps<{ inst: HelixInstance; workspace: string; agent: string; config?: Record<string, any> }>();

const actionError = ref<string | null>(null);
const busy        = ref(false);
const listStatus  = ref<'open' | 'resolved'>('open');

interface State { config: AnalysisConfig | null; run: AnalysisRunStatus | null; insights: Insight[] }

const poll = useJobPolling<State>(
  async() => {
    const [config, run, insights] = await Promise.all([
      getAnalysisConfig(props.inst, props.workspace, props.agent),
      getRunStatus(props.inst, props.workspace, props.agent),
      listInsights(props.inst, props.workspace, props.agent, listStatus.value),
    ]);

    return { config, run, insights };
  },
  s => s.run?.status === 'running',
);
const analysis = computed(() => poll.data.value?.config || null);
const run      = computed(() => poll.data.value?.run || null);
const insights = computed(() => poll.data.value?.insights || []);
const enabled  = computed(() => !!analysis.value?.enabled);

function refresh() {
  poll.stop();
  poll.start();
}

watch(listStatus, refresh);

// ── Analysis settings ───────────────────────────────────────────────────────
const models       = ref<HelixModel[]>([]);
const defaultModel = ref('');
const fastModel    = ref('');
const modelRefs = computed(() => models.value.map(m => `${ m.workspace || props.workspace }/${ m.name }`));

// Telemetry off means no traces, so nothing to analyze. Helix wires a Fabric
// agent's export to Intake unless telemetry.enabled is false.
const sendsTraces = computed(() => {
  return !props.config || props.config.config_format !== FABRIC_FORMAT || props.config.telemetry?.enabled !== false;
});

watch(analysis, (c) => {
  if (c?.default_model && !defaultModel.value) defaultModel.value = c.default_model;
  if (c?.fast_model && !fastModel.value) fastModel.value = c.fast_model;
}, { immediate: true });

async function loadModels() {
  try {
    models.value = await listAll(p => listModels(props.inst, props.workspace, p));
  } catch (e: any) {
    actionError.value = e?.message || 'Failed to list models';
  }
  if (!defaultModel.value) defaultModel.value = props.config?.models?.default?.model || modelRefs.value[0] || '';
  if (!fastModel.value) fastModel.value = defaultModel.value;
}

async function act(fn: () => Promise<unknown>, failure: string) {
  busy.value = true;
  actionError.value = null;
  try {
    await fn();
    refresh();
  } catch (e: any) {
    actionError.value = e?.message || failure;
  } finally {
    busy.value = false;
  }
}

const enable = () => act(() => enableAnalysis(props.inst, props.workspace, props.agent, defaultModel.value, fastModel.value), 'Failed to enable analysis');
const disable = () => act(() => disableAnalysis(props.inst, props.workspace, props.agent), 'Failed to disable analysis');
// A run started by hand leaves the scheduled-run status alone, so say which job it started
const startedJob = ref<string | null>(null);
const analyzeNow = () => act(async() => {
  const res = await startAnalysisRun(props.inst, props.workspace, props.agent, defaultModel.value, fastModel.value);
  startedJob.value = res.job?.name || res.run.id;
}, 'Failed to start the analysis');

const modelsChanged = computed(() => enabled.value && (analysis.value?.default_model !== defaultModel.value || analysis.value?.fast_model !== fastModel.value));

function runColor(status: string | undefined): string {
  switch (status) {
    case 'running': return 'bg-info';
    case 'error':   return 'bg-error';
    default:        return 'bg-success';
  }
}

function formatDate(iso?: string | null): string {
  return iso ? new Date(iso).toLocaleString() : '—';
}

// ── Insights ────────────────────────────────────────────────────────────────
const resolve = (i: Insight) => act(() => setInsightStatus(props.inst, props.workspace, i.id, listStatus.value === 'open' ? 'resolved' : 'open'), `Failed to update ${ i.title }`);

function remove(i: Insight) {
  if (!confirm(`Delete insight "${ i.title }"?`)) return;
  void act(() => deleteInsight(props.inst, props.workspace, i.id), `Failed to delete ${ i.title }`);
}

poll.start();
void loadModels();
</script>

<template>
  <div>
    <Banner color="info">
      Preview. An analyst agent reads this agent's traces and reports recurring problems. On CPU a run can take a long time.
    </Banner>
    <Banner
      v-if="actionError"
      color="error"
    >
      {{ actionError }}
    </Banner>
    <Banner
      v-if="poll.error.value"
      color="error"
    >
      {{ poll.error.value }}
    </Banner>
    <Banner
      v-if="!sendsTraces"
      color="warning"
    >
      This agent's config sends no telemetry, so Intake has no traces of it to analyze. Turn on telemetry to the workspace's Intake first.
    </Banner>

    <div class="panel mb-20">
      <div class="toolbar mb-10">
        <h3>Analysis</h3>
        <BadgeState
          :color="enabled ? 'bg-success' : 'bg-darker'"
          :label="enabled ? 'On' : 'Off'"
        />
      </div>
      <p class="text-muted small">
        With analysis on, Helix analyzes the agent once at least 10 new traces have arrived since the last run.
      </p>
      <div class="form-grid mb-10">
        <div>
          <label class="text-muted">Model</label>
          <select
            v-model="defaultModel"
            aria-label="Analysis model"
          >
            <option
              v-if="defaultModel && !modelRefs.includes(defaultModel)"
              :value="defaultModel"
            >
              {{ defaultModel }}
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
        <div>
          <label class="text-muted">Fast model</label>
          <select
            v-model="fastModel"
            aria-label="Fast analysis model"
          >
            <option
              v-if="fastModel && !modelRefs.includes(fastModel)"
              :value="fastModel"
            >
              {{ fastModel }}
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
      <div class="form-actions mb-10">
        <button
          class="btn role-secondary"
          type="button"
          :disabled="busy || !defaultModel || !fastModel || run?.status === 'running'"
          @click="analyzeNow"
        >
          Analyze now
        </button>
        <button
          v-if="enabled"
          class="btn role-secondary"
          type="button"
          :disabled="busy"
          @click="disable"
        >
          Turn off
        </button>
        <button
          v-if="!enabled || modelsChanged"
          class="btn role-primary"
          type="button"
          :disabled="busy || !defaultModel || !fastModel"
          @click="enable"
        >
          {{ enabled ? 'Save models' : 'Turn on' }}
        </button>
      </div>
      <Banner
        v-if="startedJob"
        color="success"
      >
        Started analysis job {{ startedJob }}. New insights appear below when it finishes.
      </Banner>
      <table
        v-if="run"
        class="table"
        aria-label="Last analysis"
      >
        <tbody>
          <tr>
            <td>Status</td>
            <td>
              <BadgeState
                :color="runColor(run.status)"
                :label="run.status || 'idle'"
              />
            </td>
          </tr>
          <tr>
            <td>Last successful run</td>
            <td>{{ formatDate(run.last_successful_run_at) }}</td>
          </tr>
          <tr>
            <td>Last attempt</td>
            <td>{{ formatDate(run.last_attempted_at) }}</td>
          </tr>
          <tr v-if="run.last_submitted_job">
            <td>Last job</td>
            <td class="mono">
              {{ run.last_submitted_job }}
            </td>
          </tr>
          <tr v-if="run.last_error">
            <td>Last error</td>
            <td class="text-error cell-text">
              {{ run.last_error }}
            </td>
          </tr>
        </tbody>
      </table>
      <div
        v-else-if="poll.data.value"
        class="text-muted small"
      >
        No scheduled analysis has run yet.
      </div>
    </div>

    <div class="panel">
      <div class="toolbar mb-10">
        <h3>Insights</h3>
        <div class="toolbar-actions">
          <select
            v-model="listStatus"
            aria-label="Insight status"
            class="status-select"
          >
            <option value="open">
              Open
            </option>
            <option value="resolved">
              Resolved
            </option>
          </select>
          <button
            class="btn btn-sm role-secondary"
            type="button"
            @click="refresh"
          >
            <i class="icon icon-refresh" /> Refresh
          </button>
        </div>
      </div>
      <div
        v-if="!insights.length"
        class="panel-empty"
      >
        {{ poll.data.value ? `No ${ listStatus } insights.` : 'Loading insights…' }}
      </div>
      <table
        v-else
        class="table"
        aria-label="Insights"
      >
        <thead>
          <tr>
            <th>Insight</th>
            <th>Traces</th>
            <th>Last seen</th>
            <th />
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="i in insights"
            :key="i.id"
          >
            <td class="cell-text">
              <div class="col-name">
                {{ i.title }}
              </div>
              <div class="text-muted small">
                {{ i.description }}
              </div>
            </td>
            <td>{{ i.trace_refs?.length ?? 0 }}</td>
            <td>{{ formatDate(i.last_seen_at || i.created_at) }}</td>
            <td class="col-actions">
              <button
                class="btn btn-sm role-secondary"
                type="button"
                :disabled="busy"
                @click="resolve(i)"
              >
                {{ listStatus === 'open' ? 'Resolve' : 'Reopen' }}
              </button>
              <button
                class="btn btn-sm role-secondary"
                type="button"
                :disabled="busy"
                @click="remove(i)"
              >
                Delete
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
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
.status-select { width: auto; }
</style>
