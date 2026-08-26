import type { AITenant, AITenantPhase, AITenantSpec, AITenantRule } from '../types/tenant-types';
import type { TokenFactoryEngine, TokenQuotaWindow } from '../types/token-factory-types';
import {
  listAITenants, getAITenant, createAITenant, updateAITenant,
  listGuardrailPolicies, createGuardrailPolicy,
} from '../utils/operator-api';

/**
 * Tenants: one customer — an application or group of applications — served
 * through the Token Factory's single endpoint.
 *
 * This used to be token-factory-setup.ts, which assembled a "setup" in the
 * browser out of TokenFactoryDeployment + Group + ModelAccessRule +
 * TokenQuotaPolicy and rediscovered it by grouping deployment names on a
 * "<setup>--" prefix. AITenant is that aggregate as a real CRD, so the fan-out
 * now happens in the operator and this file is just CRUD plus the shape the
 * wizard edits in.
 */

export interface TenantRuleInput {
  groupName: string;
  isNewGroup: boolean;
  /** Only used when isNewGroup. */
  members: string[];
  /** Subset of the tenant's modelIds this group may call — not every group gets every model. */
  modelIds: string[];
  quotaLimitTokens?: number;
  quotaWindow?: TokenQuotaWindow;
}

/**
 * One model the tenant serves. Engine and placement are per model because a
 * tenant routinely mixes them: a vLLM model belongs on a GPU cluster and a
 * llama.cpp model on a CPU one, and a tenant-wide engine cannot express that.
 * The vLLM tuning knobs stay tenant-wide (see TenantInput) — they only ever
 * apply to the vLLM models, and the operator ignores them for llama.cpp.
 */
export interface TenantModelInput {
  modelId: string;
  engine: TokenFactoryEngine;
  /** HuggingFace GGUF repo ("user/repo:quant"); llamacpp only. */
  ggufRepo?: string;
  /** Subset of the tenant's targetClusters; empty means all of them. */
  targetClusters: string[];
}

export interface TenantInput {
  tenantName: string;
  displayName: string;
  description: string;
  costCentre: string;
  billingRef: string;
  namespace: string;
  targetClusters: string[];
  nodesPerCluster: number;
  gpuPerNode: number;
  /** Applied to the vLLM models only. */
  engineVersion: string;
  precision: string;
  maxModelLen: number;
  gpuMemoryUtilization: number;
  /** In reply-priority order (first tried first). */
  models: TenantModelInput[];
  rules: TenantRuleInput[];
  /** GuardrailPolicy is not owned by the tenant, so a new one is created alongside it. */
  guardrail?: { name: string; isNew: boolean };
}

export interface TenantSummary {
  name: string;
  displayName: string;
  endpointUrl: string;
  modelIds: string[];
  targetClusters: string[];
  groupNames: string[];
  phase: AITenantPhase;
  /** Highest per-group usage, the number worth showing in a list row. */
  usagePercent?: number;
  guardrailName?: string;
}

function summarise(t: AITenant): TenantSummary {
  const usage = t.status?.usage || [];
  return {
    name:           t.metadata.name,
    displayName:    t.spec.displayName || t.metadata.name,
    endpointUrl:    t.status?.endpointUrl || '',
    modelIds:       (t.spec.models || []).map(m => m.modelId),
    targetClusters: t.spec.placement?.targetClusters || [],
    groupNames:     (t.spec.rules || []).map(r => r.groupRef),
    phase:          t.status?.phase || 'Pending',
    usagePercent:   usage.length ? Math.max(...usage.map(u => u.usagePercent || 0)) : undefined,
    guardrailName:  t.spec.guardrailPolicyRef,
  };
}

/** List every tenant for the landing dashboard. */
export async function listTenants(): Promise<TenantSummary[]> {
  const { items } = await listAITenants();
  return items.map(summarise).sort((a, b) => a.name.localeCompare(b.name));
}

