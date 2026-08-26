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

package tokenfactorydeployment

import (
	"context"
	"testing"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
)

var bundleListGVK = schema.GroupVersionKind{Group: "fleet.cattle.io", Version: "v1alpha1", Kind: "BundleList"}

func newTestScheme(t *testing.T) *runtime.Scheme {
	t.Helper()
	s := runtime.NewScheme()
	if err := aiplatformv1alpha1.AddToScheme(s); err != nil {
		t.Fatalf("add ai-factory scheme: %v", err)
	}
	s.AddKnownTypeWithName(bundleGVK, &unstructured.Unstructured{})
	s.AddKnownTypeWithName(bundleListGVK, &unstructured.UnstructuredList{})
	s.AddKnownTypeWithName(gatewayGVK, &unstructured.Unstructured{})
	return s
}

// TestDeliverRayClusterFleetBundle_LocalAndDownstreamSplit covers the core
// targeting logic: "local" goes to fleet-local via clusterName, everything
// else goes to fleet-default via the management-cluster-ID label selector —
// mirroring internal/controller/aiworkload/blueprint.go's split.
func TestDeliverRayClusterFleetBundle_LocalAndDownstreamSplit(t *testing.T) {
	scheme := newTestScheme(t)
	c := fake.NewClientBuilder().WithScheme(scheme).Build()
	r := &TokenFactoryDeploymentReconciler{Client: c, Scheme: scheme}

	td := &aiplatformv1alpha1.TokenFactoryDeployment{
		ObjectMeta: metav1.ObjectMeta{Name: "qwen", Namespace: "default"},
		Spec: aiplatformv1alpha1.TokenFactoryDeploymentSpec{
			ModelId:         "Qwen/Qwen3-4B",
			TargetNamespace: "models",
			Engine:          aiplatformv1alpha1.TokenFactoryEngineUpstreamVLLM,
			EngineVersion:   "v0.7.1",
			TargetClusters:  []string{"local", "c-abc123"},
			NodesPerCluster: 1,
			GPUPerNode:      1,
		},
	}

	if err := r.deliverModelBundle(context.Background(), td); err != nil {
		t.Fatalf("deliverModelBundle: %v", err)
	}

	bundleName := resourceName("default", "qwen")

	var localBundle unstructured.Unstructured
	localBundle.SetGroupVersionKind(bundleGVK)
	if err := c.Get(context.Background(), client.ObjectKey{Namespace: "fleet-local", Name: bundleName}, &localBundle); err != nil {
		t.Fatalf("get fleet-local bundle: %v", err)
	}
	localTargets, _, _ := unstructured.NestedSlice(localBundle.Object, "spec", "targets")
	if len(localTargets) != 1 {
		t.Fatalf("fleet-local targets: got %d want 1", len(localTargets))
	}
	if cn, _, _ := unstructured.NestedString(localTargets[0].(map[string]any), "clusterName"); cn != "local" {
		t.Errorf("fleet-local target clusterName: got %q want local", cn)
	}

	var downstreamBundle unstructured.Unstructured
	downstreamBundle.SetGroupVersionKind(bundleGVK)
	if err := c.Get(context.Background(), client.ObjectKey{Namespace: "fleet-default", Name: bundleName}, &downstreamBundle); err != nil {
		t.Fatalf("get fleet-default bundle: %v", err)
	}
	downstreamTargets, _, _ := unstructured.NestedSlice(downstreamBundle.Object, "spec", "targets")
	if len(downstreamTargets) != 1 {
		t.Fatalf("fleet-default targets: got %d want 1", len(downstreamTargets))
	}
	gotLabel, _, _ := unstructured.NestedString(downstreamTargets[0].(map[string]any), "clusterSelector", "matchLabels", "management.cattle.io/cluster-name")
	if gotLabel != "c-abc123" {
		t.Errorf("fleet-default target cluster-name label: got %q want c-abc123", gotLabel)
	}

	// Both bundles ship the same content (one Bundle per Fleet workspace, not
	// per cluster — see deliverModelBundle's doc comment).
	localResources, _, _ := unstructured.NestedSlice(localBundle.Object, "spec", "resources")
	downstreamResources, _, _ := unstructured.NestedSlice(downstreamBundle.Object, "spec", "resources")
	if len(localResources) != 1 || len(downstreamResources) != 1 {
		t.Fatalf("expected 1 resource entry per bundle, got local=%d downstream=%d", len(localResources), len(downstreamResources))
	}
}

