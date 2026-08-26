// pkg/aif-ui/types/tenant-types.ts
// Mirrors operator/api/v1alpha1/aitenant_types.go. A tenant is one customer —
// an application or group of applications — served through the Token Factory's
// single endpoint. It is the only object this UI creates; the operator fans it
// out into the TokenFactoryDeployment / Group / ModelAccessRule /
// TokenQuotaPolicy CRs that token-factory-types.ts describes.
import type {
  TokenFactoryEngine, TokenFactoryClusterStatus, TokenQuotaWindow, TokenQuotaPhase,
} from './token-factory-types';

export type AITenantPhase = 'Pending' | 'Running' | 'Degraded' | 'Failed';

export interface AITenantModel {
  modelId:               string;
  engine?:               TokenFactoryEngine;
  engineVersion?:        string;
  /** HuggingFace GGUF repo ("user/repo[:quant]"); llamacpp only. */
  ggufRepo?:             string;
  precision?:            string;
  maxModelLen?:          number;
  /** 0-1 fraction as a string, e.g. "0.9". */
  gpuMemoryUtilization?: string;
  /** Subset of placement.targetClusters; empty means all of them. */
  targetClusters?:       string[];
}

export interface AITenantPlacement {
  targetClusters:   string[];
  nodesPerCluster?: number;
  gpuPerNode?:      number;
}

export interface AITenantQuota {
  limitTokens: number;
  window:      TokenQuotaWindow;
  resetDay?:   number;
}

export interface AITenantRule {
  groupRef: string;
  members?: string[];
  /** This group's subset of spec.models — not every group gets every model. */
  modelIds: string[];
  quota?:   AITenantQuota;
}

export interface AITenantBilling {
  costCentre?: string;
  billingRef?: string;
}

export interface AITenantSpec {
  displayName:         string;
  description?:        string;
  billing?:            AITenantBilling;
  /** Isolation boundary on the target clusters; defaults to "tenant-<name>". */
  targetNamespace?:    string;
  placement:           AITenantPlacement;
  /** In reply-priority order (first tried first). */
  models:              AITenantModel[];
  rules?:              AITenantRule[];
  guardrailPolicyRef?: string;
}

export interface AITenantModelStatus {
  modelId:         string;
  deploymentName?: string;
  phase?:          AITenantPhase;
}

export interface AITenantGroupUsage {
  groupRef:      string;
  usedTokens?:   number;
  limitTokens?:  number;
  usagePercent?: number;
  phase?:        TokenQuotaPhase;
}

export interface AITenantStatus {
  phase?:              AITenantPhase;
  /** In-cluster DNS; always set, reachable only from inside the cluster. */
  endpointUrl?:        string;
  /** Reachable from outside; empty means the router is not published. */
  externalEndpointUrl?: string;
  models?:             AITenantModelStatus[];
  clusterStatuses?:    TokenFactoryClusterStatus[];
  usage?:              AITenantGroupUsage[];
  apiKeyNames?:        string[];
  conditions?:         any[];
  observedGeneration?: number;
}

export interface AITenant {
  apiVersion: string;
  kind:       string;
  metadata:   { name: string };
  spec:       AITenantSpec;
  status?:    AITenantStatus;
}
