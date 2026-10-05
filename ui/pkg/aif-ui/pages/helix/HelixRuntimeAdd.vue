<script lang="ts" setup>
// Add runtime: installs the Agentic Runtime Blueprint on a downstream cluster
// and connects it to the central Helix (executor + client certificate). With
// ?connect=<workload> it only connects an existing runtime. Steps the lab still
// does by hand are listed with their commands (docs/nemo-helix-multicluster-lab.md).
import { ref, reactive, computed, watch, getCurrentInstance } from 'vue';
import yaml from 'js-yaml';
import { Banner }     from '@components/Banner';
import Loading        from '@shell/components/Loading';
import HelixContextBar from '../../components/helix/HelixContextBar.vue';
import { PRODUCT, PAGE_TYPES } from '../../config/suseai';
import { listAIWorkloads, createAIWorkload, updateAIWorkload } from '../../utils/operator-api';
import { getBlueprint, blueprintCRName } from '../../utils/blueprint-api';
import { getAllClusters } from '../../services/rancher-apps';
import { fetchClusterFacts, GPU_RESOURCE } from '../../services/helix/capabilities';
import { listAll, listModels, listVirtualModels } from '../../services/helix/models';
import {
  GATEWAY_COMPONENT, RUNTIME_BLUEPRINT, fetchHelixConfig, parseHelixConfig, fetchNodeAddresses, k8sObjectExists,
  runtimeDomain, runtimeAddresses, labAuthException, SANDBOX_CRD_PATH, RUNTIME_CONFIG_REPO_PATH,
} from '../../services/helix/runtimes';
import {
  RUNTIME_BLUEPRINT_VERSION, HELIX_COMPONENT_NAME, DEFAULT_GATEWAY_NODE_PORT,
  buildRuntimeSpec, connectRuntimeValues, manualSteps, runtimeProblem, runtimeWorkloadName, runtimeExecutorName,
  runtimeServiceDomain, routeTarget, type RuntimeForm, type CentralHelix, type ManualStep,
} from '../../services/helix/runtime-install';
import type { AIWorkload } from '../../types/aiworkload-types';
import type { ClusterInfo } from '../../types/rancher-types';
import type { HelixInstance } from '../../services/helix/helix-client';
import { useHelixInstance } from '../../composables/useHelixInstance';
import { useHelixWorkspace } from '../../composables/useHelixWorkspace';

const vm      = getCurrentInstance()!.proxy as any;
const route   = vm.$route;
const cluster = (route?.params?.cluster as string) || '_';
const connectName = (route?.query?.connect as string) || '';
const connectNs   = (route?.query?.namespace as string) || '';

const { selected } = useHelixInstance(vm.$store);
const { workspace } = useHelixWorkspace(selected);

const loading      = ref(true);
const loadError    = ref('');
const clusters     = ref<ClusterInfo[]>([]);
const workloads    = ref<AIWorkload[]>([]);
const blueprintOk  = ref(true);
const routeConfigAvailable = ref(false);
const sandboxCrd   = ref<boolean | null>(null);
const gpus         = ref<number | null>(null);
const centralModels = ref<string[]>([]);
const currentOverride = ref('');

const form = reactive<RuntimeForm>({
  clusterId: (route?.query?.target as string) || '', clusterName: '', engine: 'ollama', model: 'qwen2.5:1.5b',
  route: 'local', centralModel: '', addresses: [], nodePort: DEFAULT_GATEWAY_NODE_PORT, labAuthException: true,
});
const addressesText = ref('');
const externalUrl = ref('');
const kubeContext = ref('');

const connectWorkload = computed(() => workloads.value.find(w => w.metadata.name === connectName && (!connectNs || w.metadata.namespace === connectNs)));

const central = computed<CentralHelix | null>(() => selected.value && {
  workloadName: selected.value.workloadName, workloadNamespace: selected.value.workloadNamespace, externalUrl: externalUrl.value.trim(),
});

// Downstream clusters without a gateway: the candidates for a new runtime.
const candidates = computed(() => {
  const withGateway = new Set(workloads.value.flatMap(w => (w.status?.componentStatuses || [])
    .filter(cs => cs.componentName === GATEWAY_COMPONENT).map(cs => cs.clusterId || 'local')));

  return clusters.value.filter(c => c.ready && c.id !== selected.value?.clusterId && !withGateway.has(c.id));
});

