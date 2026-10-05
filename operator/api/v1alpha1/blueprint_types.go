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
	apixv1 "k8s.io/apiextensions-apiserver/pkg/apis/apiextensions/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

const (
	BlueprintNameLabel    = "ai-factory.suse.com/blueprint-name"
	BlueprintVersionLabel = "ai-factory.suse.com/blueprint-version"

	// BlueprintSourceLabel is a provenance marker: the Helm chart stamps
	// BlueprintSourceBundled on blueprints shipped with the product. This is
	// distinct from spec.source (the BlueprintOrigin enum SUSE/Nvidia/Partner/Custom).
	BlueprintSourceLabel   = "ai-factory.suse.com/source"
	BlueprintSourceBundled = "bundled"

	// BlueprintCatalogLabel records which catalog a Blueprint belongs to.
	// Bundled blueprints carry BlueprintCatalogDefault; git-sourced blueprints
	// are grouped by their catalog name.
	BlueprintCatalogLabel   = "ai-factory.suse.com/catalog"
	BlueprintCatalogDefault = "suse-default"
)

// ComponentVendor selects the secret-injection profile for a Blueprint
// component. "suse" preserves the historical combined-secret + global.imagePullSecrets
// behavior. "nvidia" creates ngc-secret + ngc-api in the target namespace
// and writes both common pull-secret value paths. "none" injects nothing, for
// public charts whose values schema clashes with the injected keys (e.g.
// kyverno reads imagePullSecrets as a map of registry credentials).
// +kubebuilder:validation:Enum=suse;nvidia;none
type ComponentVendor string

const (
	ComponentVendorSUSE   ComponentVendor = "suse"
	ComponentVendorNvidia ComponentVendor = "nvidia"
	ComponentVendorNone   ComponentVendor = "none"
)

// BlueprintOrigin identifies where a blueprint came from.
// Named "Origin" (not "Source") to avoid collision with the existing
// BlueprintSource struct in aiworkload_types.go, which is a reference type.
// The user-visible field name remains "source" via the JSON tag.
// +kubebuilder:validation:Enum=SUSE;Nvidia;Partner;Custom
type BlueprintOrigin string

const (
	BlueprintOriginSUSE    BlueprintOrigin = "SUSE"
	BlueprintOriginNvidia  BlueprintOrigin = "Nvidia"
	BlueprintOriginPartner BlueprintOrigin = "Partner"
	BlueprintOriginCustom  BlueprintOrigin = "Custom"
)

