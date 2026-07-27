import type { ModelCatalogEntry } from '../types/model-catalog';
import type {
  TokenFactoryDeployment, TokenFactoryDeploymentSpec, TokenFactoryClusterPhase,
  Group, ModelAccessRule, TokenQuotaWindow,
} from '../types/token-factory-types';
import {
  listTokenFactoryDeployments, createTokenFactoryDeployment, updateTokenFactoryDeployment,
  listModelAccessRules, createModelAccessRule, updateModelAccessRule,
  listGroups, getGroup, createGroup, updateGroup,
  listTokenQuotaPolicies, createTokenQuotaPolicy, updateTokenQuotaPolicy,
  listGuardrailPolicies, createGuardrailPolicy, updateGuardrailPolicy,
} from '../utils/operator-api';

/**
 * Token Factory setup: the unit the combined wizard (Clusters/Nodes → Rules →
 * Models → Guardrails → Review) creates and edits. Not a new CRD — a named
 * group of existing CRD instances (see token-factory-masterplan Phase 2,
 * revised): one TokenFactoryDeployment per model (named
 * "<setupName>--<modelSlug>"), one or more Group + TokenQuotaPolicy (Rules),
 * one ModelAccessRule per group, and an optional GuardrailPolicy. Setups are
 * discovered by grouping TokenFactoryDeployment names on the "<setupName>--"
 * prefix — no separate lookup endpoint needed.
 */

const SETUP_SEPARATOR = '--';

export function slugifyModelId(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
}

function deploymentName(setupName: string, modelId: string): string {
  return `${ setupName }${ SETUP_SEPARATOR }${ slugifyModelId(modelId) }`;
}

function accessRuleName(setupName: string, groupName: string): string {
  return `${ setupName }${ SETUP_SEPARATOR }${ groupName }-access`;
}

function quotaPolicyName(groupName: string): string {
  return `${ groupName }-quota`;
}

export interface TokenFactoryRuleInput {
  groupName: string;
  isNewGroup: boolean;
  /** Only used when isNewGroup. */
  members: string[];
  /** Subset of the setup's modelIds this group may call — not every group gets every model. */
  modelIds: string[];
  quotaLimitTokens?: number;
  quotaWindow?: TokenQuotaWindow;
}

export interface TokenFactoryGuardrailInput {
  name: string;
  isNew: boolean;
  enabled: boolean;
}

export interface TokenFactorySetupInput {
  setupName: string;
  namespace: string;
  targetClusters: string[];
  nodesPerCluster: number;
  gpuPerNode: number;
  engineVersion: string;
  precision: string;
  maxModelLen: number;
  gpuMemoryUtilization: number;
  modelIds: string[];
  rules: TokenFactoryRuleInput[];
  guardrail?: TokenFactoryGuardrailInput;
}

export interface TokenFactorySetupSummary {
  name: string;
  modelIds: string[];
  targetClusters: string[];
  phase: 'Pending' | 'Running' | 'Failed' | 'Degraded';
  groupNames: string[];
  guardrailName?: string;
}

function deploymentsBySetup(deployments: TokenFactoryDeployment[]): Map<string, TokenFactoryDeployment[]> {
  const bySetup = new Map<string, TokenFactoryDeployment[]>();
  for (const d of deployments) {
    const sep = d.metadata.name.indexOf(SETUP_SEPARATOR);
    if (sep < 0) continue; // not a Token Factory setup deployment
    const setupName = d.metadata.name.slice(0, sep);
    const list = bySetup.get(setupName) || [];
    list.push(d);
    bySetup.set(setupName, list);
  }
  return bySetup;
}

/** ModelAccessRules belonging to one setup, matched by the "<setupName>--" name
 * prefix (the same convention TokenFactoryDeployment names use) — precise, unlike
 * matching by model-id overlap, which could false-positive across setups sharing a model. */
function rulesForSetup(rules: ModelAccessRule[], setupName: string): ModelAccessRule[] {
  const prefix = `${ setupName }${ SETUP_SEPARATOR }`;
  return rules.filter(r => r.metadata.name.startsWith(prefix));
}

