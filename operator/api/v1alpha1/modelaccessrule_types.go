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

// ModelAccessRuleSpec defines which models a Group may call, and an
// optional guardrail policy to apply. GuardrailPolicyRef is a placeholder
// for now (see GuardrailPolicy) — no enforcement engine is wired yet.
type ModelAccessRuleSpec struct {
	// GroupRef is the name of the Group this rule applies to.
	// +kubebuilder:validation:MinLength=1
	GroupRef string `json:"groupRef"`
	// ModelIds are Models-catalog ids or TokenFactoryDeployment names the
	// group may call.
	// +kubebuilder:validation:MinItems=1
	// +listType=set
	ModelIds []string `json:"modelIds"`
	// GuardrailPolicyRef optionally references a GuardrailPolicy by name.
	// +optional
	GuardrailPolicyRef string `json:"guardrailPolicyRef,omitempty"`
}

// ModelAccessRuleStatus defines the observed state of a ModelAccessRule.
type ModelAccessRuleStatus struct {
	// Conditions represent the latest observations, e.g. a dangling
	// reference to a deleted Group or GuardrailPolicy.
	// +optional
	Conditions []metav1.Condition `json:"conditions,omitempty"`
	// ObservedGeneration is the generation observed by the controller.
	// +kubebuilder:validation:Minimum=0
	// +optional
	ObservedGeneration int64 `json:"observedGeneration,omitempty"`
}

// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:resource:scope=Cluster,shortName=tfrule
// +kubebuilder:printcolumn:name="Group",type=string,JSONPath=`.spec.groupRef`
// +kubebuilder:printcolumn:name="Age",type=date,JSONPath=`.metadata.creationTimestamp`

// ModelAccessRule is the Schema for the modelaccessrules API (Token Factory).
type ModelAccessRule struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`
	// +optional
	Spec ModelAccessRuleSpec `json:"spec,omitempty"`
	// +optional
	Status ModelAccessRuleStatus `json:"status,omitempty"`
}

// +kubebuilder:object:root=true

// ModelAccessRuleList contains a list of ModelAccessRule.
type ModelAccessRuleList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []ModelAccessRule `json:"items"`
}

func init() {
	SchemeBuilder.Register(&ModelAccessRule{}, &ModelAccessRuleList{})
}