async function load(inst: HelixInstance | null) {
  if (!inst) return;
  loading.value = true;
  loadError.value = '';
  try {
    const [cl, wl, cfg] = await Promise.all([getAllClusters(vm.$store), listAIWorkloads(), fetchHelixConfig(vm.$store, inst).catch(() => '')]);
    clusters.value = cl;
    workloads.value = wl.items || [];
    currentOverride.value = parseHelixConfig(cfg).agents.gatewayUrlOverride || '';
    if (currentOverride.value && !/\.svc(\.cluster\.local)?(:\d+)?$/.test(new URL(currentOverride.value).host)) externalUrl.value = currentOverride.value;
    blueprintOk.value = await getBlueprint(blueprintCRName(RUNTIME_BLUEPRINT, RUNTIME_BLUEPRINT_VERSION)).then(() => true, () => false);
    routeConfigAvailable.value = await k8sObjectExists(vm.$store, 'local', RUNTIME_CONFIG_REPO_PATH);
    const [models, routers] = await Promise.all([
      listAll(p => listModels(inst, workspace.value, p)).catch(() => []),
      listAll(p => listVirtualModels(inst, workspace.value, p)).catch(() => []),
    ]);
    centralModels.value = [...new Set([...routers, ...models].map(m => `${ m.workspace }/${ m.name }`))].sort();
    if (connectWorkload.value) prefillFromWorkload(connectWorkload.value);
  } catch (e: any) {
    loadError.value = e?.message || String(e);
  } finally {
    loading.value = false;
  }
}

function prefillFromWorkload(w: AIWorkload) {
  const cs = (w.status?.componentStatuses || []).find(c => c.componentName === GATEWAY_COMPONENT);
  form.clusterId = cs?.clusterId || w.spec.targetClusters?.[0] || '';
  // The service domain is "<slug>.openshell.localhost": reuse the slug so the executor matches.
  form.clusterName = (runtimeDomain(w) || '').replace(/\.openshell\.localhost$/, '') || clusters.value.find(c => c.id === form.clusterId)?.name || form.clusterId;
  form.addresses = runtimeAddresses(w);
  addressesText.value = form.addresses.join(', ');
  form.labAuthException = labAuthException(w);
  const port = (w.spec.componentValues || []).find(c => c.componentName === GATEWAY_COMPONENT)?.values as any;
  form.nodePort = port?.service?.nodePort || DEFAULT_GATEWAY_NODE_PORT;
  form.route = 'none';
}

// A new target: name, node addresses, GPU facts (engine default) and the Agent Sandbox check.
watch(() => form.clusterId, async(id) => {
  if (!id || connectName) return;
  form.clusterName = clusters.value.find(c => c.id === id)?.name || id;
  sandboxCrd.value = null;
  gpus.value = null;
  const [addrs, facts, crd] = await Promise.all([
    fetchNodeAddresses(vm.$store, id).catch(() => []),
    fetchClusterFacts(vm.$store, id).catch(() => null),
    k8sObjectExists(vm.$store, id, SANDBOX_CRD_PATH),
  ]);
  form.addresses = addrs;
  addressesText.value = addrs.join(', ');
  gpus.value = facts?.gpuAllocatable ?? 0;
  sandboxCrd.value = crd;
  form.engine = (gpus.value || 0) > 0 ? 'vllm' : 'ollama';
  form.model = form.engine === 'vllm' ? 'Qwen/Qwen2.5-7B-Instruct' : 'qwen2.5:1.5b';
});

watch(addressesText, t => {
  form.addresses = t.split(/[\s,]+/).map(s => s.trim()).filter(Boolean);
});

watch(selected, inst => load(inst as HelixInstance | null), { immediate: true });

const problem = computed(() => {
  if (!blueprintOk.value) return 'The Agentic Runtime Blueprint is not installed.';
  if (connectName) return runtimeProblem({ ...form, engine: 'none', route: 'none' }, central.value);

  return runtimeProblem(form, central.value);
});