function derivePhase(clusterPhases: (TokenFactoryClusterPhase | undefined)[]): TokenFactorySetupSummary['phase'] {
  if (!clusterPhases.length) return 'Pending';
  const running = clusterPhases.filter(p => p === 'Running').length;
  const failed = clusterPhases.filter(p => p === 'Failed').length;
  const pending = clusterPhases.length - running - failed;
  if (failed === 0 && pending === 0) return 'Running';
  if (running === 0 && failed === 0) return 'Pending';
  if (running === 0 && pending === 0) return 'Failed';
  return 'Degraded';
}

/** List every existing Token Factory setup for the landing dashboard. */
export async function listTokenFactorySetups(): Promise<TokenFactorySetupSummary[]> {
  const [{ items: deployments }, { items: rules }] = await Promise.all([
    listTokenFactoryDeployments(),
    listModelAccessRules().catch(() => ({ items: [] as ModelAccessRule[] })),
  ]);

  const bySetup = deploymentsBySetup(deployments);
  const summaries: TokenFactorySetupSummary[] = [];
  for (const [name, deps] of bySetup) {
    const modelIds = deps.map(d => d.spec.modelId);
    const targetClusters = deps[0]?.spec.targetClusters || [];
    const clusterPhases = deps.flatMap(d => (d.status?.clusterStatuses || []).map(s => s.phase));
    const setupRules = rulesForSetup(rules, name);
    const groupNames = Array.from(new Set(setupRules.map(r => r.spec.groupRef)));
    const guardrailName = setupRules.find(r => r.spec.guardrailPolicyRef)?.spec.guardrailPolicyRef;
    summaries.push({ name, modelIds, targetClusters, phase: derivePhase(clusterPhases), groupNames, guardrailName });
  }
  return summaries.sort((a, b) => a.name.localeCompare(b.name));
}

/** Full detail for the edit flow: pre-fills every wizard step. */
export async function getTokenFactorySetup(setupName: string): Promise<TokenFactorySetupInput | null> {
  const [{ items: deployments }, { items: rules }] = await Promise.all([
    listTokenFactoryDeployments(),
    listModelAccessRules(),
  ]);
  const deps = deploymentsBySetup(deployments).get(setupName);
  if (!deps || !deps.length) return null;

  // Sort by priority so the edit flow restores the same reply-order the user
  // set (see TokenFactoryDeploymentSpec.priority — not consumed yet, but
  // must round-trip correctly once something does consume it).
  deps.sort((a, b) => (a.spec.priority ?? 0) - (b.spec.priority ?? 0));
  const first = deps[0];
  const modelIds = deps.map(d => d.spec.modelId);
  const setupRules = rulesForSetup(rules, setupName);
  const guardrailName = setupRules.find(r => r.spec.guardrailPolicyRef)?.spec.guardrailPolicyRef;

  const [groupObjs, quotaList] = await Promise.all([
    Promise.all(setupRules.map(r => getGroup(r.spec.groupRef).catch(() => null))),
    listTokenQuotaPolicies().catch(() => ({ items: [] })),
  ]);

  const rulesInput: TokenFactoryRuleInput[] = setupRules.map((rule, i) => {
    const g = groupObjs[i] as Group | null;
    const groupName = rule.spec.groupRef;
    const quota = quotaList.items.find(q => q.spec.groupRef === groupName);
    return {
      groupName,
      isNewGroup: false,
      members: g?.spec.members || [],
      modelIds: rule.spec.modelIds,
      quotaLimitTokens: quota?.spec.limitTokens,
      quotaWindow: quota?.spec.window,
    };
  });

  return {
    setupName,
    namespace: first.spec.targetNamespace,
    targetClusters: first.spec.targetClusters,
    nodesPerCluster: first.spec.nodesPerCluster || 1,
    gpuPerNode: first.spec.gpuPerNode || 1,
    engineVersion: first.spec.engineVersion || '',
    precision: first.spec.precision || 'bf16',
    maxModelLen: first.spec.maxModelLen || 4096,
    gpuMemoryUtilization: Number(first.spec.gpuMemoryUtilization || '0.9'),
    modelIds,
    rules: rulesInput,
    guardrail: guardrailName ? { name: guardrailName, isNew: false, enabled: true } : undefined,
  };
}

