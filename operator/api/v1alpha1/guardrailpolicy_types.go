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

// GuardrailPolicySpec is a placeholder for now: it reserves a name that
// ModelAccessRule.GuardrailPolicyRef can point at, so the group->model
// data model is complete, but no enforcement engine is chosen or wired yet.
type GuardrailPolicySpec struct {
	// DisplayName is the human-readable policy name.
	// +kubebuilder:validation:MinLength=1
	DisplayName string `json:"displayName"`
	// Enabled toggles whether this policy is considered active. Since no
	// enforcement engine exists yet, this currently has no runtime effect.
	// +optional
	Enabled bool `json:"enabled,omitempty"`
}

// +kubebuilder:object:root=true
// +kubebuilder:resource:scope=Cluster,shortName=tfguard
// +kubebuilder:printcolumn:name="Display Name",type=string,JSONPath=`.spec.displayName`
// +kubebuilder:printcolumn:name="Enabled",type=boolean,JSONPath=`.spec.enabled`
// +kubebuilder:printcolumn:name="Age",type=date,JSONPath=`.metadata.creationTimestamp`

// GuardrailPolicy is the Schema for the guardrailpolicies API (Token Factory).
// Placeholder only — see token-factory-masterplan D4.
type GuardrailPolicy struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`
	// +optional
	Spec GuardrailPolicySpec `json:"spec,omitempty"`
}

// +kubebuilder:object:root=true

// GuardrailPolicyList contains a list of GuardrailPolicy.
type GuardrailPolicyList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []GuardrailPolicy `json:"items"`
}

func init() {
	SchemeBuilder.Register(&GuardrailPolicy{}, &GuardrailPolicyList{})
}