const workloadName = computed(() => connectName || runtimeWorkloadName(form));
const spec = computed(() => (central.value && !connectName ? buildRuntimeSpec(form, central.value, routeConfigAvailable.value) : null));
const specYaml = computed(() => (spec.value ? yaml.dump({ metadata: { name: workloadName.value, namespace: central.value?.workloadNamespace }, spec: spec.value }, { lineWidth: 120 }) : ''));
const executorYaml = computed(() => yaml.dump(connectRuntimeValues({}, {}, form, workloadName.value, externalUrl.value || undefined).platformConfig.deployments.executors[0], { lineWidth: 120 }));
const steps = computed<ManualStep[]>(() => (central.value ? manualSteps(form, central.value, {
  routeConfigAvailable: routeConfigAvailable.value, sandboxCrdPresent: sandboxCrd.value !== false, kubeContext: kubeContext.value || undefined,
}) : []));

// ── Submit ──────────────────────────────────────────────────────────────────
const phase    = ref<'idle' | 'creating' | 'waiting' | 'connecting' | 'done' | 'failed'>('idle');
const progress = ref('');
const submitError = ref('');

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function waitForGateway(ns: string, name: string): Promise<void> {
  const until = Date.now() + 10 * 60_000;
  while (Date.now() < until) {
    const w = ((await listAIWorkloads()).items || []).find(x => x.metadata.name === name && x.metadata.namespace === ns);
    const cs = (w?.status?.componentStatuses || []).find(c => c.componentName === GATEWAY_COMPONENT);
    const cond = (w?.status?.conditions || []).find((c: any) => c.type === 'Ready') as any;
    progress.value = cs ? `Gateway: ${ cs.phase }${ cs.message ? ` (${ cs.message })` : '' }` : `Workload: ${ cond?.reason || w?.status?.phase || 'Pending' }`;
    if (cs?.phase === 'Running') return;
    if (cs?.phase === 'Failed') throw new Error(cs.message || 'The gateway failed to install.');
    await sleep(5000);
  }
  throw new Error('Timed out waiting for the gateway (10 minutes).');
}

async function connectToHelix(): Promise<void> {
  const inst = selected.value!;
  const centralWl = ((await listAIWorkloads()).items || []).find(w => w.metadata.name === inst.workloadName && w.metadata.namespace === inst.workloadNamespace);
  if (!centralWl) throw new Error(`Central workload ${ inst.workloadNamespace }/${ inst.workloadName } not found.`);
  const bp = await getBlueprint(blueprintCRName(inst.blueprintName, inst.blueprintVersion));
  const defaults = (bp.spec.components || []).find(c => c.chartName === HELIX_COMPONENT_NAME)?.values || {};
  const cv = [...(centralWl.spec.componentValues || [])];
  const idx = cv.findIndex(c => c.componentName === HELIX_COMPONENT_NAME);
  const values = connectRuntimeValues((idx >= 0 ? cv[idx].values : {}) as any, defaults as any, form, workloadName.value, externalUrl.value.trim() || undefined);
  if (idx >= 0) cv[idx] = { ...cv[idx], values };
  else cv.push({ componentName: HELIX_COMPONENT_NAME, values });
  // The operator applies the whole spec, so send it complete.
  await updateAIWorkload(centralWl.metadata.namespace!, centralWl.metadata.name!, { ...centralWl.spec, componentValues: cv });
}

async function submit() {
  if (problem.value || !central.value) return;
  submitError.value = '';
  try {
    if (!connectName) {
      phase.value = 'creating';
      progress.value = 'Creating the runtime workload';
      await createAIWorkload(central.value.workloadNamespace, workloadName.value, spec.value!);
      phase.value = 'waiting';
      await waitForGateway(central.value.workloadNamespace, workloadName.value);
    }
    phase.value = 'connecting';
    progress.value = 'Adding the executor to central Helix (Helix restarts)';
    await connectToHelix();
    phase.value = 'done';
    progress.value = '';
  } catch (e: any) {
    phase.value = 'failed';
    submitError.value = e?.message || String(e);
  }
}

function copy(text: string) {
  void navigator.clipboard?.writeText(text);
}

const runtimesRoute = { name: `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_RUNTIMES }`, params: { cluster } };
const busy = computed(() => ['creating', 'waiting', 'connecting'].includes(phase.value));
</script>