// TestDeliverModelBundle_CapsHelmReleaseName guards the two disagreeing
// limits: resourceName caps the Bundle name at 63 (DNS label) but Fleet
// rejects spec.helm.releaseName over 53. A tenant-generated name lands
// between them, and reusing the Bundle name verbatim made Fleet refuse the
// whole Bundle — so no BundleDeployment, no status, and the tenant sat in
// Pending forever with the failure only visible in the operator log.
func TestDeliverModelBundle_CapsHelmReleaseName(t *testing.T) {
	scheme := newTestScheme(t)
	c := fake.NewClientBuilder().WithScheme(scheme).Build()
	r := &TokenFactoryDeploymentReconciler{Client: c, Scheme: scheme}

	// Mirrors what the Tenants wizard generates: tenant namespace plus
	// "<tenant>--<slugified model id>".
	const ns = "tenant-tenant-ht40bn"
	const name = "tenant-ht40bn--deepseek-ai-deepseek-r1"

	td := &aiplatformv1alpha1.TokenFactoryDeployment{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: ns},
		Spec: aiplatformv1alpha1.TokenFactoryDeploymentSpec{
			ModelId:         "deepseek-ai/DeepSeek-R1",
			TargetNamespace: ns,
			Engine:          aiplatformv1alpha1.TokenFactoryEngineUpstreamVLLM,
			EngineVersion:   "v0.7.1",
			TargetClusters:  []string{"c-abc123"},
			NodesPerCluster: 1,
			GPUPerNode:      1,
		},
	}

	bundleName := resourceName(ns, name)
	if len(bundleName) <= 53 {
		t.Fatalf("fixture no longer exercises the gap: bundle name is %d chars, want >53", len(bundleName))
	}

	if err := r.deliverModelBundle(context.Background(), td); err != nil {
		t.Fatalf("deliverModelBundle: %v", err)
	}

	var bundle unstructured.Unstructured
	bundle.SetGroupVersionKind(bundleGVK)
	if err := c.Get(context.Background(), client.ObjectKey{Namespace: "fleet-default", Name: bundleName}, &bundle); err != nil {
		t.Fatalf("get bundle: %v", err)
	}
	release, found, err := unstructured.NestedString(bundle.Object, "spec", "helm", "releaseName")
	if err != nil || !found {
		t.Fatalf("spec.helm.releaseName: found=%v err=%v", found, err)
	}
	if len(release) > 53 {
		t.Errorf("releaseName is %d chars (%q), want <=53", len(release), release)
	}
	if release == bundleName {
		t.Errorf("releaseName was not capped: %q", release)
	}
}