// BlueprintComponent defines one Helm chart in a Blueprint.
type BlueprintComponent struct {
	// ChartRepo is the Rancher ClusterRepo name. HTTP, OCI, and git-backed
	// ClusterRepos are supported. For git-backed repos (spec.gitRepo) the operator
	// fetches the chart from Rancher's catalog and deploys it as a self-contained
	// Fleet Bundle; such charts must compress to under ~1MiB.
	// +kubebuilder:validation:MinLength=1
	ChartRepo string `json:"chartRepo"`
	// ChartName is the Helm chart name.
	// +kubebuilder:validation:MinLength=1
	ChartName string `json:"chartName"`
	// ChartVersion is the semver chart version.
	// +kubebuilder:validation:MinLength=1
	ChartVersion string `json:"chartVersion"`
	// Vendor selects the secret-injection profile. Defaults to "suse" so
	// existing blueprints behave identically after CRD upgrade.
	// +kubebuilder:default=suse
	// +optional
	Vendor ComponentVendor `json:"vendor,omitempty"`
	// Values are the Helm values for this component.
	// +optional
	Values *apixv1.JSON `json:"values,omitempty"`
	// TargetNamespace optionally pins this component to a fixed namespace.
	// When empty, the AIWorkload's targetNamespace (from the install wizard) is used.
	// Must be a valid DNS-1123 label (lowercase alphanumerics and '-', starting
	// and ending with an alphanumeric, max 63 chars).
	// +optional
	// +kubebuilder:validation:MaxLength=63
	// +kubebuilder:validation:Pattern=`^[a-z0-9]([-a-z0-9]*[a-z0-9])?$`
	TargetNamespace string `json:"targetNamespace,omitempty"`
	// ReleaseName optionally pins this component's Helm release name.
	// When empty, the chart name is used (the historical default). The operator
	// still passes this through capReleaseName, so a value within the limit is
	// used verbatim while an over-long one is truncated to a valid release name.
	// Must be a valid Helm release name (lowercase alphanumerics and '-', starting
	// and ending with an alphanumeric, max 53 chars — Helm/Fleet's release-name limit).
	// +optional
	// +kubebuilder:validation:MaxLength=53
	// +kubebuilder:validation:Pattern=`^[a-z0-9]([-a-z0-9]*[a-z0-9])?$`
	ReleaseName string `json:"releaseName,omitempty"`
	// DefaultEnabled is whether the component is installed when the AIWorkload
	// does not set componentValues[].enabled for it. Nil means true. Optional
	// components (e.g. prerequisites only some users need) set it to false.
	// +optional
	DefaultEnabled *bool `json:"defaultEnabled,omitempty"`
	// GeneratedSecrets are random-valued Secrets the operator creates in the
	// component's namespace before the chart is installed. Values are generated
	// once and never rotated, so charts that would otherwise generate a key with
	// Helm lookup (which Fleet does not support) get a stable value.
	// +optional
	// +listType=map
	// +listMapKey=name
	GeneratedSecrets []GeneratedSecret `json:"generatedSecrets,omitempty"`
	// GeneratedTLS makes the operator issue an mTLS PKI for the component: a CA,
	// a server certificate and client certificates, created before the chart is
	// installed. Used when a client outside the target cluster (e.g. a central
	// NeMo Helix) must trust and authenticate to a service on it.
	// +optional
	GeneratedTLS *GeneratedTLS `json:"generatedTLS,omitempty"`
}

// GeneratedTLS describes an operator-issued mTLS PKI. Every Secret it creates
// is kubernetes.io/tls with tls.crt, tls.key and ca.crt. The CA is generated
// once per AIWorkload and never rotated; the server certificate is reissued
// when its SANs change.
type GeneratedTLS struct {
	// ServerSecretName is the server certificate Secret, created in the
	// component's namespace on every target cluster.
	// +kubebuilder:validation:MaxLength=253
	// +kubebuilder:validation:Pattern=`^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$`
	ServerSecretName string `json:"serverSecretName"`
	// ClientSecretName is a client certificate Secret created next to the
	// server Secret, for clients on the target cluster.
	// +kubebuilder:validation:MaxLength=253
	// +kubebuilder:validation:Pattern=`^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$`
	// +optional
	ClientSecretName string `json:"clientSecretName,omitempty"`
	// ExternalClientSecretName names a separate client certificate Secret
	// created on the management cluster in the AIWorkload's namespace, for a
	// client outside the target clusters. The Secret is called
	// "<workload>-<externalClientSecretName>" and is deleted with the AIWorkload.
	// +kubebuilder:validation:MaxLength=253
	// +kubebuilder:validation:Pattern=`^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$`
	// +optional
	ExternalClientSecretName string `json:"externalClientSecretName,omitempty"`
	// CommonName of the server certificate. Defaults to the first DNS SAN.
	// +optional
	CommonName string `json:"commonName,omitempty"`
	// DNSNames are fixed DNS SANs of the server certificate.
	// +optional
	DNSNames []string `json:"dnsNames,omitempty"`
	// IPAddresses are fixed IP SANs of the server certificate.
	// +optional
	IPAddresses []string `json:"ipAddresses,omitempty"`
	// SANValuePaths are dot-separated paths into the component's resolved Helm
	// values whose string or string-list values become extra SANs: IP literals
	// as IP SANs, anything else as DNS SANs. Lets per-install addresses (set
	// through componentValues) reach the certificate.
	// +optional
	SANValuePaths []string `json:"sanValuePaths,omitempty"`
}

