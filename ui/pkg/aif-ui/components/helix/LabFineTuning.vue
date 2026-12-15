<script lang="ts" setup>
// LAB ONLY: CPU LoRA fine-tuning (no GPU in the kind lab). A training Job
// trains, converts to GGUF and stores the model in a Helix fileset with its
// training.json and dataset; llama.cpp serves it. Finished runs are read from
// their filesets, so their details outlive the Job.
import { ref, reactive, computed, watch, onBeforeUnmount, getCurrentInstance } from 'vue';
import { Banner } from '@components/Banner';
import { BadgeState } from '@components/BadgeState';
import { PRODUCT, PAGE_TYPES } from '../../config/suseai';
import { helixFetch, helixRawFetch, type HelixInstance } from '../../services/helix/helix-client';
import { listAll, toEntityName } from '../../services/helix/models';
import { listFilesets } from '../../services/helix/system';
import {
  SAMPLE_DATASET, labFtProblem, startLabFt, listLabFt, labFtLog, parseLabFtLog, deleteLabFt, filesetFileUrl,
  mergeLabRuns, parseExamples, lossPoints, formatDuration, formatBytes,
  type LabFtForm, type LabFtProgress, type LabFtEntry, type TrainingMeta, type TrainingExample,
} from '../../services/helix/lab-finetune';
import {
  createModelDeployment, getDeployment, getDeploymentConfig, ensureServedProvider, type DeploymentForm, type ModelDeployment,
} from '../../services/helix/deployments';

const props = defineProps<{ inst: HelixInstance; workspace: string }>();
const vm = getCurrentInstance()!.proxy as any;
const cluster = (vm.$route?.params?.cluster as string) || '_';

// ── New run ─────────────────────────────────────────────────────────────────
const showForm = ref(false);
const form = reactive<LabFtForm>({ name: '', baseModel: 'Qwen/Qwen2.5-0.5B-Instruct', dataset: SAMPLE_DATASET, steps: 60, lr: 0.0002 });
const problem = computed(() => labFtProblem(form));
const starting = ref(false);
const error = ref('');

async function start() {
  if (problem.value) return;
  starting.value = true;
  error.value = '';
  try {
    await startLabFt(props.inst, props.workspace, form);
    showForm.value = false;
    openName.value = form.name;
    form.name = '';
    await refresh();
  } catch (e: any) {
    error.value = e?.message || String(e);
  } finally {
    starting.value = false;
  }
}

// ── Runs ────────────────────────────────────────────────────────────────────
const entries = ref<LabFtEntry[]>([]);
const progress = ref<Record<string, LabFtProgress>>({});
const deployments = ref<Record<string, ModelDeployment | null>>({});
let timer: ReturnType<typeof setTimeout> | undefined;

const fsPath = (fs: string, file: string) => `/apis/files/v2/workspaces/${ encodeURIComponent(props.workspace) }/filesets/${ encodeURIComponent(fs) }/-/${ file }`;
const depName = (name: string) => `${ toEntityName(name) }-deployment`;

async function refresh() {
  clearTimeout(timer);
  try {
    const [jobs, filesets] = await Promise.all([
      listLabFt(props.inst).catch(() => []),
      listAll(p => listFilesets(props.inst, props.workspace, p)).catch(() => []),
    ]);
    entries.value = mergeLabRuns(jobs, filesets as any);
    await Promise.all(entries.value.map(async e => {
      if (e.job && (e.job.status === 'running' || !progress.value[e.name])) {
        progress.value = { ...progress.value, [e.name]: parseLabFtLog(await labFtLog(props.inst, e.job.job).catch(() => ''), e.job.status) };
      }
      deployments.value = { ...deployments.value, [e.name]: await getDeployment(props.inst, props.workspace, depName(e.name)).catch(() => null) };
    }));
  } catch (e: any) {
    error.value = e?.message || String(e);
  }
  if (entries.value.some(e => e.job?.status === 'running') || Object.keys(deploying.value).length) timer = setTimeout(refresh, 5000);
}

