import { operatorFetch } from './operator-config';
import type { AIWorkload, AIWorkloadSpec, AIWorkloadStatus, RegistryCredentials } from '../types/aiworkload-types';
import type {
  TokenFactoryDeployment, TokenFactoryDeploymentSpec, TokenFactoryDeploymentStatus,
  Group, GroupSpec, ModelAccessRule, ModelAccessRuleSpec,
  TokenQuotaPolicy, TokenQuotaPolicySpec, GuardrailPolicy, GuardrailPolicySpec,
  ApiKey,
} from '../types/token-factory-types';
import type { AITenant, AITenantSpec } from '../types/tenant-types';

/** Response of POST /api/v1/api-keys — `key` is shown once and never returned again. */
export interface IssuedApiKey {
  apiKey: { metadata: { name: string }; spec: { groupRef: string } };
  key:    string;
}

export function getSettings(): Promise<any> {
  return operatorFetch('/api/v1/settings');
}

export function putSettings(spec: any): Promise<any> {
  return operatorFetch('/api/v1/settings', {
    method: 'PUT',
    body:   JSON.stringify({ spec }),
  });
}

export function getRegistryCredentials(timeoutMs = 30000): Promise<RegistryCredentials> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  return operatorFetch('/api/v1/settings/registry-credentials', { signal: controller.signal })
    .finally(() => clearTimeout(timer));
}

export function createAIWorkload(
  namespace: string,
  name:      string,
  spec:      AIWorkloadSpec,
  status?:   AIWorkloadStatus,
): Promise<AIWorkload> {
  return operatorFetch(`/api/v1/namespaces/${ encodeURIComponent(namespace) }/aiworkloads`, {
    method: 'POST',
    body:   JSON.stringify({ metadata: { name }, spec, status }),
  });
}

export function updateAIWorkload(
  namespace: string,
  name:      string,
  spec:      AIWorkloadSpec,
  status?:   AIWorkloadStatus,
): Promise<AIWorkload> {
  return operatorFetch(
    `/api/v1/namespaces/${ encodeURIComponent(namespace) }/aiworkloads/${ encodeURIComponent(name) }`,
    {
      method: 'PATCH',
      body:   JSON.stringify({ metadata: { name }, spec, status }),
    },
  );
}

export function listAIWorkloads(): Promise<{ items: AIWorkload[] }> {
  return operatorFetch('/api/v1/aiworkloads');
}

export function deleteAIWorkload(namespace: string, name: string): Promise<void> {
  return operatorFetch(
    `/api/v1/namespaces/${ encodeURIComponent(namespace) }/aiworkloads/${ encodeURIComponent(name) }`,
    { method: 'DELETE' },
  );
}

export function createTokenFactoryDeployment(
  namespace: string,
  name:      string,
  spec:      TokenFactoryDeploymentSpec,
  status?:   TokenFactoryDeploymentStatus,
): Promise<TokenFactoryDeployment> {
  return operatorFetch(`/api/v1/namespaces/${ encodeURIComponent(namespace) }/tokenfactory-deployments`, {
    method: 'POST',
    body:   JSON.stringify({ metadata: { name }, spec, status }),
  });
}

export function updateTokenFactoryDeployment(
  namespace: string,
  name:      string,
  spec:      TokenFactoryDeploymentSpec,
  status?:   TokenFactoryDeploymentStatus,
): Promise<TokenFactoryDeployment> {
  return operatorFetch(
    `/api/v1/namespaces/${ encodeURIComponent(namespace) }/tokenfactory-deployments/${ encodeURIComponent(name) }`,
    {
      method: 'PATCH',
      body:   JSON.stringify({ metadata: { name }, spec, status }),
    },
  );
}

export function listTokenFactoryDeployments(): Promise<{ items: TokenFactoryDeployment[] }> {
  return operatorFetch('/api/v1/tokenfactory-deployments');
}

export function deleteTokenFactoryDeployment(namespace: string, name: string): Promise<void> {
  return operatorFetch(
    `/api/v1/namespaces/${ encodeURIComponent(namespace) }/tokenfactory-deployments/${ encodeURIComponent(name) }`,
    { method: 'DELETE' },
  );
}

// --- AITenant -----------------------------------------------------------
// Cluster-scoped CRUD — mirrors operator/internal/api/aitenant.go. The tenant
// is the only object the Tenants UI writes; its controller creates the child
// CRs the calls below this point deal with.

