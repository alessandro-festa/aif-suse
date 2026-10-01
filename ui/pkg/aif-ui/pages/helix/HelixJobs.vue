<script lang="ts" setup>
import { ref, computed, watch, getCurrentInstance } from 'vue';
import { Banner }     from '@components/Banner';
import { BadgeState } from '@components/BadgeState';
import HelixContextBar from '../../components/helix/HelixContextBar.vue';
import { helixInstanceKey, isTerminalJobStatus } from '../../services/helix/helix-client';
import { listAll } from '../../services/helix/models';
import type { JobLogPage } from '../../services/helix/evaluations';
import {
  listPlatformJobs, platformJobs, platformJobLogs, deletePlatformJob, jobSourceLabel, jobStatusColor,
  type PlatformJob,
} from '../../services/helix/system';
import { useHelixInstance } from '../../composables/useHelixInstance';
import { useHelixWorkspace } from '../../composables/useHelixWorkspace';
import { useJobPolling } from '../../composables/useJobPolling';

const vm = getCurrentInstance()!.proxy as any;

const { selected } = useHelixInstance(vm.$store);
const { workspace } = useHelixWorkspace(selected);

const actionError  = ref<string | null>(null);
const sourceFilter = ref('');
const statusFilter = ref('');

function formatDate(iso?: string): string {
  return iso ? new Date(iso).toLocaleString() : '—';
}

// ── List ────────────────────────────────────────────────────────────────────
const jobPoll = useJobPolling<PlatformJob[]>(
  () => listAll(p => listPlatformJobs(selected.value!, workspace.value, p)),
  jobs => jobs.some(j => !isTerminalJobStatus(j.status)),
);

const jobs     = computed(() => jobPoll.data.value || []);
const sources  = computed(() => [...new Set(jobs.value.map(j => j.source))].sort());
const statuses = computed(() => [...new Set(jobs.value.map(j => j.status))].sort());
const visible  = computed(() => jobs.value.filter(j => (!sourceFilter.value || j.source === sourceFilter.value)
  && (!statusFilter.value || j.status === statusFilter.value)));

function refresh() {
  jobPoll.stop();
  jobPoll.start();
}

// ── Detail ──────────────────────────────────────────────────────────────────
const current   = ref<PlatformJob | null>(null);
const logs      = ref<JobLogPage['data']>([]);
const logsNext  = ref<string | null>(null);
const logsError = ref<string | null>(null);
const logsBusy  = ref(false);
const busy      = ref(false);

// Keep the open job in step with the polled list
const live = computed(() => (current.value && jobs.value.find(j => j.name === current.value!.name)) || current.value);

async function open(j: PlatformJob) {
  current.value = j;
  logs.value = [];
  logsNext.value = null;
  await loadLogs();
}

async function loadLogs(more = false) {
  logsBusy.value = true;
  logsError.value = null;
  try {
    const page = await platformJobLogs(selected.value!, workspace.value, current.value!.name, more ? logsNext.value || undefined : undefined);
    logs.value = more ? [...logs.value, ...page.data] : page.data;
    logsNext.value = page.next_page;
  } catch (e: any) {
    logsError.value = e?.message || 'Failed to load logs';
  } finally {
    logsBusy.value = false;
  }
}

async function cancel(j: PlatformJob) {
  if (!confirm(`Cancel job ${ j.name }?`)) return;
  busy.value = true;
  actionError.value = null;
  try {
    await platformJobs(selected.value!, workspace.value).cancel(j.name);
    refresh();
  } catch (e: any) {
    actionError.value = e?.message || `Failed to cancel ${ j.name }`;
  } finally {
    busy.value = false;
  }
}

async function remove(j: PlatformJob) {
  if (!confirm(`Delete job ${ j.name } and its record? Its output fileset is kept.`)) return;
  busy.value = true;
  actionError.value = null;
  try {
    await deletePlatformJob(selected.value!, workspace.value, j.name);
    if (current.value?.name === j.name) current.value = null;
    refresh();
  } catch (e: any) {
    actionError.value = e?.message || `Failed to delete ${ j.name }`;
  } finally {
    busy.value = false;
  }
}

const hasDetails = (o: Record<string, any> | null | undefined) => !!o && Object.keys(o).length > 0;

watch(() => `${ selected.value ? helixInstanceKey(selected.value) : '' }|${ workspace.value }`, () => {
  current.value = null;
  sourceFilter.value = '';
  statusFilter.value = '';
  jobPoll.stop();
  jobPoll.data.value = null;
  if (selected.value) jobPoll.start();
}, { immediate: true });
</script>