type State = 'training' | 'failed' | 'ready' | 'deployed';
function stateOf(e: LabFtEntry): State {
  if (deployments.value[e.name]?.status === 'READY') return 'deployed';
  if (e.job?.status === 'failed') return 'failed';
  if (e.job?.status === 'running') return 'training';

  return 'ready';
}
const stateLabel = (e: LabFtEntry) => {
  const s = stateOf(e);
  const p = progress.value[e.name];
  if (s === 'training') return p?.phase === 'training' && p.step ? `Training ${ p.step }/${ p.steps }` : PHASES[p?.phase || 'pending'];

  return { failed: 'Failed', ready: 'Trained', deployed: 'Serving' }[s];
};
const stateColor = (e: LabFtEntry) => ({
  training: 'bg-info', failed: 'bg-error', ready: 'bg-success', deployed: 'bg-success',
}[stateOf(e)]);
const PHASES: Record<LabFtProgress['phase'], string> = {
  pending: 'Starting', loading: 'Downloading', training: 'Training', merging: 'Merging', converting: 'Converting', uploading: 'Uploading', done: 'Trained', failed: 'Failed',
};

// ── Detail ──────────────────────────────────────────────────────────────────
const openName = ref('');
const meta = ref<Record<string, TrainingMeta | null>>({});
const examples = ref<Record<string, TrainingExample[]>>({});

async function toggle(e: LabFtEntry) {
  openName.value = openName.value === e.name ? '' : e.name;
  if (openName.value && e.fileset && meta.value[e.name] === undefined) {
    meta.value = { ...meta.value, [e.name]: await helixFetch<TrainingMeta>(props.inst, fsPath(e.name, 'training.json')).catch(() => null) };
    const jsonl = await helixRawFetch(props.inst, fsPath(e.name, 'train.jsonl')).then(r => r.text()).catch(() => '');
    examples.value = { ...examples.value, [e.name]: parseExamples(jsonl, 3) };
  }
}
const losses = (e: LabFtEntry) => meta.value[e.name]?.losses || progress.value[e.name]?.losses || [];
const lossRange = (e: LabFtEntry) => {
  const l = losses(e);

  return l.length ? `${ l[0] } → ${ l[l.length - 1] }` : '—';
};

// ── Serve with llama.cpp ────────────────────────────────────────────────────
const deploying = ref<Record<string, string>>({});

async function deploy(e: LabFtEntry) {
  const name = toEntityName(e.name);
  deploying.value = { ...deploying.value, [e.name]: 'Creating…' };
  try {
    const f: DeploymentForm = {
      name, source: 'fileset', repoId: '', tokenSecret: '', reference: '', githubRepo: '', githubRevision: '', githubPath: '',
      model: '', ggufFile: '', engine: 'llamacpp', imageName: '', imageTag: '', gpu: 0, diskSize: '', loraEnabled: false,
      modelUrl: filesetFileUrl(props.inst, props.workspace, e.name, 'model.gguf'),
    };
    let d = await createModelDeployment(props.inst, props.workspace, f).catch(async(err: any) => {
      if (err?.status === 409) return getDeployment(props.inst, props.workspace, depName(e.name));
      throw err;
    });
    for (let i = 0; i < 60 && d.status !== 'READY'; i++) {
      if (d.status === 'ERROR') throw new Error(d.status_message || 'The deployment failed.');
      deploying.value = { ...deploying.value, [e.name]: `${ (d.status || 'pending').toLowerCase() }…` };
      await new Promise(ok => setTimeout(ok, 5000));
      d = await getDeployment(props.inst, props.workspace, d.name);
    }
    // The server lists the model only once the GGUF is downloaded and loaded
    deploying.value = { ...deploying.value, [e.name]: 'registering…' };
    await new Promise(ok => setTimeout(ok, 10000));
    await ensureServedProvider(props.inst, props.workspace, d, await getDeploymentConfig(props.inst, props.workspace, d.config));
    deployments.value = { ...deployments.value, [e.name]: d };
  } catch (err: any) {
    error.value = err?.message || String(err);
  } finally {
    const { [e.name]: _, ...rest } = deploying.value;
    deploying.value = rest;
  }
}

async function removeJob(e: LabFtEntry) {
  if (!e.job || !window.confirm(`Delete the training job? The trained model (fileset ${ e.name }) is kept.`)) return;
  await deleteLabFt(props.inst, e.job.job).catch((err: any) => (error.value = err?.message || String(err)));
  await refresh();
}