export function listAITenants(): Promise<{ items: AITenant[] }> {
  return operatorFetch('/api/v1/tenants');
}
export function getAITenant(name: string): Promise<AITenant> {
  return operatorFetch(`/api/v1/tenants/${ encodeURIComponent(name) }`);
}
export function createAITenant(name: string, spec: AITenantSpec): Promise<AITenant> {
  return operatorFetch('/api/v1/tenants', { method: 'POST', body: JSON.stringify({ metadata: { name }, spec }) });
}
export function updateAITenant(name: string, spec: AITenantSpec): Promise<AITenant> {
  return operatorFetch(`/api/v1/tenants/${ encodeURIComponent(name) }`, {
    method: 'PATCH', body: JSON.stringify({ metadata: { name }, spec }),
  });
}
export function deleteAITenant(name: string): Promise<void> {
  return operatorFetch(`/api/v1/tenants/${ encodeURIComponent(name) }`, { method: 'DELETE' });
}

// --- ApiKey -------------------------------------------------------------
// issueApiKey is the only call that ever returns a plaintext key; it is not
// stored anywhere and cannot be retrieved again (see internal/api/apikey.go).

export function issueApiKey(name: string, groupRef: string): Promise<IssuedApiKey> {
  return operatorFetch('/api/v1/api-keys', {
    method: 'POST', body: JSON.stringify({ metadata: { name }, spec: { groupRef } }),
  });
}
export function listApiKeys(): Promise<{ items: ApiKey[] }> {
  return operatorFetch('/api/v1/api-keys');
}
/**
 * Revoke or restore a key. The CR survives, so the record of what was issued
 * to whom survives with it; the controller refuses the key at the gateway.
 * spec.groupRef is fixed at issuance and is deliberately not sent.
 */
export function setApiKeyRevoked(name: string, revoked: boolean): Promise<ApiKey> {
  return operatorFetch(`/api/v1/api-keys/${ encodeURIComponent(name) }`, {
    method: 'PATCH', body: JSON.stringify({ metadata: { name }, spec: { revoked } }),
  });
}
/** Destroys the key at the gateway and the stored hash with it. Not reversible. */
export function deleteApiKey(name: string): Promise<void> {
  return operatorFetch(`/api/v1/api-keys/${ encodeURIComponent(name) }`, { method: 'DELETE' });
}

// --- Group / ModelAccessRule / TokenQuotaPolicy / GuardrailPolicy --------
// Cluster-scoped CRUD (no namespace segment) — mirror
// operator/internal/api/{group,modelaccessrule,tokenquotapolicy,guardrailpolicy}.go.

export function listGroups(): Promise<{ items: Group[] }> {
  return operatorFetch('/api/v1/groups');
}
export function getGroup(name: string): Promise<Group> {
  return operatorFetch(`/api/v1/groups/${ encodeURIComponent(name) }`);
}
export function createGroup(name: string, spec: GroupSpec): Promise<Group> {
  return operatorFetch('/api/v1/groups', { method: 'POST', body: JSON.stringify({ metadata: { name }, spec }) });
}
export function updateGroup(name: string, spec: GroupSpec): Promise<Group> {
  return operatorFetch(`/api/v1/groups/${ encodeURIComponent(name) }`, {
    method: 'PATCH', body: JSON.stringify({ metadata: { name }, spec }),
  });
}
export function deleteGroup(name: string): Promise<void> {
  return operatorFetch(`/api/v1/groups/${ encodeURIComponent(name) }`, { method: 'DELETE' });
}

export function listModelAccessRules(): Promise<{ items: ModelAccessRule[] }> {
  return operatorFetch('/api/v1/model-access-rules');
}
export function createModelAccessRule(name: string, spec: ModelAccessRuleSpec): Promise<ModelAccessRule> {
  return operatorFetch('/api/v1/model-access-rules', { method: 'POST', body: JSON.stringify({ metadata: { name }, spec }) });
}
export function updateModelAccessRule(name: string, spec: ModelAccessRuleSpec): Promise<ModelAccessRule> {
  return operatorFetch(`/api/v1/model-access-rules/${ encodeURIComponent(name) }`, {
    method: 'PATCH', body: JSON.stringify({ metadata: { name }, spec }),
  });
}
export function deleteModelAccessRule(name: string): Promise<void> {
  return operatorFetch(`/api/v1/model-access-rules/${ encodeURIComponent(name) }`, { method: 'DELETE' });
}

export function listTokenQuotaPolicies(): Promise<{ items: TokenQuotaPolicy[] }> {
  return operatorFetch('/api/v1/token-quota-policies');
}
export function createTokenQuotaPolicy(name: string, spec: TokenQuotaPolicySpec): Promise<TokenQuotaPolicy> {
  return operatorFetch('/api/v1/token-quota-policies', { method: 'POST', body: JSON.stringify({ metadata: { name }, spec }) });
}
export function updateTokenQuotaPolicy(name: string, spec: TokenQuotaPolicySpec): Promise<TokenQuotaPolicy> {
  return operatorFetch(`/api/v1/token-quota-policies/${ encodeURIComponent(name) }`, {
    method: 'PATCH', body: JSON.stringify({ metadata: { name }, spec }),
  });
}
export function deleteTokenQuotaPolicy(name: string): Promise<void> {
  return operatorFetch(`/api/v1/token-quota-policies/${ encodeURIComponent(name) }`, { method: 'DELETE' });
}

