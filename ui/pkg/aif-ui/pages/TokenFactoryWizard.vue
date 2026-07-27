<template>
  <main class="main-layout">
    <div class="outlet">
      <a class="back-link" role="button" tabindex="0" @click="goBack" @keydown.enter="goBack">
        <i class="icon icon-chevron-left" /> Back to Token Factory
      </a>

      <div v-if="loadingEdit" class="loading-state">
        <i class="icon icon-spinner icon-spin" aria-hidden="true" /> Loading setup…
      </div>

      <section v-else class="card wizard">
        <h2>{{ isEdit ? `Edit Token Factory — ${ setupName }` : 'Create Token Factory' }}</h2>

        <ol class="steps">
          <li
            v-for="(s, i) in WIZARD_STEPS"
            :key="s"
            :class="['step', { active: i === currentStep, done: i < currentStep, upcoming: i > currentStep }]"
          >
            <span class="step-num">{{ i + 1 }}</span> {{ s }}
          </li>
        </ol>

        <!-- Step 0 · Clusters/Nodes -->
        <div v-show="currentStep === 0">
          <h3 class="step-heading">Step 1 · Clusters &amp; nodes</h3>
          <p class="step-hint">Pick every cluster this Token Factory should serve models from.</p>

          <div v-if="clustersLoading" class="loading-state">
            <i class="icon icon-spinner icon-spin" aria-hidden="true" /> Detecting cluster GPUs…
          </div>
          <div v-else-if="clusterError" class="banner bg-error">{{ clusterError }}</div>
          <div v-else class="cluster-list">
            <label v-for="c in clusters" :key="c.id" :class="['cluster-row', { selected: targetClusters.includes(c.id) }]">
              <input type="checkbox" :value="c.id" v-model="targetClusters" />
              <div class="cluster-main">
                <div class="cluster-name">{{ c.name }}</div>
                <div class="cluster-gpu">
                  <template v-if="c.gpu.hasGpu">
                    GPU: {{ c.gpu.families.length ? c.gpu.families.join(', ') : c.gpu.products.join(', ') }}
                    <span v-if="c.gpu.totalGpuCount"> · {{ c.gpu.totalGpuCount }} GPU(s)</span>
                  </template>
                  <template v-else>No NVIDIA GPU detected</template>
                </div>
              </div>
            </label>
            <div v-if="!clusters.length" class="empty-inline">No ready clusters found.</div>
          </div>

          <div class="form-grid">
            <label class="field">
              <span class="field-label">Nodes per cluster</span>
              <input type="number" min="1" v-model.number="nodesPerCluster" class="form-control" />
            </label>
            <label class="field">
              <span class="field-label">GPUs per node</span>
              <input type="number" min="1" v-model.number="gpuPerNode" class="form-control" />
            </label>
          </div>
        </div>

        <!-- Step 1 · Rules -->
        <div v-show="currentStep === 1">
          <h3 class="step-heading">Step 2 · Rules</h3>
          <p class="step-hint">Which groups may use these models, and their token quota.</p>

          <div v-for="(rule, i) in rules" :key="i" class="rule-row">
            <div class="form-grid">
              <label class="field">
                <span class="field-label">Group</span>
                <select v-model="rule.groupName" class="form-control" @change="onGroupSelect(rule, $event)">
                  <option value="">New group…</option>
                  <option v-for="g in existingGroups" :key="g" :value="g">{{ g }}</option>
                </select>
              </label>
              <label v-if="!existingGroups.includes(rule.groupName)" class="field span2">
                <span class="field-label">New group name</span>
                <input type="text" v-model="rule.newGroupName" class="form-control" placeholder="ml-team" />
              </label>
              <label v-if="!existingGroups.includes(rule.groupName)" class="field span2">
                <span class="field-label">Members (comma-separated emails/IDs)</span>
                <input type="text" v-model="rule.membersText" class="form-control" placeholder="alice@example.com, bob@example.com" />
              </label>
              <label class="field">
                <span class="field-label">Token quota</span>
                <input type="number" min="0" v-model.number="rule.quotaLimitTokens" class="form-control" placeholder="3000000" />
              </label>
              <label class="field">
                <span class="field-label">Window</span>
                <select v-model="rule.quotaWindow" class="form-control">
                  <option value="weekly">Weekly</option>
                  <option value="monthly">Monthly</option>
                </select>
              </label>
            </div>
            <button v-if="rules.length > 1" class="btn btn-sm role-secondary remove-rule" type="button" @click="removeRule(i)">Remove</button>
          </div>
          <button class="btn btn-sm role-secondary" type="button" @click="addRule">+ Add another group</button>
        </div>

        <!-- Step 2 · Models -->
        <div v-show="currentStep === 2">
          <h3 class="step-heading">Step 3 · Models</h3>
          <p class="step-hint">Pick every model this Token Factory exposes; hardware settings apply to all of them.</p>

          <div v-if="modelsLoading" class="loading-state">
            <i class="icon icon-spinner icon-spin" aria-hidden="true" /> Loading model catalog…
          </div>
          <div v-else class="model-list">
            <label v-for="m in models" :key="m.id" :class="['model-row', { selected: selectedModelIds.includes(m.id) }]">
              <input type="checkbox" :value="m.id" v-model="selectedModelIds" />
              <div class="model-main">
                <div class="model-name">{{ m.title }}</div>
                <div class="model-meta">{{ m.provider }} · {{ m.parameterCount }} · {{ m.id }}</div>
              </div>
            </label>
          </div>

          <div v-if="selectedModelIds.length > 1" class="reply-order">
            <span class="field-label">Reply order</span>
            <p class="field-hint">
              Which model answers first if more than one can serve a request. Not enforced yet —
              recorded for the future unified gateway (Token Factory masterplan Phase 3); AIBrix
              itself has no concept of trying one model before another.
            </p>
            <ol class="reorder-list">
              <li v-for="(id, i) in selectedModelIds" :key="id">
                <span class="reorder-rank">{{ i + 1 }}</span>
                <span class="reorder-name">{{ modelTitle(id) }}</span>
                <span class="reorder-actions">
                  <button type="button" class="btn btn-sm role-secondary" :disabled="i === 0" @click="moveModelPriority(i, -1)" aria-label="Move up">
                    <i class="icon icon-chevron-up" aria-hidden="true" />
                  </button>
                  <button type="button" class="btn btn-sm role-secondary" :disabled="i === selectedModelIds.length - 1" @click="moveModelPriority(i, 1)" aria-label="Move down">
                    <i class="icon icon-chevron-down" aria-hidden="true" />
                  </button>
                </span>
              </li>
            </ol>
          </div>

          <div v-if="selectedModelIds.length" class="access-matrix">
            <span class="field-label">Access — which group can call which model</span>
            <p class="field-hint">Not every group needs every model; uncheck to restrict.</p>
            <table class="access-table">
              <thead>
                <tr>
                  <th>Group</th>
                  <th v-for="id in selectedModelIds" :key="id">{{ modelTitle(id) }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(rule, i) in rules" :key="i">
                  <td>{{ rule.groupName || rule.newGroupName || `Group ${ i + 1 }` }}</td>
                  <td v-for="id in selectedModelIds" :key="id" class="text-center">
                    <input type="checkbox" :value="id" v-model="rule.modelIds" />
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <div class="form-grid engine-grid">
            <label class="field">
              <span class="field-label">Upstream vLLM version</span>
              <input type="text" v-model="engineVersion" class="form-control" placeholder="v0.7.1" />
            </label>
            <label class="field">
              <span class="field-label">Precision</span>
              <select v-model="precision" class="form-control">
                <option value="bf16">BF16</option>
                <option value="fp16">FP16</option>
                <option value="fp8">FP8</option>
              </select>
            </label>
            <label class="field">
              <span class="field-label">Max model length</span>
              <input type="number" min="1" v-model.number="maxModelLen" class="form-control" />
            </label>
            <label class="field">
              <span class="field-label">GPU memory utilization</span>
              <input type="number" min="0.1" max="1" step="0.05" v-model.number="gpuMemoryUtilization" class="form-control" />
            </label>
          </div>

          <div v-if="stepErrors.models.length" class="banner bg-warning">
            <ul class="err-list"><li v-for="(e, i) in stepErrors.models" :key="i">{{ e }}</li></ul>
          </div>
        </div>

        <!-- Step 3 · Guardrails -->
        <div v-show="currentStep === 3">
          <h3 class="step-heading">Step 4 · Guardrails</h3>
          <p class="step-hint">
            Placeholder for now — no enforcement engine exists yet; this just records the policy
            to reference later.
          </p>
          <div class="form-grid">
            <label class="field">
              <span class="field-label">Guardrail policy</span>
              <select v-model="guardrailChoice" class="form-control">
                <option value="none">None</option>
                <option value="new">New policy…</option>
                <option v-for="g in existingGuardrails" :key="g" :value="g">{{ g }}</option>
              </select>
            </label>
            <label v-if="guardrailChoice === 'new'" class="field">
              <span class="field-label">New policy name</span>
              <input type="text" v-model="newGuardrailName" class="form-control" placeholder="default-guardrail" />
            </label>
          </div>
        </div>

        <!-- Step 4 · Review -->
        <div v-show="currentStep === 4">
          <h3 class="step-heading">Step 5 · Review</h3>

          <div class="form-grid deploy-target">
            <label class="field">
              <span class="field-label">Setup name</span>
              <input type="text" v-model="setupName" class="form-control" :disabled="isEdit || deploying || deployDone" />
            </label>
            <label class="field">
              <span class="field-label">Namespace</span>
              <input type="text" v-model="namespace" class="form-control" :disabled="deploying || deployDone" />
            </label>
          </div>

          <div class="spec-grid review-grid">
            <div class="spec"><span class="spec-label">Clusters</span><span>{{ targetClusters.join(', ') || '—' }}</span></div>
            <div class="spec"><span class="spec-label">Nodes × GPUs</span><span>{{ nodesPerCluster }} × {{ gpuPerNode }}</span></div>
            <div class="spec"><span class="spec-label">Models (reply order)</span><span>{{ selectedModelIds.map(modelTitle).join(' → ') || '—' }}</span></div>
            <div class="spec"><span class="spec-label">Groups</span><span>{{ rules.map(r => r.groupName || r.newGroupName).join(', ') || '—' }}</span></div>
            <div class="spec"><span class="spec-label">Guardrail</span><span>{{ guardrailChoice === 'none' ? '—' : (guardrailChoice === 'new' ? newGuardrailName : guardrailChoice) }}</span></div>
          </div>

          <div v-if="reviewErrors.length" class="banner bg-warning">
            <ul class="err-list"><li v-for="(e, i) in reviewErrors" :key="i">{{ e }}</li></ul>
          </div>

          <div v-if="deploying || (deployMsg && !deployDone && !deployError)" class="banner bg-info">
            <i class="icon icon-spinner icon-spin" aria-hidden="true" /> <span>{{ deployMsg }}</span>
          </div>
          <div v-if="deployError" class="banner bg-error">
            <i class="icon icon-error" aria-hidden="true" /> <span>{{ deployError }}</span>
          </div>
          <div v-if="deployDone && !deployError" class="banner bg-success">
            <i class="icon icon-checkmark" aria-hidden="true" />
            <span>Token Factory <strong>{{ setupName }}</strong> {{ isEdit ? 'updated' : 'created' }}.</span>
          </div>
        </div>

        <!-- Footer -->
        <div class="wizard-footer">
          <div class="footer-left">
            <button class="btn role-secondary" type="button" @click="goBack">Cancel</button>
            <button v-if="currentStep > 0" class="btn role-secondary" type="button" @click="back">Back</button>
          </div>
          <div class="footer-right">
            <button v-if="currentStep < WIZARD_STEPS.length - 1" class="btn role-primary" type="button" :disabled="!canAdvance" @click="next">
              Next
            </button>
            <button
              v-if="currentStep === WIZARD_STEPS.length - 1"
              class="btn role-primary"
              type="button"
              :disabled="!canDeploy || deploying || deployDone"
              @click="doDeploy"
            >
              <i v-if="deploying" class="icon icon-spinner icon-spin" aria-hidden="true" />
              {{ deploying ? 'Saving…' : (deployDone ? 'Saved' : (isEdit ? 'Save' : 'Deploy')) }}
            </button>
          </div>
        </div>
      </section>
    </div>
  </main>
</template>

<script lang="ts">
import { defineComponent, computed, getCurrentInstance, onMounted, reactive, ref, watch } from 'vue';
import type { ModelCatalogEntry } from '../types/model-catalog';
import { fetchModelsCatalog } from '../services/models-catalog';
import { getClusterGpuInfo, gpuCompatVerdict, type ClusterGpuInfo } from '../services/cluster-gpu';
import { ClusterService } from '../services/cluster-service';
import { listGroups, listGuardrailPolicies } from '../utils/operator-api';
import {
  deployTokenFactorySetup, getTokenFactorySetup, type TokenFactoryRuleInput,
} from '../services/token-factory-setup';
import type { TokenQuotaWindow } from '../types/token-factory-types';

const WIZARD_STEPS = ['Clusters & nodes', 'Rules', 'Models', 'Guardrails', 'Review'];

interface RuleRow {
  groupName: string;
  newGroupName: string;
  membersText: string;
  /** Subset of the setup's selected models this group may call. */
  modelIds: string[];
  quotaLimitTokens?: number;
  quotaWindow: TokenQuotaWindow;
}

interface ClusterRow {
  id: string;
  name: string;
  gpu: ClusterGpuInfo;
}

function newRuleRow(): RuleRow {
  return { groupName: '', newGroupName: '', membersText: '', modelIds: [], quotaWindow: 'weekly' };
}

export default defineComponent({
  name: 'SuseAITokenFactoryWizard',

  setup() {
    const vm = getCurrentInstance();
    const $router = (vm as any)?.proxy?.$router;
    const $store = (vm as any)?.proxy?.$store;
    const route = (vm as any)?.proxy?.$route;
    const currentClusterId = (route?.params?.cluster as string) || 'local';
    const editingSetupName = (route?.query?.setup as string) || '';
    const isEdit = !!editingSetupName;

    const loadingEdit = ref(isEdit);
    const currentStep = ref(0);

    // Step 0
    const clustersLoading = ref(false);
    const clusterError = ref<string | null>(null);
    const clusters = ref<ClusterRow[]>([]);
    const targetClusters = ref<string[]>([]);
    const nodesPerCluster = ref(2);
    const gpuPerNode = ref(1);

    // Step 1
    const rules = reactive<RuleRow[]>([newRuleRow()]);
    const existingGroups = ref<string[]>([]);
    const addRule = () => rules.push(newRuleRow());
    const removeRule = (i: number) => { if (rules.length > 1) rules.splice(i, 1); };
    const onGroupSelect = (rule: RuleRow, _e: Event) => { /* select bound via v-model already */ void rule; };

    // Step 2
    const modelsLoading = ref(false);
    const models = ref<ModelCatalogEntry[]>([]);
    const selectedModelIds = ref<string[]>([]);
    const engineVersion = ref('');
    const precision = ref('bf16');
    const maxModelLen = ref(4096);
    const gpuMemoryUtilization = ref(0.9);
    const modelTitle = (id: string): string => models.value.find(m => m.id === id)?.title || id;
    const moveModelPriority = (index: number, delta: number) => {
      const target = index + delta;
      if (target < 0 || target >= selectedModelIds.value.length) return;
      const copy = selectedModelIds.value.slice();
      [copy[index], copy[target]] = [copy[target], copy[index]];
      selectedModelIds.value = copy;
    };

    // Keep each rule's access list in sync with the setup's model selection:
    // a newly-added model defaults to granted for every existing rule (the
    // common case — most groups get most models); a removed model is dropped
    // from every rule so stale ids never linger in a ModelAccessRule. Wired up
    // only after initial load (see onMounted) so it never overwrites the
    // per-rule access an edit loaded from the existing ModelAccessRules.
    const syncRuleAccessOnModelChange = () => {
      watch(selectedModelIds, (next, prev) => {
        const added = next.filter(id => !prev.includes(id));
        const removedSet = new Set(prev.filter(id => !next.includes(id)));
        for (const rule of rules) {
          if (removedSet.size) rule.modelIds = rule.modelIds.filter(id => !removedSet.has(id));
          for (const id of added) if (!rule.modelIds.includes(id)) rule.modelIds.push(id);
        }
      });
    };

    // Step 3
    const existingGuardrails = ref<string[]>([]);
    const guardrailChoice = ref('none'); // 'none' | 'new' | <existing name>
    const newGuardrailName = ref('');

    // Step 4
    const setupName = ref('');
    const namespace = ref('aif-models');
    const deploying = ref(false);
    const deployMsg = ref('');
    const deployError = ref<string | null>(null);
    const deployDone = ref(false);

    const stepErrors = reactive<{ models: string[] }>({ models: [] });

    const canAdvance = computed<boolean>(() => {
      if (currentStep.value === 0) return targetClusters.value.length > 0 && nodesPerCluster.value >= 1 && gpuPerNode.value >= 1;
      if (currentStep.value === 1) {
        return rules.every(r => (r.groupName || r.newGroupName.trim()));
      }
      if (currentStep.value === 2) {
        stepErrors.models = selectedModelIds.value.length ? [] : ['Select at least one model.'];
        if (!engineVersion.value.trim()) stepErrors.models.push('An upstream vLLM version is required (e.g. v0.7.1).');
        return stepErrors.models.length === 0;
      }
      if (currentStep.value === 3) {
        return guardrailChoice.value !== 'new' || !!newGuardrailName.value.trim();
      }
      return true;
    });

    const reviewErrors = computed<string[]>(() => {
      const errs: string[] = [];
      if (!setupName.value.trim()) errs.push('Setup name is required.');
      if (!namespace.value.trim()) errs.push('Namespace is required.');
      for (const r of rules) {
        if (!r.modelIds.length) {
          errs.push(`Group "${ r.groupName || r.newGroupName || 'unnamed' }" has no models checked in the access matrix (step 3).`);
        }
      }
      return errs;
    });

    const canDeploy = computed<boolean>(() => reviewErrors.value.length === 0);

    const next = () => { if (canAdvance.value) currentStep.value = Math.min(currentStep.value + 1, WIZARD_STEPS.length - 1); };
    const back = () => { currentStep.value = Math.max(currentStep.value - 1, 0); };

    const goBack = () => {
      $router?.push({ name: 'c-cluster-suseai-token-factory', params: { cluster: currentClusterId } }).catch(() => {});
    };

    const loadClusters = async () => {
      clustersLoading.value = true;
      clusterError.value = null;
      try {
        const list = await ClusterService.getClusters($store);
        clusters.value = await Promise.all(list.map(async (c): Promise<ClusterRow> => {
          let gpu: ClusterGpuInfo;
          try {
            gpu = await getClusterGpuInfo($store, c.id);
          } catch {
            gpu = { clusterId: c.id, hasGpu: false, families: [], products: [], totalGpuCount: 0, totalVramGB: 0 };
          }
          return { id: c.id, name: c.name, gpu };
        }));
      } catch (err) {
        console.error('Failed to load clusters:', err);
        clusterError.value = 'Failed to load clusters';
      } finally {
        clustersLoading.value = false;
      }
    };

    const doDeploy = async () => {
      if (!canDeploy.value || deploying.value || deployDone.value) return;
      deploying.value = true;
      deployError.value = null;
      deployMsg.value = 'Saving…';
      try {
        const rulesInput: TokenFactoryRuleInput[] = rules.map(r => {
          const isNewGroup = !existingGroups.value.includes(r.groupName);
          const groupName = isNewGroup ? r.newGroupName.trim() : r.groupName;
          return {
            groupName,
            isNewGroup,
            members: r.membersText.split(',').map(s => s.trim()).filter(Boolean),
            modelIds: r.modelIds,
            quotaLimitTokens: r.quotaLimitTokens || undefined,
            quotaWindow: r.quotaWindow,
          };
        });
        const guardrail = guardrailChoice.value === 'none'
          ? undefined
          : guardrailChoice.value === 'new'
            ? { name: newGuardrailName.value.trim(), isNew: true, enabled: true }
            : { name: guardrailChoice.value, isNew: false, enabled: true };

        await deployTokenFactorySetup({
          setupName: setupName.value.trim(),
          namespace: namespace.value.trim(),
          targetClusters: targetClusters.value,
          nodesPerCluster: nodesPerCluster.value,
          gpuPerNode: gpuPerNode.value,
          engineVersion: engineVersion.value.trim(),
          precision: precision.value,
          maxModelLen: maxModelLen.value,
          gpuMemoryUtilization: gpuMemoryUtilization.value,
          modelIds: selectedModelIds.value,
          rules: rulesInput,
          guardrail,
        });
        deployDone.value = true;
        deployMsg.value = 'Saved';
      } catch (err: any) {
        console.error('Token Factory save failed:', err);
        deployError.value = err?.message || 'Save failed';
        deployMsg.value = '';
      } finally {
        deploying.value = false;
      }
    };

    onMounted(async () => {
      const [groupsRes, guardrailsRes] = await Promise.all([
        listGroups().catch(() => ({ items: [] })),
        listGuardrailPolicies().catch(() => ({ items: [] })),
      ]);
      existingGroups.value = groupsRes.items.map((g: any) => g.metadata.name);
      existingGuardrails.value = guardrailsRes.items.map((g: any) => g.metadata.name);

      modelsLoading.value = true;
      fetchModelsCatalog().then(list => { models.value = list; }).finally(() => { modelsLoading.value = false; });

      await loadClusters();

      if (isEdit) {
        try {
          const existing = await getTokenFactorySetup(editingSetupName);
          if (existing) {
            setupName.value = existing.setupName;
            namespace.value = existing.namespace;
            targetClusters.value = existing.targetClusters;
            nodesPerCluster.value = existing.nodesPerCluster;
            gpuPerNode.value = existing.gpuPerNode;
            engineVersion.value = existing.engineVersion;
            precision.value = existing.precision;
            maxModelLen.value = existing.maxModelLen;
            gpuMemoryUtilization.value = existing.gpuMemoryUtilization;
            selectedModelIds.value = existing.modelIds;
            rules.splice(0, rules.length, ...existing.rules.map(r => ({
              groupName: r.groupName,
              newGroupName: '',
              membersText: r.members.join(', '),
              modelIds: r.modelIds,
              quotaLimitTokens: r.quotaLimitTokens,
              quotaWindow: r.quotaWindow || 'weekly',
            } as RuleRow)));
            if (existing.guardrail) guardrailChoice.value = existing.guardrail.name;
          }
        } catch (err) {
          console.error('Failed to load Token Factory setup for edit:', err);
        } finally {
          loadingEdit.value = false;
        }
      } else {
        setupName.value = `tf-${ Math.random().toString(36).slice(2, 8) }`;
      }
      // Only start auto-syncing rule access to model-selection changes after
      // the initial (possibly edit-mode) state has settled — see the
      // function's own comment for why this must not run any earlier.
      syncRuleAccessOnModelChange();
    });

    return {
      WIZARD_STEPS, currentStep, isEdit, loadingEdit, setupName,
      clustersLoading, clusterError, clusters, targetClusters, nodesPerCluster, gpuPerNode,
      rules, existingGroups, addRule, removeRule, onGroupSelect,
      modelsLoading, models, selectedModelIds, engineVersion, precision, maxModelLen, gpuMemoryUtilization,
      modelTitle, moveModelPriority,
      existingGuardrails, guardrailChoice, newGuardrailName,
      namespace, deploying, deployMsg, deployError, deployDone,
      stepErrors, reviewErrors, canAdvance, canDeploy, next, back, doDeploy, goBack,
    };
  }
});
</script>

<style lang="scss" scoped>
@keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }

.back-link { display: inline-flex; align-items: center; gap: 4px; color: var(--link, var(--primary)); cursor: pointer; font-size: 13px; margin-bottom: 16px; &:hover { text-decoration: underline; } }
.loading-state { display: flex; align-items: center; gap: 8px; color: var(--muted); padding: 12px 0; .icon-spinner { animation: spin 1s linear infinite; } }

.card { border: 1px solid var(--border); border-radius: 12px; padding: 20px; margin-bottom: 20px; background: var(--body-bg); }
.wizard h2 { margin: 0 0 16px; font-size: 18px; }

.steps {
  display: flex; gap: 8px; list-style: none; padding: 0; margin: 0 0 20px; flex-wrap: wrap;
  .step {
    display: flex; align-items: center; gap: 6px; padding: 6px 12px; border-radius: 999px;
    font-size: 12px; font-weight: 600; border: 1px solid var(--border); color: var(--muted);
    .step-num { display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; border-radius: 50%; background: var(--muted); color: var(--body-bg); font-size: 11px; }
    &.active { border-color: var(--primary); color: var(--primary); .step-num { background: var(--primary); color: var(--primary-text); } }
    &.done { border-color: var(--success, #34a853); color: var(--success, #34a853); .step-num { background: var(--success, #34a853); color: #fff; } }
    &.upcoming { opacity: 0.6; }
  }
}

.step-heading { margin: 0 0 4px; font-size: 15px; }
.step-hint { margin: 0 0 16px; color: var(--muted); font-size: 13px; }

.cluster-list, .model-list { display: flex; flex-direction: column; gap: 10px; margin-bottom: 20px; }
.cluster-row, .model-row {
  display: flex; align-items: center; gap: 12px; padding: 12px 14px; border: 1px solid var(--border);
  border-radius: 10px; cursor: pointer; transition: border-color 0.15s ease, background 0.15s ease;
  &:hover { border-color: var(--primary); }
  &.selected { border-color: var(--primary); background: var(--accent-btn); }
  input[type="checkbox"] { margin: 0; }
  .cluster-main, .model-main { flex: 1; min-width: 0; }
  .cluster-name, .model-name { font-weight: 600; color: var(--body-text); }
  .cluster-gpu, .model-meta { font-size: 12px; color: var(--muted); margin-top: 2px; }
}

.empty-inline { color: var(--muted); font-style: italic; padding: 8px 0; }

.rule-row {
  border: 1px solid var(--border); border-radius: 10px; padding: 16px; margin-bottom: 12px; position: relative;
  .remove-rule { margin-top: 10px; }
}

.engine-grid { margin-top: 16px; }

.reply-order {
  margin-top: 8px;
  .field-hint { margin: 2px 0 10px; font-size: 11px; color: var(--muted); }
}
.reorder-list {
  list-style: none; margin: 0 0 16px; padding: 0; display: flex; flex-direction: column; gap: 6px;
  li {
    display: flex; align-items: center; gap: 10px; padding: 8px 12px;
    border: 1px solid var(--border); border-radius: 8px;
  }
  .reorder-rank {
    display: inline-flex; align-items: center; justify-content: center;
    width: 20px; height: 20px; border-radius: 50%; background: var(--muted); color: var(--body-bg);
    font-size: 11px; font-weight: 700; flex-shrink: 0;
  }
  .reorder-name { flex: 1; font-weight: 600; color: var(--body-text); font-size: 13px; }
  .reorder-actions { display: flex; gap: 4px; .btn-sm { width: 28px; padding: 0; } }
}

.access-matrix {
  margin-top: 8px;
  .field-hint { margin: 2px 0 10px; font-size: 11px; color: var(--muted); }
}
.access-table {
  width: 100%; border-collapse: collapse; border: 1px solid var(--border); border-radius: 8px; overflow: hidden;
  th, td { padding: 8px 10px; border-bottom: 1px solid var(--border); font-size: 13px; text-align: left; }
  th { background: var(--sortable-table-header-bg); font-weight: 600; }
  tr:last-child td { border-bottom: none; }
  .text-center { text-align: center; }
}

.banner {
  display: flex; align-items: center; gap: 8px; margin-top: 16px; padding: 12px 14px; border-radius: 8px; font-size: 13px;
  .icon { font-size: 15px; }
  &.bg-error { background: var(--error-banner-bg); border: 1px solid var(--error); color: var(--error); }
  &.bg-warning { background: rgba(240, 173, 78, 0.14); border: 1px solid rgba(240,173,78,0.6); color: #a5701a; }
  &.bg-success { background: rgba(52, 168, 83, 0.12); border: 1px solid rgba(52,168,83,0.55); color: #227a3b; }
  &.bg-info { background: rgba(0, 120, 212, 0.10); border: 1px solid rgba(0,120,212,0.5); color: #0a63b0; }
}

.wizard-footer {
  display: flex; align-items: center; justify-content: space-between; gap: 16px;
  margin-top: 22px; padding-top: 16px; border-top: 1px solid var(--border);
}

.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 0 14px; height: 32px; border-radius: 6px;
  font-weight: 500; font-size: 13px; cursor: pointer; border: 1px solid; text-decoration: none;
  &.btn-sm { height: 28px; padding: 0 12px; font-size: 12px; }
  &.role-primary {
    background: var(--primary); border-color: var(--primary); color: var(--primary-text);
    &:hover { filter: brightness(0.9); }
    &:disabled { background: var(--disabled-bg); border-color: var(--disabled-bg); cursor: not-allowed; opacity: 0.6; }
  }
  &.role-secondary { background: var(--body-bg); border-color: var(--border); color: var(--body-text); &:hover { background: var(--hover-bg); } }
  .icon { font-size: 14px; }
}

.form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 16px; }
.field { display: flex; flex-direction: column; gap: 4px; &.span2 { grid-column: 1 / -1; } }
.field-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); font-weight: 600; }

.form-control {
  height: 34px; padding: 0 10px; border: 1px solid var(--border); border-radius: 6px;
  background: var(--input-bg); color: var(--body-text); font-size: 14px;
  &:focus { outline: none; border-color: var(--outline); box-shadow: 0 0 0 2px var(--primary-keyboard-focus); }
}
select.form-control { appearance: none; background-image: url("data:image/svg+xml;charset=US-ASCII,<svg xmlns='http://www.w3.org/2000/svg' width='4' height='5'><path fill='%23666' d='m0 1 2 2 2-2z'/></svg>"); background-repeat: no-repeat; background-position: right 8px center; background-size: 12px; }

.spec-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 14px 24px; }
.spec { display: flex; flex-direction: column; gap: 2px; }
.spec-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
.review-grid { margin: 16px 0; }
.deploy-target { margin-bottom: 8px; }

.err-list { margin: 0; padding-left: 18px; }
.footer-left { display: flex; align-items: center; gap: 8px; }
.footer-right { display: flex; align-items: center; gap: 12px; }
</style>