/** Create or update every resource a Token Factory setup is made of. */
export async function deployTokenFactorySetup(input: TokenFactorySetupInput): Promise<void> {
  // 1. Rules: Group + optional TokenQuotaPolicy per rule.
  const existingGroupNames = new Set((await listGroups()).items.map(g => g.metadata.name));
  for (const rule of input.rules) {
    const spec = { displayName: rule.groupName, members: rule.isNewGroup ? rule.members : undefined };
    if (existingGroupNames.has(rule.groupName)) {
      if (rule.isNewGroup) await updateGroup(rule.groupName, spec as any);
    } else {
      await createGroup(rule.groupName, { displayName: rule.groupName, members: rule.members });
    }
    if (rule.quotaLimitTokens && rule.quotaWindow) {
      const qName = quotaPolicyName(rule.groupName);
      const existingQuota = (await listTokenQuotaPolicies()).items.some(q => q.metadata.name === qName);
      const qSpec = { groupRef: rule.groupName, limitTokens: rule.quotaLimitTokens, window: rule.quotaWindow };
      if (existingQuota) await updateTokenQuotaPolicy(qName, qSpec);
      else await createTokenQuotaPolicy(qName, qSpec);
    }
  }

  // 2. Guardrail (placeholder — no enforcement, see token-factory-masterplan D4).
  if (input.guardrail) {
    const gSpec = { displayName: input.guardrail.name, enabled: input.guardrail.enabled };
    const existingGuardrails = (await listGuardrailPolicies()).items.some(g => g.metadata.name === input.guardrail!.name);
    if (existingGuardrails) await updateGuardrailPolicy(input.guardrail.name, gSpec);
    else await createGuardrailPolicy(input.guardrail.name, gSpec);
  }

  // 3. One TokenFactoryDeployment per model. input.modelIds order is the
  //    user's reply-priority (lower index = tried first) — see
  //    TokenFactoryDeploymentSpec.priority (not consumed by anything yet).
  const existingDeploymentNames = new Set((await listTokenFactoryDeployments()).items.map(d => d.metadata.name));
  for (const [priority, modelId] of input.modelIds.entries()) {
    const name = deploymentName(input.setupName, modelId);
    const spec: TokenFactoryDeploymentSpec = {
      modelId,
      targetNamespace: input.namespace,
      engine: 'upstream-vllm',
      engineVersion: input.engineVersion,
      targetClusters: input.targetClusters,
      nodesPerCluster: input.nodesPerCluster,
      gpuPerNode: input.gpuPerNode,
      precision: input.precision,
      maxModelLen: input.maxModelLen,
      gpuMemoryUtilization: String(input.gpuMemoryUtilization),
      priority,
    };
    if (existingDeploymentNames.has(name)) await updateTokenFactoryDeployment(input.namespace, name, spec);
    else await createTokenFactoryDeployment(input.namespace, name, spec);
  }

  // 4. One ModelAccessRule per group, scoped to that group's own model subset
  //    (not every group gets every model in the setup).
  const existingRuleNames = new Set((await listModelAccessRules()).items.map(r => r.metadata.name));
  for (const rule of input.rules) {
    const name = accessRuleName(input.setupName, rule.groupName);
    const spec = {
      groupRef: rule.groupName,
      modelIds: rule.modelIds,
      guardrailPolicyRef: input.guardrail?.name,
    };
    if (existingRuleNames.has(name)) await updateModelAccessRule(name, spec);
    else await createModelAccessRule(name, spec);
  }
}

/** Look up catalog entries for a set of model ids (for the Review step summary). */
export function pickModels(catalog: ModelCatalogEntry[], modelIds: string[]): ModelCatalogEntry[] {
  const set = new Set(modelIds);
  return catalog.filter(m => set.has(m.id));
}