// EnabledFor reports whether the component is deployed given an AIWorkload's
// componentValues: the first override matching ChartName with Enabled set
// wins, otherwise DefaultEnabled applies (nil means enabled).
func (c BlueprintComponent) EnabledFor(overrides []ComponentValueOverride) bool {
	for _, ov := range overrides {
		if ov.ComponentName != c.ChartName {
			continue
		}
		if ov.Enabled != nil {
			return *ov.Enabled
		}
		break
	}
	return c.DefaultEnabled == nil || *c.DefaultEnabled
}

// GeneratedSecret describes one operator-generated Secret with a single key.
type GeneratedSecret struct {
	// Name of the Secret in the component's namespace.
	// +kubebuilder:validation:MaxLength=253
	// +kubebuilder:validation:Pattern=`^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$`
	Name string `json:"name"`
	// Key is the data key holding the value.
	// +kubebuilder:validation:MaxLength=253
	// +kubebuilder:validation:Pattern=`^[-._a-zA-Z0-9]+$`
	Key string `json:"key"`
	// Bytes is the number of random bytes. The stored value is their standard
	// base64 encoding.
	// +kubebuilder:default=32
	// +kubebuilder:validation:Minimum=16
	// +kubebuilder:validation:Maximum=256
	// +optional
	Bytes int `json:"bytes,omitempty"`
}

// BlueprintSpec defines the desired state of a Blueprint version.
type BlueprintSpec struct {
	// DisplayName is the human-readable name shared across all versions.
	// +kubebuilder:validation:MinLength=1
	DisplayName string `json:"displayName"`
	// Version is the semver version string of this blueprint.
	// +kubebuilder:validation:Pattern=`^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[a-zA-Z0-9.-]+)?(\+[a-zA-Z0-9.-]+)?$`
	Version string `json:"version"`
	// Description is an optional human-readable description.
	// +optional
	Description string `json:"description,omitempty"`
	// Icon is an optional partner logo: an https URL or a base64 raster data: URI
	// (png, gif, jpeg, webp). Use a data: URI for air-gapped installs.
	// +optional
	// +kubebuilder:validation:MaxLength=16384
	// +kubebuilder:validation:Pattern=`^(data:image\/(png|gif|jpeg|webp);base64,[A-Za-z0-9+/=]+|https:\/\/[^\s"'<>]+)$`
	Icon string `json:"icon,omitempty"`
	// Source identifies where this blueprint came from: SUSE, Nvidia, Partner
	// (for the partner catalog), or Custom. It is declared by the blueprint
	// author and not verified by the operator.
	// To leave the source unset, omit the field entirely; the enum does not
	// include the empty string, so setting `source: ""` will fail admission.
	// +optional
	Source BlueprintOrigin `json:"source,omitempty"`
	// Deprecated marks this blueprint version as deprecated.
	// +optional
	Deprecated bool `json:"deprecated,omitempty"`
	// Components are the Helm charts included in this blueprint. chartName is unique per blueprint.
	// +kubebuilder:validation:MinItems=1
	// +listType=map
	// +listMapKey=chartName
	Components []BlueprintComponent `json:"components"`
}

// +kubebuilder:object:root=true
// +kubebuilder:resource:scope=Cluster,shortName=bp
// +kubebuilder:printcolumn:name="Display Name",type=string,JSONPath=`.spec.displayName`
// +kubebuilder:printcolumn:name="Version",type=string,JSONPath=`.spec.version`
// +kubebuilder:printcolumn:name="Age",type=date,JSONPath=`.metadata.creationTimestamp`

// Blueprint is the Schema for the blueprints API.
type Blueprint struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`
	// +optional
	Spec BlueprintSpec `json:"spec,omitempty"`
}

// +kubebuilder:object:root=true

// BlueprintList contains a list of Blueprint.
type BlueprintList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []Blueprint `json:"items"`
}

func init() {
	SchemeBuilder.Register(&Blueprint{}, &BlueprintList{})
}
