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

// TokenFactoryEngine selects the inference engine used to serve a model.
// Multi-node serving via AIBrix requires a newer vLLM than the AppCo chart's
// pinned build, so the user chooses explicitly per deployment. The engine also
// decides the accelerator: the two vLLM values render a GPU RayClusterFleet,
// llamacpp renders a CPU-only Deployment. This is deliberately one field
// rather than an orthogonal "accelerator" field, so no invalid combination
// (e.g. CPU + Ray tensor parallelism) is representable.
// +kubebuilder:validation:Enum=suse-vllm;upstream-vllm;llamacpp
type TokenFactoryEngine string

const (
	TokenFactoryEngineSUSEVLLM     TokenFactoryEngine = "suse-vllm"
	TokenFactoryEngineUpstreamVLLM TokenFactoryEngine = "upstream-vllm"
	// TokenFactoryEngineLlamaCPP serves GGUF models on CPU via llama.cpp's
	// OpenAI-compatible server. Multi-node tensor parallelism is meaningless
	// without GPUs, so this path renders a plain Deployment, not a
	// RayClusterFleet; AIBrix routes to any pod carrying the two
	// model.aibrix.ai routing labels.
	TokenFactoryEngineLlamaCPP TokenFactoryEngine = "llamacpp"
)

// TokenFactoryClusterPhase is the per-cluster AIBrix deployment phase.
// +kubebuilder:validation:Enum=Pending;Running;Failed
type TokenFactoryClusterPhase string

const (
	TokenFactoryClusterPhasePending TokenFactoryClusterPhase = "Pending"
	TokenFactoryClusterPhaseRunning TokenFactoryClusterPhase = "Running"
	TokenFactoryClusterPhaseFailed  TokenFactoryClusterPhase = "Failed"
)

// TokenFactoryDeploymentSpec defines the desired state of a
// TokenFactoryDeployment: one model, served multi-node via AIBrix, across
// one or more clusters, unified behind the Token Factory meta-gateway.
type TokenFactoryDeploymentSpec struct {
	// ModelId is the Models-catalog id (recipes.vllm.ai hf id) being served.
	// +kubebuilder:validation:MinLength=1
	ModelId string `json:"modelId"`
	// TargetNamespace is the namespace on target clusters the RayClusterFleet
	// and its Service/HTTPRoute are created in (same idea as
	// AIWorkloadSpec.TargetNamespace).
	// +kubebuilder:validation:MinLength=1
	TargetNamespace string `json:"targetNamespace"`
	// Engine selects SUSE-curated vLLM, upstream vLLM, or CPU llama.cpp.
	Engine TokenFactoryEngine `json:"engine"`
	// EngineVersion is required when Engine is a vLLM build (validated by
	// tokenfactory.ValidateTenant). For llamacpp it is the llama.cpp image tag
	// and is optional — empty means the rolling "server" tag.
	// +optional
	EngineVersion string `json:"engineVersion,omitempty"`
	// GGUFRepo is the HuggingFace GGUF repository llama.cpp pulls with -hf,
	// as "user/repo" or "user/repo:quant" (the quant is a case-insensitive
	// filename match, defaulting to Q4_K_M). Required when Engine=llamacpp,
	// and must be empty otherwise.
	//
	// This is separate from ModelId because catalog ids are safetensors repos
	// while llama.cpp needs a GGUF one — usually republished under a different
	// owner. Keeping them apart leaves ModelId as the caller-visible model name
	// the LiteLLM router renders into model_name, so it never degrades into a
	// quantisation string.
	// +optional
	GGUFRepo string `json:"ggufRepo,omitempty"`
	// TargetClusters are the Rancher cluster IDs to deploy to (same shape as
	// AIWorkloadSpec.TargetClusters, including the "local" sentinel).
	// +kubebuilder:validation:MinItems=1
	// +listType=set
	TargetClusters []string `json:"targetClusters"`
	// NodesPerCluster is the Ray worker node count per cluster
	// (RayClusterFleet). On the llamacpp path there is no Ray cluster, so it
	// is the Deployment's replica count instead.
	// +kubebuilder:validation:Minimum=1
	// +kubebuilder:default=1
	// +optional
	NodesPerCluster int32 `json:"nodesPerCluster,omitempty"`
	// GPUPerNode is the GPU count requested per node. Ignored when
	// Engine=llamacpp, which requests no GPUs at all.
	// +kubebuilder:validation:Minimum=1
	// +kubebuilder:default=1
	// +optional
	GPUPerNode int32 `json:"gpuPerNode,omitempty"`
	// Precision is the serving dtype (e.g. bf16, fp16); passed to vLLM as
	// --dtype. Mirrors VllmSelections.precision on the single-node AppCo path.
	// Ignored when Engine=llamacpp — GGUF quantisation carries the precision,
	// selected via the quant suffix on GGUFRepo.
	// +optional
	Precision string `json:"precision,omitempty"`
	// MaxModelLen is the served context window; passed to vLLM as
	// --max-model-len, and to llama.cpp as --ctx-size.
	// +kubebuilder:validation:Minimum=1
	// +optional
	MaxModelLen int32 `json:"maxModelLen,omitempty"`
	// GPUMemoryUtilization is the 0-1 fraction of GPU memory vLLM may use,
	// e.g. "0.9"; passed as --gpu-memory-utilization. A string (not a
	// number) — controller-gen flags raw floats in CRD schemas as
	// cross-language-unsafe. Ignored when Engine=llamacpp.
	// +optional
	GPUMemoryUtilization string `json:"gpuMemoryUtilization,omitempty"`
	// Priority orders this model relative to sibling TokenFactoryDeployments
	// in the same Token Factory setup (lower tries first). Captured now as
	// data for the future meta-gateway (masterplan Phase 3, expected to be a
	// LiteLLM Router fronting AIBrix — AIBrix itself has no cross-model
	// fallback concept, only per-model replica routing). NOT YET CONSUMED:
	// no component reads this field today.
	// +optional
	Priority int32 `json:"priority,omitempty"`
}

