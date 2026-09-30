<script lang="ts" setup>
import { ref, computed, watch, getCurrentInstance } from 'vue';
import { Banner }       from '@components/Banner';
import { BadgeState }   from '@components/BadgeState';
import { LabeledInput } from '@components/Form/LabeledInput';
import HelixContextBar from '../../components/helix/HelixContextBar.vue';
import { helixInstanceKey } from '../../services/helix/helix-client';
import { listAll } from '../../services/helix/models';
import {
  listTraces, getTrace, listSpans, traceTotals, spanTree,
  type Trace, type Span, type TraceMetricPoint,
} from '../../services/helix/intake';
import { useHelixInstance } from '../../composables/useHelixInstance';
import { useHelixWorkspace } from '../../composables/useHelixWorkspace';

const vm = getCurrentInstance()!.proxy as any;

const { selected } = useHelixInstance(vm.$store);
const { workspace } = useHelixWorkspace(selected);

const PAGE_SIZE = 25;

const totals      = ref<TraceMetricPoint | null>(null);
const traces      = ref<Trace[]>([]);
const total       = ref(0);
const page        = ref(1);
const agentFilter = ref('');
const loading     = ref(false);
const error       = ref<string | null>(null);

function statusColor(status: string | undefined): string {
  switch (status) {
    case 'ok':
    case 'success':
    case 'completed': return 'bg-success';
    case 'error':
    case 'failed':    return 'bg-error';
    default:          return 'bg-info';
  }
}

function formatDate(iso?: string): string {
  return iso ? new Date(iso).toLocaleString() : '—';
}

function formatMs(ms?: number | null): string {
  if (ms === undefined || ms === null) return '—';

  return ms >= 1000 ? `${ (ms / 1000).toFixed(1) } s` : `${ Math.round(ms) } ms`;
}

function spanMs(s: Span): number | null {
  return s.started_at && s.ended_at ? new Date(s.ended_at).getTime() - new Date(s.started_at).getTime() : null;
}

function truncate(s: string | undefined, n = 120): string {
  if (!s) return '—';

  return s.length > n ? `${ s.slice(0, n) }…` : s;
}

const pages = computed(() => Math.max(1, Math.ceil(total.value / PAGE_SIZE)));

async function load() {
  const inst = selected.value;
  traces.value = [];
  totals.value = null;
  if (!inst) return;
  loading.value = true;
  error.value = null;
  try {
    const filter: Record<string, string> = {};
    if (agentFilter.value.trim()) filter.agent_name = agentFilter.value.trim();
    const [res, t] = await Promise.all([
      listTraces(inst, workspace.value, {
        page: page.value, pageSize: PAGE_SIZE, sort: '-started_at', filter,
      }),
      traceTotals(inst, workspace.value).catch(() => null),
    ]);
    traces.value = res.data || [];
    total.value = res.pagination?.total_results ?? traces.value.length;
    totals.value = t;
  } catch (e: any) {
    error.value = e?.message || 'Failed to list traces';
  } finally {
    loading.value = false;
  }
}

function applyFilter() {
  page.value = 1;
  void load();
}

function goPage(p: number) {
  page.value = p;
  void load();
}

// ── Trace detail ────────────────────────────────────────────────────────────
const current     = ref<Trace | null>(null);
const spans       = ref<Span[]>([]);
const openSpan    = ref<string | null>(null);
const detailError = ref<string | null>(null);
const detailBusy  = ref(false);

const tree = computed(() => spanTree(spans.value));

async function openTrace(t: Trace) {
  current.value = t;
  spans.value = [];
  openSpan.value = null;
  detailError.value = null;
  detailBusy.value = true;
  const inst = selected.value!;
  try {
    const [full, all] = await Promise.all([
      getTrace(inst, workspace.value, t.id),
      listAll(p => listSpans(inst, workspace.value, { ...p, filter: { trace_id: t.id } })),
    ]);
    if (current.value?.id !== t.id) return;
    current.value = full;
    spans.value = all;
  } catch (e: any) {
    detailError.value = e?.message || 'Failed to load the trace';
  } finally {
    detailBusy.value = false;
  }
}

