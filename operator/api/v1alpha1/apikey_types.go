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

// ApiKeySpec defines the desired state of an ApiKey. The plaintext key is
// never stored in the CR; SecretRef points at a Secret holding only the
// key's hash, following the same indirection SettingsSpec uses for
// registry credentials.
type ApiKeySpec struct {
	// GroupRef is the name of the Group this key authenticates as.
	// +kubebuilder:validation:MinLength=1
	GroupRef string `json:"groupRef"`
	// SecretRef references the Secret key holding the API key's hash.
	SecretRef SecretKeyRef `json:"secretRef"`
	// Revoked marks the key as no longer valid.
	// +optional
	Revoked bool `json:"revoked,omitempty"`
}

// ApiKeyStatus defines the observed state of an ApiKey.
type ApiKeyStatus struct {
	// LastUsed is when the key last successfully authenticated a request.
	// +optional
	LastUsed *metav1.Time `json:"lastUsed,omitempty"`
	// Blocked is whether the key is currently refused at the gateway, either
	// because spec.revoked is set or because the group's TokenQuotaPolicy has
	// reached its limit. Unlike spec.revoked, this is reversible.
	// +optional
	Blocked bool `json:"blocked,omitempty"`
	// Models is the set of model ids the key may call, as pushed to the
	// gateway. Derived from the ModelAccessRules matching spec.groupRef.
	// +optional
	Models []string `json:"models,omitempty"`
	// Conditions holds Ready, whose reason says why a key is not usable —
	// most often because it has not been issued yet: creating this CR by hand
	// does not mint a key, since the plaintext can only be returned once, at
	// issuance, by the REST API.
	// +optional
	Conditions []metav1.Condition `json:"conditions,omitempty"`
	// ObservedGeneration is the spec generation last reconciled.
	// +optional
	ObservedGeneration int64 `json:"observedGeneration,omitempty"`
}

// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:resource:scope=Cluster,shortName=tfkey
// +kubebuilder:printcolumn:name="Group",type=string,JSONPath=`.spec.groupRef`
// +kubebuilder:printcolumn:name="Revoked",type=boolean,JSONPath=`.spec.revoked`
// +kubebuilder:printcolumn:name="Blocked",type=boolean,JSONPath=`.status.blocked`
// +kubebuilder:printcolumn:name="Last Used",type=date,JSONPath=`.status.lastUsed`
// +kubebuilder:printcolumn:name="Age",type=date,JSONPath=`.metadata.creationTimestamp`

// ApiKey is the Schema for the apikeys API (Token Factory).
type ApiKey struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`
	// +optional
	Spec ApiKeySpec `json:"spec,omitempty"`
	// +optional
	Status ApiKeyStatus `json:"status,omitempty"`
}

// +kubebuilder:object:root=true

// ApiKeyList contains a list of ApiKey.
type ApiKeyList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []ApiKey `json:"items"`
}

func init() {
	SchemeBuilder.Register(&ApiKey{}, &ApiKeyList{})
}
