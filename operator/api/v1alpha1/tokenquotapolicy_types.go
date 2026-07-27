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

// TokenQuotaWindow is the quota reset cadence.
// +kubebuilder:validation:Enum=weekly;monthly
type TokenQuotaWindow string

const (
	TokenQuotaWindowWeekly  TokenQuotaWindow = "weekly"
	TokenQuotaWindowMonthly TokenQuotaWindow = "monthly"
)

// TokenQuotaPhase is the escalating evaluation phase, driven by usagePercent
// against the 95%/98%/100% thresholds. See the TokenQuotaPolicy reconciler
// for the RequeueAfter cadence tied to each phase.
// +kubebuilder:validation:Enum=normal;elevated;critical;blocked
type TokenQuotaPhase string

const (
	// TokenQuotaPhaseNormal is usage below 95%; evaluated on the baseline cadence (~12h).
	TokenQuotaPhaseNormal TokenQuotaPhase = "normal"
	// TokenQuotaPhaseElevated is usage 95-97%; evaluated every ~10 minutes.
	TokenQuotaPhaseElevated TokenQuotaPhase = "elevated"
	// TokenQuotaPhaseCritical is usage 98-99%; evaluated near-continuously.
	TokenQuotaPhaseCritical TokenQuotaPhase = "critical"
	// TokenQuotaPhaseBlocked is usage >=100%; the group's API keys are hard-blocked.
	TokenQuotaPhaseBlocked TokenQuotaPhase = "blocked"
)

// TokenQuotaPolicySpec defines the desired state of a TokenQuotaPolicy.
type TokenQuotaPolicySpec struct {
	// GroupRef is the name of the Group this quota applies to.
	// +kubebuilder:validation:MinLength=1
	GroupRef string `json:"groupRef"`
	// LimitTokens is the token budget for one window.
	// +kubebuilder:validation:Minimum=1
	LimitTokens int64 `json:"limitTokens"`
	// Window is the reset cadence (weekly or monthly).
	Window TokenQuotaWindow `json:"window"`
	// ResetDay is the day-of-week (0=Sunday..6=Saturday, for weekly) or
	// day-of-month (1-28, for monthly) the window resets on.
	// +kubebuilder:validation:Minimum=0
	// +kubebuilder:validation:Maximum=28
	// +optional
	ResetDay int32 `json:"resetDay,omitempty"`
}

// TokenQuotaPolicyStatus defines the observed state of a TokenQuotaPolicy.
// The reconciler owns this entirely and self-reschedules based on Phase.
type TokenQuotaPolicyStatus struct {
	// UsedTokens is the tokens consumed in the current window.
	// +optional
	UsedTokens int64 `json:"usedTokens,omitempty"`
	// UsagePercent is UsedTokens/LimitTokens*100, rounded down.
	// +optional
	UsagePercent int32 `json:"usagePercent,omitempty"`
	// Phase is the current escalating evaluation phase.
	// +optional
	Phase TokenQuotaPhase `json:"phase,omitempty"`
	// WindowStart is the start of the current quota window.
	// +optional
	WindowStart *metav1.Time `json:"windowStart,omitempty"`
	// WindowEnd is the end of the current quota window (reset time).
	// +optional
	WindowEnd *metav1.Time `json:"windowEnd,omitempty"`
	// LastEvaluated is when usage was last computed.
	// +optional
	LastEvaluated *metav1.Time `json:"lastEvaluated,omitempty"`
	// Conditions represent the latest observations of the policy state.
	// +optional
	Conditions []metav1.Condition `json:"conditions,omitempty"`
	// ObservedGeneration is the generation observed by the controller.
	// +kubebuilder:validation:Minimum=0
	// +optional
	ObservedGeneration int64 `json:"observedGeneration,omitempty"`
}

// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:resource:scope=Cluster,shortName=tfquota
// +kubebuilder:printcolumn:name="Group",type=string,JSONPath=`.spec.groupRef`
// +kubebuilder:printcolumn:name="Usage %",type=integer,JSONPath=`.status.usagePercent`
// +kubebuilder:printcolumn:name="Phase",type=string,JSONPath=`.status.phase`
// +kubebuilder:printcolumn:name="Age",type=date,JSONPath=`.metadata.creationTimestamp`

// TokenQuotaPolicy is the Schema for the tokenquotapolicies API (Token Factory).
type TokenQuotaPolicy struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`
	// +optional
	Spec TokenQuotaPolicySpec `json:"spec,omitempty"`
	// +optional
	Status TokenQuotaPolicyStatus `json:"status,omitempty"`
}

// +kubebuilder:object:root=true

// TokenQuotaPolicyList contains a list of TokenQuotaPolicy.
type TokenQuotaPolicyList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []TokenQuotaPolicy `json:"items"`
}

func init() {
	SchemeBuilder.Register(&TokenQuotaPolicy{}, &TokenQuotaPolicyList{})
}