watch(() => `${ selected.value ? helixInstanceKey(selected.value) : '' }|${ workspace.value }`, () => {
  current.value = null;
  page.value = 1;
  void load();
}, { immediate: true });
</script>

<template>
  <main class="main-layout">
    <div class="outlet">
      <header class="page-header">
        <h1>Observability</h1>
      </header>

      <HelixContextBar>
        <div class="toolbar mb-10">
          <p class="text-muted">
            Traces and spans collected by Helix Intake.
          </p>
          <div class="toolbar-actions">
            <LabeledInput
              v-model:value="agentFilter"
              label="Agent"
              placeholder="Filter by agent name"
              class="filter"
              @keyup.enter="applyFilter"
            />
            <button
              class="btn role-secondary"
              type="button"
              :disabled="loading"
              @click="applyFilter"
            >
              <i :class="['icon', loading ? 'icon-spinner icon-spin' : 'icon-refresh']" /> Refresh
            </button>
          </div>
        </div>

        <div
          v-if="totals"
          class="stats mb-20"
        >
          <div class="stat">
            <div class="value">
              {{ totals.run_count }}
            </div>
            <div class="text-muted small">
              Runs
            </div>
          </div>
          <div class="stat">
            <div class="value">
              {{ totals.failed_run_count }}
            </div>
            <div class="text-muted small">
              Failed
            </div>
          </div>
          <div class="stat">
            <div class="value">
              {{ totals.total_tokens?.sum ?? 0 }}
            </div>
            <div class="text-muted small">
              Tokens
            </div>
          </div>
          <div class="stat">
            <div class="value">
              {{ formatMs(totals.latency_ms?.p50 ?? totals.latency_ms?.mean) }}
            </div>
            <div class="text-muted small">
              Latency (p50)
            </div>
          </div>
        </div>

        <Banner
          v-if="error"
          color="error"
        >
          {{ error }}
        </Banner>
        <div
          v-else-if="!traces.length"
          class="panel-empty column"
        >
          <template v-if="loading">
            Loading traces…
          </template>
          <template v-else>
            <div>No traces in workspace {{ workspace }}{{ agentFilter ? ` for agent ${ agentFilter }` : '' }}.</div>
            <div class="small">
              Intake only stores what is sent to it: agents export OpenTelemetry spans to
              <span class="mono">/apis/intake/v2/workspaces/{{ workspace }}/ingest/otlp/v1/traces</span>,
              and applications can post chat completions to
              <span class="mono">…/ingest/chat-completions</span>.
            </div>
          </template>
        </div>
        <template v-else>
          <table
            class="table mb-10"
            aria-label="Traces"
          >
            <thead>
              <tr>
                <th>Name</th>
                <th>Agent</th>
                <th>Status</th>
                <th>Input</th>
                <th>Spans</th>
                <th>Tokens</th>
                <th>Duration</th>
                <th>Started</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="t in traces"
                :key="t.id"
                :class="{ selected: current?.id === t.id }"
              >
                <td class="col-name">
                  <a
                    href="#"
                    @click.prevent="openTrace(t)"
                  >{{ t.name || t.id }}</a>
                </td>
                <td>{{ t.agent_name || '—' }}</td>
                <td>
                  <BadgeState
                    :color="statusColor(t.status)"
                    :label="t.status || 'unknown'"
                  />
                </td>
                <td class="small">
                  {{ truncate(t.input, 80) }}
                </td>
                <td>
                  {{ t.span_count ?? '—' }}
                  <span
                    v-if="t.error_count"
                    class="text-error"
                  >({{ t.error_count }} errors)</span>
                </td>
                <td>{{ t.total_tokens ?? '—' }}</td>
                <td>{{ formatMs(t.duration_ms) }}</td>
                <td>{{ formatDate(t.started_at) }}</td>
              </tr>
            </tbody>
          </table>
          <div
            v-if="pages > 1"
            class="pager mb-20"
          >
            <button
              class="btn btn-sm role-secondary"
              type="button"
              :disabled="page <= 1 || loading"
              @click="goPage(page - 1)"
            >
              Previous
            </button>
            <span class="text-muted small">Page {{ page }} of {{ pages }}</span>
            <button
              class="btn btn-sm role-secondary"
              type="button"
              :disabled="page >= pages || loading"
              @click="goPage(page + 1)"
            >
              Next
            </button>
          </div>
        </template>

        <!-- ── Trace detail ─────────────────────────────────────────────── -->
        <div
          v-if="current"
          class="panel"
        >
          <div class="toolbar mb-10">
            <h3>{{ current.name || current.id }}</h3>
            <button
              class="btn btn-sm role-link"
              type="button"
              @click="current = null"
            >
              Close
            </button>
          </div>
          <div class="text-muted small mb-10">
            <span class="mono">{{ current.id }}</span>
            <template v-if="current.session_id">
              · session <span class="mono">{{ current.session_id }}</span>
            </template>
            <template v-if="current.models?.length">
              · {{ current.models.join(', ') }}
            </template>
          </div>

          <Banner
            v-if="detailError"
            color="error"
          >
            {{ detailError }}
          </Banner>

          <div class="io mb-20">
            <div>
              <h4>Input</h4>
              <pre class="text">{{ current.input || '—' }}</pre>
            </div>
            <div>
              <h4>Output</h4>
              <pre class="text">{{ current.output || '—' }}</pre>
            </div>
          </div>

          <h4>Spans</h4>
          <div
            v-if="!tree.length"
            class="panel-empty"
          >
            {{ detailBusy ? 'Loading spans…' : 'No spans recorded.' }}
          </div>
          <table
            v-else
            class="table"
            aria-label="Spans"
          >
            <thead>
              <tr>
                <th>Span</th>
                <th>Kind</th>
                <th>Model / tool</th>
                <th>Status</th>
                <th>Tokens</th>
                <th>Duration</th>
              </tr>
            </thead>
            <tbody>
              <template
                v-for="n in tree"
                :key="n.span.span_id"
              >
                <tr>
                  <td :style="{ paddingLeft: `${ 8 + n.depth * 18 }px` }">
                    <a
                      href="#"
                      @click.prevent="openSpan = openSpan === n.span.span_id ? null : n.span.span_id"
                    >{{ n.span.name || n.span.span_id }}</a>
                  </td>
                  <td>{{ n.span.kind || '—' }}</td>
                  <td class="mono">
                    {{ n.span.model || n.span.tool_name || '—' }}
                  </td>
                  <td>
                    <BadgeState
                      :color="statusColor(n.span.status)"
                      :label="n.span.status || 'unknown'"
                    />
                    <div
                      v-if="n.span.error_message"
                      class="text-error small"
                    >
                      {{ n.span.error_message }}
                    </div>
                  </td>
                  <td>{{ n.span.total_tokens ?? '—' }}</td>
                  <td>{{ formatMs(spanMs(n.span)) }}</td>
                </tr>
                <tr v-if="openSpan === n.span.span_id">
                  <td
                    colspan="6"
                    class="io"
                  >
                    <div>
                      <h4>Input</h4>
                      <pre class="text">{{ n.span.input || '—' }}</pre>
                    </div>
                    <div>
                      <h4>Output</h4>
                      <pre class="text">{{ n.span.output || '—' }}</pre>
                    </div>
                  </td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>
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
  align-items: center;
  gap: 8px;
  flex-shrink: 0;

  .filter { width: 240px; }
}

.stats {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 12px;
}

.stat {
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 12px 16px;

  .value { font-size: 20px; font-weight: 600; }
}

.panel {
  background: var(--body-bg);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 16px;

  h3 { margin: 0; font-size: 15px; font-weight: 600; }
  h4 { margin: 12px 0 8px; font-size: 14px; font-weight: 600; }
}

.io {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}

pre.text {
  max-height: 240px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 12px;
  margin: 0;
}

.pager {
  display: flex;
  align-items: center;
  gap: 12px;
}

.panel-empty {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--muted);
  font-size: 14px;
  padding: 20px 0;

  &.column { flex-direction: column; align-items: flex-start; }
}

.table {
  width: 100%;

  th { text-align: left; }
  td, th { padding: 8px; vertical-align: top; }
  tr.selected td { background: var(--accent-btn); }
}

.col-name { font-weight: 600; }
.mono { font-family: monospace; font-size: 13px; }
.small { font-size: 13px; }
</style>