/** Full detail for the edit flow: pre-fills every wizard step. */
export async function getTenant(name: string): Promise<TenantInput | null> {
  const t = await getAITenant(name).catch(() => null);
  if (!t) return null;

  // The vLLM tuning knobs are per-model in the CRD but wizard-wide in the UI,
  // so the first model's values stand in for the set. Engine, GGUF repo and
  // placement are genuinely per model and recovered as such.
  const first = t.spec.models?.[0];
  return {
    tenantName:           t.metadata.name,
    displayName:          t.spec.displayName || t.metadata.name,
    description:          t.spec.description || '',
    costCentre:           t.spec.billing?.costCentre || '',
    billingRef:           t.spec.billing?.billingRef || '',
    namespace:            t.spec.targetNamespace || '',
    targetClusters:       t.spec.placement?.targetClusters || [],
    nodesPerCluster:      t.spec.placement?.nodesPerCluster || 1,
    gpuPerNode:           t.spec.placement?.gpuPerNode || 1,
    engineVersion:        first?.engineVersion || '',
    precision:            first?.precision || 'bf16',
    maxModelLen:          first?.maxModelLen || 4096,
    gpuMemoryUtilization: Number(first?.gpuMemoryUtilization || '0.9'),
    models:               (t.spec.models || []).map(m => ({
      modelId:        m.modelId,
      engine:         m.engine || 'upstream-vllm',
      ggufRepo:       m.ggufRepo,
      targetClusters: m.targetClusters || [],
    })),
    rules:                (t.spec.rules || []).map(r => ({
      groupName:        r.groupRef,
      isNewGroup:       false,
      members:          r.members || [],
      modelIds:         r.modelIds,
      quotaLimitTokens: r.quota?.limitTokens,
      quotaWindow:      r.quota?.window,
    })),
    guardrail: t.spec.guardrailPolicyRef ? { name: t.spec.guardrailPolicyRef, isNew: false } : undefined,
  };
}

function toSpec(input: TenantInput): AITenantSpec {
  const rules: AITenantRule[] = input.rules.map(r => ({
    groupRef: r.groupName,
    members:  r.members,
    modelIds: r.modelIds,
    quota:    r.quotaLimitTokens && r.quotaWindow
      ? { limitTokens: r.quotaLimitTokens, window: r.quotaWindow }
      : undefined,
  }));

  return {
    displayName: input.displayName || input.tenantName,
    description: input.description || undefined,
    billing:     (input.costCentre || input.billingRef)
      ? { costCentre: input.costCentre || undefined, billingRef: input.billingRef || undefined }
      : undefined,
    targetNamespace: input.namespace || undefined,
    placement:       {
      targetClusters:  input.targetClusters,
      nodesPerCluster: input.nodesPerCluster,
      gpuPerNode:      input.gpuPerNode,
    },
    // Array order is the user's reply priority; the operator writes it to each
    // child's TokenFactoryDeploymentSpec.priority. Each model's engine decides
    // which of the remaining fields mean anything — llama.cpp needs a GGUF repo
    // and ignores the vLLM knobs, and the operator rejects the wrong set.
    models: input.models.map((m) => {
      const isLlamaCpp = m.engine === 'llamacpp';
      return {
        modelId:              m.modelId,
        engine:               m.engine,
        engineVersion:        isLlamaCpp ? undefined : input.engineVersion,
        ggufRepo:             isLlamaCpp ? m.ggufRepo : undefined,
        precision:            isLlamaCpp ? undefined : input.precision,
        maxModelLen:          input.maxModelLen,
        gpuMemoryUtilization: isLlamaCpp ? undefined : String(input.gpuMemoryUtilization),
        // Omit the narrowing when it is the whole placement: the operator then
        // inherits it, so a later placement edit reaches every model.
        targetClusters:       m.targetClusters.length && m.targetClusters.length < input.targetClusters.length
          ? m.targetClusters
          : undefined,
      };
    }),
    rules,
    guardrailPolicyRef: input.guardrail?.name,
  };
}

/**
 * Create the tenant, or update it if it already exists. A brand-new
 * GuardrailPolicy is created first: the tenant only references it, and the
 * operator does not create one on the tenant's behalf.
 */
export async function saveTenant(input: TenantInput, isEdit: boolean): Promise<AITenant> {
  if (input.guardrail?.isNew) {
    const exists = (await listGuardrailPolicies()).items.some(g => g.metadata.name === input.guardrail!.name);
    if (!exists) await createGuardrailPolicy(input.guardrail.name, { displayName: input.guardrail.name, enabled: true });
  }
  const spec = toSpec(input);
  return isEdit
    ? updateAITenant(input.tenantName, spec)
    : createAITenant(input.tenantName, spec);
}
