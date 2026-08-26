/*
Copyright 2025.

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

package v1alpha1

import (
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// AITenantPhase is the tenant's overall serving state, rolled up from the
// per-cluster phases of its models.
// +kubebuilder:validation:Enum=Pending;Running;Degraded;Failed
type AITenantPhase string

const (
	// AITenantPhasePending is nothing running yet.
	AITenantPhasePending AITenantPhase = "Pending"
	// AITenantPhaseRunning is every model running on every target cluster.
	AITenantPhaseRunning AITenantPhase = "Running"
	// AITenantPhaseDegraded is serving, but not everywhere.
	AITenantPhaseDegraded AITenantPhase = "Degraded"
	// AITenantPhaseFailed is nothing running and at least one failure.
	AITenantPhaseFailed AITenantPhase = "Failed"
)

// AITenantModel is one model the tenant serves. Each becomes one
// TokenFactoryDeployment; list order is the reply priority (first tried
// first), written to TokenFactoryDeploymentSpec.Priority.
type AITenantModel struct {
	// ModelId is the Models-catalog id (recipes.vllm.ai hf id) to serve.
	// +kubebuilder:validation:MinLength=1
	ModelId string `json:"modelId"`
	// Engine selects SUSE-curated vLLM, upstream vLLM, or CPU llama.cpp.
	// +kubebuilder:default=upstream-vllm
	// +optional
	Engine TokenFactoryEngine `json:"engine,omitempty"`
	// EngineVersion is required when Engine is a vLLM build; for llamacpp it
	// is the optional image tag.
	// +optional
	EngineVersion string `json:"engineVersion,omitempty"`
	// GGUFRepo is the HuggingFace GGUF repository ("user/repo[:quant]")
	// llama.cpp pulls with -hf. Required when Engine=llamacpp, must be empty
	// otherwise. See TokenFactoryDeploymentSpec.GGUFRepo for why this is
	// separate from ModelId.
	// +optional
	GGUFRepo string `json:"ggufRepo,omitempty"`
	// Precision is the serving dtype (e.g. bf16), passed as --dtype. Ignored
	// when Engine=llamacpp — GGUF quantisation carries the precision.
	// +optional
	Precision string `json:"precision,omitempty"`
	// MaxModelLen is the served context window, passed as --max-model-len
	// (vLLM) or --ctx-size (llama.cpp).
	// +kubebuilder:validation:Minimum=1
	// +optional
	MaxModelLen int32 `json:"maxModelLen,omitempty"`
	// GPUMemoryUtilization is the 0-1 fraction of GPU memory vLLM may use,
	// e.g. "0.9". A string, not a number, for the reason given on
	// TokenFactoryDeploymentSpec. Ignored when Engine=llamacpp.
	// +optional
	GPUMemoryUtilization string `json:"gpuMemoryUtilization,omitempty"`
	// TargetClusters narrows this model to a subset of
	// Placement.TargetClusters; empty means every cluster in the placement.
	// A tenant mixing engines needs this — a GPU vLLM model and a CPU
	// llama.cpp model belong on different clusters, and the placement alone
	// cannot say which is which.
	// +listType=set
	// +optional
	TargetClusters []string `json:"targetClusters,omitempty"`
}

// AITenantPlacement says where the tenant's models run. Sites (NetBox
// dcim.Site) join this in a later stage; for now placement is by Rancher
// cluster ID.
type AITenantPlacement struct {
	// TargetClusters are the Rancher cluster IDs to serve from, including
	// the "local" sentinel.
	// +kubebuilder:validation:MinItems=1
	// +listType=set
	TargetClusters []string `json:"targetClusters"`
	// NodesPerCluster is the Ray worker node count per cluster.
	// +kubebuilder:validation:Minimum=1
	// +kubebuilder:default=1
	// +optional
	NodesPerCluster int32 `json:"nodesPerCluster,omitempty"`
	// GPUPerNode is the GPU count requested per node.
	// +kubebuilder:validation:Minimum=1
	// +kubebuilder:default=1
	// +optional
	GPUPerNode int32 `json:"gpuPerNode,omitempty"`
}

// AITenantQuota is the token budget applied to a rule's group.
type AITenantQuota struct {
	// LimitTokens is the token budget for one window.
	// +kubebuilder:validation:Minimum=1
	LimitTokens int64 `json:"limitTokens"`
	// Window is the reset cadence (weekly or monthly).
	Window TokenQuotaWindow `json:"window"`
	// ResetDay is the day-of-week (0=Sunday..6=Saturday, weekly) or
	// day-of-month (1-28, monthly) the window resets on.
	// +kubebuilder:validation:Minimum=0
	// +kubebuilder:validation:Maximum=28
	// +optional
	ResetDay int32 `json:"resetDay,omitempty"`
}

// AITenantRule grants one group access to a subset of the tenant's models,
// optionally under a token quota.
type AITenantRule struct {
	// GroupRef is the Group this rule applies to. The group is created if it
	// does not exist yet.
	// +kubebuilder:validation:MinLength=1
	GroupRef string `json:"groupRef"`
	// Members are the user IDs or emails written onto the Group. Groups are
	// admin-entered lists for now, not Rancher/LDAP principals.
	// +optional
	// +listType=set
	Members []string `json:"members,omitempty"`
	// ModelIds is this group's subset of spec.models — not every group gets
	// every model the tenant serves.
	// +kubebuilder:validation:MinItems=1
	// +listType=set
	ModelIds []string `json:"modelIds"`
	// Quota optionally caps the group's token consumption.
	// +optional
	Quota *AITenantQuota `json:"quota,omitempty"`
}

// AITenantBilling carries the attributes that make a tenant chargeable.
// Recorded and surfaced in the UI; no billing system consumes them yet.
type AITenantBilling struct {
	// CostCentre is the internal account usage is charged to.
	// +optional
	CostCentre string `json:"costCentre,omitempty"`
	// BillingRef is an external billing-system identifier for this tenant.
	// +optional
	BillingRef string `json:"billingRef,omitempty"`
}

// AITenantSpec defines a tenant: one customer — an application or group of
// applications — served through a single OpenAI-compatible endpoint, with its
// own models, access rules, quota and billing attributes.
//
// A tenant is the user-facing object; the TokenFactoryDeployment, Group,
// ModelAccessRule and TokenQuotaPolicy CRs it produces are implementation
// detail owned by its controller.
type AITenantSpec struct {
	// DisplayName is the human-readable tenant name.
	// +kubebuilder:validation:MinLength=1
	DisplayName string `json:"displayName"`
	// Description is an optional human-readable description.
	// +optional
	Description string `json:"description,omitempty"`
	// Billing carries cost-centre and billing-reference attributes.
	// +optional
	Billing AITenantBilling `json:"billing,omitempty"`
	// TargetNamespace is the namespace on the target clusters this tenant's
	// models are served in — its isolation boundary. Defaults to
	// "tenant-<name>".
	// +optional
	TargetNamespace string `json:"targetNamespace,omitempty"`
	// Placement says which clusters serve the tenant, and how much hardware
	// each gives it.
	Placement AITenantPlacement `json:"placement"`
	// Models are the models the tenant serves, in reply-priority order.
	// +kubebuilder:validation:MinItems=1
	Models []AITenantModel `json:"models"`
	// Rules grant groups access to subsets of those models.
	// +optional
	Rules []AITenantRule `json:"rules,omitempty"`
	// GuardrailPolicyRef optionally references a GuardrailPolicy applied to
	// every rule. Placeholder — nothing enforces it yet.
	// +optional
	GuardrailPolicyRef string `json:"guardrailPolicyRef,omitempty"`
}

// AITenantModelStatus is the rollup for one of the tenant's models.
type AITenantModelStatus struct {
	// ModelId is the model this entry describes.
	// +kubebuilder:validation:MinLength=1
	ModelId string `json:"modelId"`
	// DeploymentName is the TokenFactoryDeployment serving it.
	// +optional
	DeploymentName string `json:"deploymentName,omitempty"`
	// Phase is the model's state across all target clusters.
	// +optional
	Phase AITenantPhase `json:"phase,omitempty"`
}

// AITenantGroupUsage mirrors a group's TokenQuotaPolicy status so the tenant
// list can show consumption without a second round of lookups.
type AITenantGroupUsage struct {
	// GroupRef is the group the usage belongs to.
	// +kubebuilder:validation:MinLength=1
	GroupRef string `json:"groupRef"`
	// UsedTokens is the tokens consumed in the current window.
	// +optional
	UsedTokens int64 `json:"usedTokens,omitempty"`
	// LimitTokens is the window budget.
	// +optional
	LimitTokens int64 `json:"limitTokens,omitempty"`
	// UsagePercent is UsedTokens/LimitTokens*100, rounded down.
	// +optional
	UsagePercent int32 `json:"usagePercent,omitempty"`
	// Phase is the quota's escalating evaluation phase; "blocked" means the
	// group's keys are refused at the gateway.
	// +optional
	Phase TokenQuotaPhase `json:"phase,omitempty"`
}

// AITenantStatus defines the observed state of an AITenant.
type AITenantStatus struct {
	// Phase is the tenant's overall serving state.
	// +optional
	Phase AITenantPhase `json:"phase,omitempty"`
	// EndpointURL is the single OpenAI-compatible endpoint the tenant's API
	// keys authenticate against, in in-cluster DNS. Always set; reachable only
	// from workloads running in the cluster.
	// +optional
	EndpointURL string `json:"endpointUrl,omitempty"`
	// ExternalEndpointURL is the same endpoint as reachable from outside the
	// cluster. Empty when the router is not published and no public URL is
	// configured, which is the default — an absent value means "there is no
	// external address", not "it is unknown".
	// +optional
	ExternalEndpointURL string `json:"externalEndpointUrl,omitempty"`
	// Models is the per-model rollup.
	// +optional
	Models []AITenantModelStatus `json:"models,omitempty"`
	// ClusterStatuses is the per-cluster rollup across every model.
	// +optional
	ClusterStatuses []TokenFactoryClusterStatus `json:"clusterStatuses,omitempty"`
	// Usage is the per-group quota rollup.
	// +optional
	Usage []AITenantGroupUsage `json:"usage,omitempty"`
	// ApiKeyNames are the ApiKeys issued for this tenant's groups.
	// +optional
	// +listType=set
	ApiKeyNames []string `json:"apiKeyNames,omitempty"`
	// Conditions represent the latest observations of the tenant state.
	// +optional
	Conditions []metav1.Condition `json:"conditions,omitempty"`
	// ObservedGeneration is the generation observed by the controller.
	// +kubebuilder:validation:Minimum=0
	// +optional
	ObservedGeneration int64 `json:"observedGeneration,omitempty"`
}

// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:resource:scope=Cluster,shortName=aitenant
// +kubebuilder:printcolumn:name="Display Name",type=string,JSONPath=`.spec.displayName`
// +kubebuilder:printcolumn:name="Phase",type=string,JSONPath=`.status.phase`
// +kubebuilder:printcolumn:name="Endpoint",type=string,JSONPath=`.status.endpointUrl`
// +kubebuilder:printcolumn:name="Age",type=date,JSONPath=`.metadata.creationTimestamp`

// AITenant is the Schema for the aitenants API (Token Factory).
type AITenant struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`
	// +optional
	Spec AITenantSpec `json:"spec,omitempty"`
	// +optional
	Status AITenantStatus `json:"status,omitempty"`
}

// +kubebuilder:object:root=true

// AITenantList contains a list of AITenant.
type AITenantList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []AITenant `json:"items"`
}

func init() {
	SchemeBuilder.Register(&AITenant{}, &AITenantList{})
}