// TokenFactoryClusterStatus tracks per-cluster AIBrix deployment outcome,
// mirroring AIWorkloadClusterStatus.
type TokenFactoryClusterStatus struct {
	// ClusterID is the Rancher cluster ID.
	// +kubebuilder:validation:MinLength=1
	ClusterID string `json:"clusterId"`
	// Phase is the deployment outcome for this cluster.
	// +optional
	Phase TokenFactoryClusterPhase `json:"phase,omitempty"`
	// AIBrixGatewayEndpoint is this cluster's AIBrix gateway address, once
	// Running, registered with the Token Factory meta-gateway.
	// +optional
	AIBrixGatewayEndpoint string `json:"aibrixGatewayEndpoint,omitempty"`
	// Message provides additional detail.
	// +optional
	Message string `json:"message,omitempty"`
}

// TokenFactoryDeploymentStatus defines the observed state of a TokenFactoryDeployment.
type TokenFactoryDeploymentStatus struct {
	// ClusterStatuses tracks per-cluster deployment outcome.
	// +optional
	ClusterStatuses []TokenFactoryClusterStatus `json:"clusterStatuses,omitempty"`
	// Conditions represent the latest observations of the deployment state.
	// +optional
	Conditions []metav1.Condition `json:"conditions,omitempty"`
	// ObservedGeneration is the generation observed by the controller.
	// +kubebuilder:validation:Minimum=0
	// +optional
	ObservedGeneration int64 `json:"observedGeneration,omitempty"`
}

// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:resource:scope=Namespaced,shortName=tfdeploy
// +kubebuilder:printcolumn:name="Model",type=string,JSONPath=`.spec.modelId`
// +kubebuilder:printcolumn:name="Engine",type=string,JSONPath=`.spec.engine`
// +kubebuilder:printcolumn:name="Age",type=date,JSONPath=`.metadata.creationTimestamp`

// TokenFactoryDeployment is the Schema for the tokenfactorydeployments API.
type TokenFactoryDeployment struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`
	// +optional
	Spec TokenFactoryDeploymentSpec `json:"spec,omitempty"`
	// +optional
	Status TokenFactoryDeploymentStatus `json:"status,omitempty"`
}

// +kubebuilder:object:root=true

// TokenFactoryDeploymentList contains a list of TokenFactoryDeployment.
type TokenFactoryDeploymentList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []TokenFactoryDeployment `json:"items"`
}

func init() {
	SchemeBuilder.Register(&TokenFactoryDeployment{}, &TokenFactoryDeploymentList{})
}