// TestDeliverRayClusterFleetBundle_PrunesDroppedWorkspace confirms that
// editing a TokenFactoryDeployment to drop all clusters from one Fleet
// workspace deletes that workspace's Bundle rather than leaving it stale.
func TestDeliverRayClusterFleetBundle_PrunesDroppedWorkspace(t *testing.T) {
	scheme := newTestScheme(t)
	c := fake.NewClientBuilder().WithScheme(scheme).Build()
	r := &TokenFactoryDeploymentReconciler{Client: c, Scheme: scheme}

	base := aiplatformv1alpha1.TokenFactoryDeploymentSpec{
		ModelId:         "Qwen/Qwen3-4B",
		TargetNamespace: "models",
		Engine:          aiplatformv1alpha1.TokenFactoryEngineUpstreamVLLM,
		EngineVersion:   "v0.7.1",
		NodesPerCluster: 1,
		GPUPerNode:      1,
	}

	td := &aiplatformv1alpha1.TokenFactoryDeployment{
		ObjectMeta: metav1.ObjectMeta{Name: "qwen", Namespace: "default"},
		Spec:       base,
	}
	td.Spec.TargetClusters = []string{"local", "c-abc123"}
	if err := r.deliverModelBundle(context.Background(), td); err != nil {
		t.Fatalf("initial deliver: %v", err)
	}

	// Drop the downstream cluster entirely.
	td.Spec.TargetClusters = []string{"local"}
	if err := r.deliverModelBundle(context.Background(), td); err != nil {
		t.Fatalf("second deliver: %v", err)
	}

	bundleName := resourceName("default", "qwen")
	var downstreamBundle unstructured.Unstructured
	downstreamBundle.SetGroupVersionKind(bundleGVK)
	err := c.Get(context.Background(), client.ObjectKey{Namespace: "fleet-default", Name: bundleName}, &downstreamBundle)
	if err == nil {
		t.Errorf("expected fleet-default bundle to be pruned, but it still exists")
	}

	var localBundle unstructured.Unstructured
	localBundle.SetGroupVersionKind(bundleGVK)
	if err := c.Get(context.Background(), client.ObjectKey{Namespace: "fleet-local", Name: bundleName}, &localBundle); err != nil {
		t.Errorf("fleet-local bundle should still exist: %v", err)
	}
}

// TestMirrorFleetStatus_MapsStateToPhase covers the Fleet BundleDeployment
// display-state -> TokenFactoryClusterPhase mapping.
func TestMirrorFleetStatus_MapsStateToPhase(t *testing.T) {
	td := &aiplatformv1alpha1.TokenFactoryDeployment{
		ObjectMeta: metav1.ObjectMeta{Name: "qwen", Namespace: "default"},
	}
	bundleName := resourceName("default", "qwen")

	makeBD := func(name, clusterID, state string) *unstructured.Unstructured {
		bd := &unstructured.Unstructured{}
		bd.SetGroupVersionKind(bundleDeploymentGVK)
		bd.SetName(name)
		bd.SetNamespace("cluster-fleet-ns")
		bd.SetLabels(map[string]string{
			"fleet.cattle.io/bundle-name": bundleName,
			"fleet.cattle.io/cluster":     clusterID,
		})
		_ = unstructured.SetNestedField(bd.Object, state, "status", "display", "state")
		return bd
	}

	scheme := newTestScheme(t)
	scheme.AddKnownTypeWithName(bundleDeploymentGVK, &unstructured.Unstructured{})
	scheme.AddKnownTypeWithName(schema.GroupVersionKind{Group: "fleet.cattle.io", Version: "v1alpha1", Kind: "BundleDeploymentList"}, &unstructured.UnstructuredList{})
	c := fake.NewClientBuilder().WithScheme(scheme).Build()
	r := &TokenFactoryDeploymentReconciler{Client: c, Scheme: scheme}

	for _, bd := range []*unstructured.Unstructured{
		makeBD("bd-1", "local", "Ready"),
		makeBD("bd-2", "c-abc123", "ErrApplied"),
		makeBD("bd-3", "c-def456", "WaitApplied"),
	} {
		if err := c.Create(context.Background(), bd); err != nil {
			t.Fatalf("create BundleDeployment: %v", err)
		}
	}

	if err := r.mirrorFleetStatus(context.Background(), td); err != nil {
		t.Fatalf("mirrorFleetStatus: %v", err)
	}
	if len(td.Status.ClusterStatuses) != 3 {
		t.Fatalf("cluster statuses: got %d want 3: %+v", len(td.Status.ClusterStatuses), td.Status.ClusterStatuses)
	}
	want := map[string]aiplatformv1alpha1.TokenFactoryClusterPhase{
		"local":    aiplatformv1alpha1.TokenFactoryClusterPhaseRunning,
		"c-abc123": aiplatformv1alpha1.TokenFactoryClusterPhaseFailed,
		"c-def456": aiplatformv1alpha1.TokenFactoryClusterPhasePending,
	}
	for _, s := range td.Status.ClusterStatuses {
		if want[s.ClusterID] != s.Phase {
			t.Errorf("cluster %s: got phase %q want %q", s.ClusterID, s.Phase, want[s.ClusterID])
		}
	}
}