const playground = (name: string) => ({ name: `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_PLAYGROUND }`, params: { cluster }, query: { model: toEntityName(name) } });

watch(() => [props.inst, props.workspace], () => void refresh(), { immediate: true });
onBeforeUnmount(() => clearTimeout(timer));
</script>

<template>
  <section class="lab-ft mb-20">
    <div class="head">
      <div>
        <h3>CPU fine-tuning <span class="tag">lab</span></h3>
        <span class="text-muted small">LoRA on CPU → GGUF in a Helix fileset → served by llama.cpp. For small models (≤ 1.5B).</span>
      </div>
      <button
        class="btn btn-sm role-primary"
        @click="showForm = !showForm"
      >
        {{ showForm ? 'Cancel' : 'New fine-tune' }}
      </button>
    </div>

    <div
      v-if="showForm"
      class="form"
    >
      <div class="grid">
        <label>Name<input
          v-model="form.name"
          placeholder="qwen05-geeko-2"
        ></label>
        <label>Base model<input v-model="form.baseModel"></label>
        <label>Steps<input
          v-model.number="form.steps"
          type="number"
        ></label>
        <label>Learning rate<input
          v-model.number="form.lr"
          type="number"
          step="0.0001"
        ></label>
      </div>
      <label class="dataset">
        Examples (one JSON per line: <code>messages</code>, or <code>prompt</code> + <code>completion</code>). The sample teaches a new identity.
        <textarea
          v-model="form.dataset"
          rows="5"
        />
      </label>
      <div class="form-foot">
        <span
          v-if="problem"
          class="text-muted small"
        >{{ problem }}</span>
        <button
          class="btn role-primary"
          :disabled="!!problem || starting"
          @click="start"
        >
          Start training
        </button>
      </div>
    </div>

    <Banner
      v-if="error"
      color="error"
    >
      {{ error }}
    </Banner>

    <p
      v-if="!entries.length && !showForm"
      class="text-muted"
    >
      No fine-tunes yet.
    </p>
    <table
      v-else-if="entries.length"
      class="table runs"
    >
      <thead>
        <tr><th>Model</th><th>Base</th><th>State</th><th>Loss</th><th /></tr>
      </thead>
      <tbody>
        <template
          v-for="e in entries"
          :key="e.name"
        >
          <tr
            class="clickable"
            @click="toggle(e)"
          >
            <td>
              <i :class="['icon', openName === e.name ? 'icon-chevron-down' : 'icon-chevron-right']" />
              <span class="mono">{{ e.name }}</span>
            </td>
            <td class="text-muted">
              {{ e.job?.base || (e.fileset?.description || '').replace(/^LoRA fine-tune of /, '').replace(/ \(.*$/, '') }}
            </td>
            <td>
              <BadgeState
                :color="stateColor(e)"
                :label="stateLabel(e)"
              />
            </td>
            <td class="mono">
              {{ lossRange(e) }}
            </td>
            <td
              class="actions"
              @click.stop
            >
              <router-link
                v-if="stateOf(e) === 'deployed'"
                :to="playground(e.name)"
              >
                Chat
              </router-link>
              <span
                v-else-if="deploying[e.name]"
                class="text-muted small"
              ><i class="icon icon-spinner icon-spin" /> {{ deploying[e.name] }}</span>
              <a
                v-else-if="stateOf(e) === 'ready' && e.fileset"
                href="#"
                @click.prevent="deploy(e)"
              >Deploy</a>
            </td>
          </tr>
          <tr
            v-if="openName === e.name"
            class="detail-row"
          >
            <td colspan="5">
              <div class="detail">
                <div class="facts">
                  <h5>Training</h5>
                  <dl>
                    <dt>Base model</dt><dd>{{ meta[e.name]?.base_model || e.job?.base || '—' }}</dd>
                    <dt>Examples</dt><dd>{{ meta[e.name]?.examples ?? '—' }}</dd>
                    <dt>Steps · batch</dt><dd>{{ meta[e.name]?.steps ?? e.job?.steps ?? '—' }} · {{ meta[e.name]?.batch ?? '—' }}</dd>
                    <dt>Learning rate</dt><dd>{{ meta[e.name]?.lr ?? '—' }}</dd>
                    <dt>LoRA rank</dt><dd>{{ meta[e.name]?.lora_r ?? '—' }}</dd>
                    <dt>Training time</dt><dd>{{ formatDuration(meta[e.name]?.train_seconds) }}</dd>
                  </dl>
                </div>
                <div class="curve">
                  <h5>Loss</h5>
                  <svg
                    v-if="losses(e).length > 1"
                    viewBox="-4 -4 228 88"
                    preserveAspectRatio="none"
                  >
                    <polyline
                      :points="lossPoints(losses(e), 220, 80)"
                      fill="none"
                      stroke="var(--primary)"
                      stroke-width="2"
                    />
                  </svg>
                  <p
                    v-else
                    class="text-muted"
                  >
                    No data yet.
                  </p>
                  <div class="text-muted small">
                    {{ lossRange(e) }}<template v-if="losses(e).length"> · min {{ Math.min(...losses(e)) }}</template>
                  </div>
                </div>
                <div class="facts">
                  <h5>Result</h5>
                  <dl>
                    <dt>Fileset</dt><dd class="mono">{{ e.fileset ? `${ workspace }/${ e.name }` : 'not yet' }}</dd>
                    <dt>Model file</dt><dd>{{ e.fileset ? `model.gguf · ${ meta[e.name]?.gguf_type || 'q8_0' } · ${ formatBytes(meta[e.name]?.gguf_bytes) }` : '—' }}</dd>
                    <dt>Serving</dt>
                    <dd>
                      <template v-if="deployments[e.name]">
                        {{ deployments[e.name]?.status?.toLowerCase() }} as <span class="mono">{{ workspace }}/{{ e.name }}</span> (llama.cpp)
                      </template>
                      <template v-else>
                        no
                      </template>
                    </dd>
                  </dl>
                  <a
                    v-if="e.job"
                    href="#"
                    class="small"
                    @click.prevent="removeJob(e)"
                  >Delete training job</a>
                </div>
              </div>
              <div
                v-if="(examples[e.name] || []).length"
                class="examples"
              >
                <h5>Examples it learned from</h5>
                <div
                  v-for="(x, i) in examples[e.name]"
                  :key="i"
                  class="example"
                >
                  <span class="q">{{ x.prompt }}</span> → <span class="a">{{ x.answer }}</span>
                </div>
              </div>
              <div
                v-if="progress[e.name]?.error"
                class="text-error small"
              >
                {{ progress[e.name].error }}
              </div>
            </td>
          </tr>
        </template>
      </tbody>
    </table>
  </section>
</template>

<style lang="scss" scoped>
.lab-ft { border: 1px dashed var(--border); padding: 12px 16px; border-radius: 4px; }
.head { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 10px; h3 { margin: 0; } }
.tag { font-size: 0.65em; padding: 1px 6px; border-radius: 8px; background: var(--warning-banner-bg, #fff3cd); vertical-align: middle; }
.small { font-size: 0.85em; }
.mono { font-family: monospace; }
.form { margin: 8px 0 12px; }
.grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; label { display: flex; flex-direction: column; } }
.dataset { display: block; margin-top: 10px; textarea { width: 100%; font-family: monospace; font-size: 0.85em; } }
.form-foot { display: flex; justify-content: flex-end; align-items: center; gap: 12px; margin-top: 8px; }
.runs .clickable { cursor: pointer; }
.actions { white-space: nowrap; text-align: right; }
.detail-row td { padding-top: 0; }
.detail { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 24px; padding: 10px 14px; border-left: 3px solid var(--primary); background: var(--box-bg); }
h5 { margin: 0 0 6px; text-transform: uppercase; font-size: 0.75em; letter-spacing: 0.05em; color: var(--muted); }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 3px 12px; margin: 0; font-size: 0.9em; }
dt { color: var(--muted); }
.curve svg { width: 100%; height: 80px; }
.examples { padding: 8px 14px; border-left: 3px solid var(--primary); background: var(--box-bg); font-size: 0.85em; .q { font-weight: 600; } .example { margin: 2px 0; } }
</style>