export function listGuardrailPolicies(): Promise<{ items: GuardrailPolicy[] }> {
  return operatorFetch('/api/v1/guardrail-policies');
}
export function createGuardrailPolicy(name: string, spec: GuardrailPolicySpec): Promise<GuardrailPolicy> {
  return operatorFetch('/api/v1/guardrail-policies', { method: 'POST', body: JSON.stringify({ metadata: { name }, spec }) });
}
export function updateGuardrailPolicy(name: string, spec: GuardrailPolicySpec): Promise<GuardrailPolicy> {
  return operatorFetch(`/api/v1/guardrail-policies/${ encodeURIComponent(name) }`, {
    method: 'PATCH', body: JSON.stringify({ metadata: { name }, spec }),
  });
}
export function deleteGuardrailPolicy(name: string): Promise<void> {
  return operatorFetch(`/api/v1/guardrail-policies/${ encodeURIComponent(name) }`, { method: 'DELETE' });
}

export function publishToFleetGit(bundleName: string, bundleYAML: string): Promise<{ commit: string }> {
  return operatorFetch('/api/v1/git/publish', {
    method: 'POST',
    body:   JSON.stringify({ bundleName, bundleYAML }),
  });
}

export function getVersion(timeoutMs = 5000): Promise<{ version: string; commit: string; chartVersion: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  return operatorFetch('/api/v1/version', { signal: controller.signal })
    .finally(() => clearTimeout(timer));
}

// Headroom over the operator's own 15s outbound fetch budget so a slow-but-
// successful upstream isn't aborted client-side just as the operator responds.
export function getCatalog(timeoutMs = 25000): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  return operatorFetch('/api/v1/catalog', { signal: controller.signal })
    .finally(() => clearTimeout(timer));
}

// Models catalog (vLLM recipes). Headroom over the operator's outbound fetch budget.
export function getModels(timeoutMs = 25000): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  return operatorFetch('/api/v1/models', { signal: controller.signal })
    .finally(() => clearTimeout(timer));
}

// HuggingFace model search, filtered by what the chosen engine can load
// (GGUF for llama.cpp, safetensors for vLLM). Headroom over the operator's
// outbound fetch budget, as above.
export function searchHuggingFaceModels(q: string, engine: string, timeoutMs = 25000): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const query = `q=${ encodeURIComponent(q) }&engine=${ encodeURIComponent(engine) }`;

  return operatorFetch(`/api/v1/hf/models?${ query }`, { signal: controller.signal })
    .finally(() => clearTimeout(timer));
}

// The quantisations a GGUF repository publishes, for the llama.cpp quant picker.
export function getHuggingFaceQuants(repo: string, timeoutMs = 25000): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const [owner, name] = repo.split('/');

  return operatorFetch(`/api/v1/hf/models/${ encodeURIComponent(owner) }/${ encodeURIComponent(name) }/quants`, { signal: controller.signal })
    .finally(() => clearTimeout(timer));
}

// Verified hardware configurations for one model (resolved on demand by the operator).
export function getModelConfigs(id: string, timeoutMs = 30000): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  return operatorFetch(`/api/v1/models/configs?id=${ encodeURIComponent(id) }`, { signal: controller.signal })
    .finally(() => clearTimeout(timer));
}

export interface ValidateOverride {
  userSecretRef?:  { name: string; key: string } | null;
  tokenSecretRef?: { name: string; key: string } | null;
  credSecretRef?:  { name: string; key: string } | null;
  repoURL?:        string;
  branch?:         string;
}

export interface ValidateRequest {
  targets?:   string[];
  overrides?: Record<string, ValidateOverride>;
}

export interface ValidateResult {
  target:     string;
  status:     'ok' | 'failed' | 'error' | 'skipped';
  host?:      string;
  message:    string;
  latencyMs?: number;
}

export interface ValidateResponse {
  results: ValidateResult[];
}

export function validateCredentials(body: ValidateRequest, timeoutMs = 20000): Promise<ValidateResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  return operatorFetch('/api/v1/settings/validate-credentials', {
    method: 'POST',
    body:   JSON.stringify(body),
    signal: controller.signal,
  }).finally(() => clearTimeout(timer));
}