<template>
  <div>
    <h1 class="mb-10">
      {{ connectName ? `Connect ${ connectName } to Helix` : 'Add runtime' }}
    </h1>
    <p class="text-muted mb-20">
      A runtime is an OpenShell gateway, and optionally an inference engine, on a downstream cluster.
      The operator issues its TLS certificates; central Helix reaches it through a new executor.
      <router-link :to="runtimesRoute">
        Back to Runtimes
      </router-link>
    </p>

    <HelixContextBar>
      <Loading v-if="loading" />
      <Banner
        v-else-if="loadError"
        color="error"
      >
        {{ loadError }}
      </Banner>
      <template v-else>
        <Banner
          v-if="!blueprintOk"
          color="error"
        >
          The Agentic Runtime Blueprint is not installed. Apply it first:
          <code>kubectl apply -f examples/nemo-helix/blueprint-agentic-runtime.yaml</code>
        </Banner>

        <!-- 1. Cluster -->
        <section class="step">
          <h3>1. Cluster</h3>
          <div v-if="connectName">
            <strong>{{ form.clusterName }}</strong> <span class="text-muted">({{ form.clusterId }})</span>
          </div>
          <template v-else>
            <select v-model="form.clusterId">
              <option
                value=""
                disabled
              >
                Pick a downstream cluster
              </option>
              <option
                v-for="c in candidates"
                :key="c.id"
                :value="c.id"
              >
                {{ c.name }} ({{ c.id }})
              </option>
            </select>
            <p
              v-if="!candidates.length"
              class="text-muted"
            >
              Every ready downstream cluster already has a gateway.
            </p>
            <p
              v-if="form.clusterId && sandboxCrd === false"
              class="text-warning"
            >
              Agent Sandbox is not installed on this cluster: see the manual steps below.
            </p>
            <p
              v-if="form.clusterId && gpus !== null"
              class="text-muted"
            >
              {{ gpus ? `${ gpus } ${ GPU_RESOURCE } allocatable` : 'No GPUs' }}.
            </p>
          </template>
        </section>

        <!-- 2. Engine -->
        <section
          v-if="!connectName"
          class="step"
        >
          <h3>2. Inference engine</h3>
          <div class="radios">
            <label><input
              v-model="form.engine"
              type="radio"
              value="ollama"
            > Ollama (CPU)</label>
            <label><input
              v-model="form.engine"
              type="radio"
              value="vllm"
            > vLLM (GPU)</label>
            <label><input
              v-model="form.engine"
              type="radio"
              value="none"
            > None (use existing Helix models)</label>
          </div>
          <label
            v-if="form.engine !== 'none'"
            class="field"
          >
            {{ form.engine === 'vllm' ? 'Hugging Face model id' : 'Ollama model' }}
            <input v-model="form.model">
          </label>
          <p
            v-if="form.engine === 'vllm' && !gpus"
            class="text-warning"
          >
            This cluster reports no GPUs: vLLM will not schedule.
          </p>
          <h4>Model for agents on this runtime (<code>inference.local</code>)</h4>
          <div class="radios">
            <label><input
              v-model="form.route"
              type="radio"
              value="local"
              :disabled="form.engine === 'none'"
            > This runtime's engine</label>
            <label><input
              v-model="form.route"
              type="radio"
              value="central"
            > A central Helix model or router</label>
            <label><input
              v-model="form.route"
              type="radio"
              value="none"
            > Set it later</label>
          </div>
          <label
            v-if="form.route === 'central'"
            class="field"
          >
            Central model or router
            <select v-model="form.centralModel">
              <option
                value=""
                disabled
              >Pick one</option>
              <option
                v-for="m in centralModels"
                :key="m"
                :value="m"
              >{{ m }}</option>
            </select>
          </label>
        </section>

        <!-- 3. Exposure -->
        <section class="step">
          <h3>{{ connectName ? '2' : '3' }}. Exposure</h3>
          <label class="field">
            Node addresses reachable from the central cluster
            <input
              v-model="addressesText"
              :disabled="!!connectName"
              placeholder="10.89.0.4, 10.89.0.6"
            >
          </label>
          <label class="field">
            Gateway NodePort
            <input
              v-model.number="form.nodePort"
              type="number"
              :disabled="!!connectName"
            >
          </label>
          <label class="field">
            Central Helix API, as the runtime reaches it (traces, central models)
            <input
              v-model="externalUrl"
              placeholder="http://10.89.0.2:30808"
            >
          </label>
          <p class="text-muted">
            Service domain <code>*.{{ runtimeServiceDomain(form) }}</code>, executor <code>{{ runtimeExecutorName(form) }}</code>.
            <span v-if="!externalUrl">Without a central URL, remote agents cannot send traces. Expose the Helix API first (lab runbook, section 5).</span>
          </p>
        </section>

        <!-- 4. Auth -->
        <section
          v-if="!connectName"
          class="step"
        >
          <h3>4. Authentication</h3>
          <p>mTLS with operator-issued certificates is always on.</p>
          <label class="radios"><input
            type="radio"
            disabled
          > OIDC user authentication (not available yet: Helix sends no user token)</label>
          <label class="radios"><input
            v-model="form.labAuthException"
            type="checkbox"
          > Lab exception: accept unauthenticated users</label>
          <Banner
            v-if="form.labAuthException"
            color="warning"
          >
            The gateway will accept calls without a user token (mTLS still required). Today central Helix cannot
            drive the gateway any other way. Lab use only.
          </Banner>
        </section>

        <!-- 5. Review -->
        <section class="step">
          <h3>{{ connectName ? '3' : '5' }}. Review</h3>
          <div class="review">
            <div v-if="spec">
              <h4>Runtime workload</h4>
              <pre>{{ specYaml }}</pre>
            </div>
            <div>
              <h4>Central Helix: new executor</h4>
              <pre>{{ executorYaml }}</pre>
              <p class="text-muted">
                Also mounts <code>{{ workloadName }}-openshell-client</code> in the API pod and the core controller.
                <template v-if="routeTarget(form, central || { workloadName: '', workloadNamespace: '', externalUrl })">
                  Inference route: <code>{{ routeTarget(form, central || { workloadName: '', workloadNamespace: '', externalUrl })?.model }}</code>
                  ({{ routeConfigAvailable ? 'set by the runtime' : 'manual step' }}).
                </template>
              </p>
            </div>
          </div>

          <h4>Manual steps (lab)</h4>
          <label class="field">
            kubectl context of the runtime cluster (fills the commands)
            <input
              v-model="kubeContext"
              placeholder="kind-downstream-2"
            >
          </label>
          <ol class="steps">
            <li
              v-for="s in steps"
              :key="s.title"
            >
              <strong>{{ s.title }}</strong>
              <div class="text-muted">
                {{ s.why }}
              </div>
              <div class="cmd">
                <pre>{{ s.command }}</pre>
                <button
                  class="btn btn-sm role-tertiary"
                  @click="copy(s.command)"
                >
                  Copy
                </button>
              </div>
            </li>
          </ol>
        </section>

        <Banner
          v-if="problem"
          color="info"
        >
          {{ problem }}
        </Banner>
        <Banner
          v-if="submitError"
          color="error"
        >
          {{ submitError }}
        </Banner>
        <Banner
          v-if="phase === 'done'"
          color="success"
        >
          {{ connectName ? 'Connected.' : 'Runtime installed and connected.' }} Run the manual steps above, then deploy an
          agent to <code>{{ runtimeExecutorName(form) }}</code>.
          <router-link :to="runtimesRoute">
            Back to Runtimes
          </router-link>
        </Banner>
        <div class="footer">
          <span
            v-if="busy"
            class="text-muted"
          ><i class="icon icon-spinner icon-spin" /> {{ progress }}</span>
          <button
            class="btn role-primary"
            :disabled="!!problem || busy || phase === 'done'"
            @click="submit"
          >
            {{ connectName ? 'Connect' : 'Install and connect' }}
          </button>
        </div>
      </template>
    </HelixContextBar>
  </div>
</template>

<style lang="scss" scoped>
.step { margin-bottom: 24px; }
.radios { display: flex; gap: 16px; margin: 6px 0; align-items: center; }
.field { display: block; margin: 8px 0; input, select { display: block; width: 100%; max-width: 520px; } }
.review { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
pre { background: var(--box-bg); padding: 8px; overflow: auto; max-height: 360px; font-size: 0.85em; white-space: pre-wrap; }
.steps li { margin-bottom: 12px; }
.cmd { display: flex; gap: 8px; align-items: flex-start; pre { flex: 1; margin: 4px 0; } }
.footer { display: flex; justify-content: flex-end; gap: 12px; align-items: center; }
</style>