<template>
  <main class="main-layout">
    <div class="outlet">
      <header class="page-header">
        <h1>Jobs</h1>
      </header>

      <HelixContextBar>
        <Banner
          v-if="actionError"
          color="error"
        >
          {{ actionError }}
        </Banner>

        <!-- ── Detail ───────────────────────────────────────────────────── -->
        <template v-if="live">
          <div class="toolbar mb-10">
            <button
              class="btn role-link"
              type="button"
              @click="current = null"
            >
              <i class="icon icon-chevron-left" /> All jobs
            </button>
            <div class="toolbar-actions">
              <button
                v-if="!isTerminalJobStatus(live.status)"
                class="btn role-secondary"
                type="button"
                :disabled="busy"
                @click="cancel(live)"
              >
                Cancel
              </button>
              <button
                v-else
                class="btn role-secondary"
                type="button"
                :disabled="busy"
                @click="remove(live)"
              >
                Delete
              </button>
            </div>
          </div>

          <div class="panel mb-20">
            <h3 class="mono">
              {{ live.workspace }}/{{ live.name }}
            </h3>
            <dl class="facts">
              <dt>Status</dt>
              <dd>
                <BadgeState
                  :color="jobStatusColor(live.status)"
                  :label="live.status"
                />
              </dd>
              <dt>Source</dt><dd>{{ jobSourceLabel(live.source) }} <span class="text-muted mono">({{ live.source }})</span></dd>
              <dt>Created</dt><dd>{{ formatDate(live.created_at) }}</dd>
              <dt>Updated</dt><dd>{{ formatDate(live.updated_at) }}</dd>
            </dl>
            <p
              v-if="live.status === 'error' || live.status === 'cancelled'"
              class="text-muted small mt-10"
            >
              Helix stops tracking a failed or cancelled job, but a pod that is stuck (for example pulling an image) can keep retrying.
              If so, delete its <span class="mono">platform-job-step-*</span> Job in the Helix namespace.
            </p>
          </div>

          <div
            v-if="hasDetails(live.error_details)"
            class="panel mb-20"
          >
            <h3>Error</h3>
            <pre class="json">{{ JSON.stringify(live.error_details, null, 2) }}</pre>
          </div>

          <div
            v-if="hasDetails(live.status_details)"
            class="panel mb-20"
          >
            <h3>Status details</h3>
            <pre class="json">{{ JSON.stringify(live.status_details, null, 2) }}</pre>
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

        <!-- ── List ─────────────────────────────────────────────────────── -->
        <template v-else>
          <div class="toolbar mb-10">
            <p class="text-muted">
              Every job in {{ workspace }}, whichever capability started it.
            </p>
            <button
              class="btn role-secondary"
              type="button"
              @click="refresh"
            >
              <i class="icon icon-refresh" /> Refresh
            </button>
          </div>

          <div class="filters mb-10">
            <div>
              <label class="text-muted">Source</label>
              <select v-model="sourceFilter">
                <option value="">
                  All sources
                </option>
                <option
                  v-for="s in sources"
                  :key="s"
                  :value="s"
                >
                  {{ jobSourceLabel(s) }}
                </option>
              </select>
            </div>
            <div>
              <label class="text-muted">Status</label>
              <select v-model="statusFilter">
                <option value="">
                  All statuses
                </option>
                <option
                  v-for="s in statuses"
                  :key="s"
                  :value="s"
                >
                  {{ s }}
                </option>
              </select>
            </div>
          </div>

          <Banner
            v-if="jobPoll.error.value"
            color="error"
          >
            {{ jobPoll.error.value }}
          </Banner>
          <div
            v-else-if="!visible.length"
            class="panel-empty"
          >
            {{ jobPoll.data.value === null ? 'Loading jobs…' : 'No jobs.' }}
          </div>
          <table
            v-else
            class="table"
            aria-label="Jobs"
          >
            <thead>
              <tr>
                <th>Name</th>
                <th>Source</th>
                <th>Status</th>
                <th>Created</th>
                <th>Updated</th>
                <th />
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="j in visible"
                :key="j.id || j.name"
              >
                <td class="col-name mono">
                  <a
                    href="#"
                    @click.prevent="open(j)"
                  >{{ j.name }}</a>
                </td>
                <td>{{ jobSourceLabel(j.source) }}</td>
                <td>
                  <BadgeState
                    :color="jobStatusColor(j.status)"
                    :label="j.status"
                  />
                </td>
                <td>{{ formatDate(j.created_at) }}</td>
                <td>{{ formatDate(j.updated_at) }}</td>
                <td class="col-actions">
                  <button
                    v-if="!isTerminalJobStatus(j.status)"
                    class="btn btn-sm role-secondary"
                    type="button"
                    :disabled="busy"
                    @click="cancel(j)"
                  >
                    Cancel
                  </button>
                  <button
                    v-else
                    class="btn btn-sm role-secondary"
                    type="button"
                    :disabled="busy"
                    @click="remove(j)"
                  >
                    Delete
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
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
}

.filters {
  display: flex;
  gap: 16px;

  > div { min-width: 200px; }
  label { margin: 0; }
}

.panel {
  background: var(--body-bg);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 16px;

  h3 { margin: 0 0 12px; font-size: 15px; font-weight: 600; }
}

.facts {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 6px 16px;
  margin: 0;

  dt { color: var(--muted); }
  dd { margin: 0; }
}

.json, .logs {
  max-height: 360px;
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
