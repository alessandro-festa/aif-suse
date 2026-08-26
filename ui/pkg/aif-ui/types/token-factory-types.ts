// pkg/aif-ui/types/token-factory-types.ts
// Mirrors operator/api/v1alpha1/tokenfactorydeployment_types.go (Token Factory
// masterplan D5/Phase 2). Kept separate from aiworkload-types.ts: this is a
// distinct CRD, not a variant of AIWorkload.
export type TokenFactoryEngine = 'suse-vllm' | 'upstream-vllm' | 'llamacpp';
export type TokenFactoryClusterPhase = 'Pending' | 'Running' | 'Failed';

export interface TokenFactoryDeploymentSpec {
  modelId:              string;
  targetNamespace:      string;
  engine:               TokenFactoryEngine;
  engineVersion?:       string;
  /** HuggingFace GGUF repo ("user/repo[:quant]"); llamacpp only. */
  ggufRepo?:            string;
  targetClusters:       string[];
  nodesPerCluster?:     number;
  gpuPerNode?:          number;
  precision?:           string;
  maxModelLen?:         number;
  /** 0-1 fraction as a string, e.g. "0.9" (see the Go type's own comment for why). */
  gpuMemoryUtilization?: string;
  /**
   * Order relative to sibling deployments in the same setup (lower tries
   * first). Captured now as data for the future LiteLLM-based meta-gateway
   * (masterplan Phase 3) — AIBrix has no cross-model fallback concept, only
   * per-model replica routing. NOT YET CONSUMED by anything.
   */
  priority?: number;
}

export interface TokenFactoryClusterStatus {
  clusterId:              string;
  phase?:                 TokenFactoryClusterPhase;
  aibrixGatewayEndpoint?: string;
  message?:               string;
}

export interface TokenFactoryDeploymentStatus {
  clusterStatuses?:    TokenFactoryClusterStatus[];
  conditions?:         any[];
  observedGeneration?: number;
}

export interface TokenFactoryDeployment {
  apiVersion: string;
  kind:       string;
  metadata:   { name: string; namespace: string };
  spec:       TokenFactoryDeploymentSpec;
  status?:    TokenFactoryDeploymentStatus;
}

// --- Group / ModelAccessRule / TokenQuotaPolicy / GuardrailPolicy --------
// Cluster-scoped (no namespace) — mirror operator/api/v1alpha1/{group,
// modelaccessrule,tokenquotapolicy,guardrailpolicy}_types.go.

export interface GroupSpec {
  displayName: string;
  members?:    string[];
  description?: string;
}

export interface Group {
  apiVersion: string;
  kind:       string;
  metadata:   { name: string };
  spec:       GroupSpec;
}

export interface ApiKeySpec {
  groupRef: string;
  /** Set to refuse the key at the gateway without destroying the record of it. */
  revoked?: boolean;
}

export interface ApiKeyStatus {
  /** Blocked at the gateway — by spec.revoked, an exhausted quota, or no model access. */
  blocked?:    boolean;
  models?:     string[];
  conditions?: any[];
}

export interface ApiKey {
  apiVersion: string;
  kind:       string;
  metadata:   { name: string };
  spec:       ApiKeySpec;
  status?:    ApiKeyStatus;
}

export interface ModelAccessRuleSpec {
  groupRef:            string;
  modelIds:            string[];
  guardrailPolicyRef?: string;
}

export interface ModelAccessRule {
  apiVersion: string;
  kind:       string;
  metadata:   { name: string };
  spec:       ModelAccessRuleSpec;
  status?:    { conditions?: any[]; observedGeneration?: number };
}

export type TokenQuotaWindow = 'weekly' | 'monthly';
export type TokenQuotaPhase = 'normal' | 'elevated' | 'critical' | 'blocked';

export interface TokenQuotaPolicySpec {
  groupRef:    string;
  limitTokens: number;
  window:      TokenQuotaWindow;
  resetDay?:   number;
}

export interface TokenQuotaPolicyStatus {
  usedTokens?:    number;
  usagePercent?:  number;
  phase?:         TokenQuotaPhase;
  windowStart?:   string;
  windowEnd?:     string;
  lastEvaluated?: string;
}

export interface TokenQuotaPolicy {
  apiVersion: string;
  kind:       string;
  metadata:   { name: string };
  spec:       TokenQuotaPolicySpec;
  status?:    TokenQuotaPolicyStatus;
}

export interface GuardrailPolicySpec {
  displayName: string;
  enabled?:    boolean;
}

export interface GuardrailPolicy {
  apiVersion: string;
  kind:       string;
  metadata:   { name: string };
  spec:       GuardrailPolicySpec;
}
