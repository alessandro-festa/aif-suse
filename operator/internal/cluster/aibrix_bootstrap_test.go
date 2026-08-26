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

package cluster_test

import (
	"context"
	"strings"
	"testing"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"
	"sigs.k8s.io/yaml"

	"github.com/SUSE/aif-operator/internal/cluster"
)

// TestApplyAIBrixBundle_EmitsBootstrapJob covers the happy path: bundle name,
// cluster targeting, and the rendered Job content.
func TestApplyAIBrixBundle_EmitsBootstrapJob(t *testing.T) {
	scheme := newBundleTestScheme(t)
	c := fake.NewClientBuilder().WithScheme(scheme).Build()

	if err := cluster.ApplyAIBrixBundle(context.Background(), c, cluster.AIBrixBundleOptions{
		ClusterID:      "c-abc123",
		FleetWorkspace: "fleet-default",
	}); err != nil {
		t.Fatalf("ApplyAIBrixBundle: %v", err)
	}

	const bundleName = "aibrix-bootstrap-c-abc123"
	var bundle unstructured.Unstructured
	bundle.SetGroupVersionKind(bundleGVK)
	if err := c.Get(context.Background(),
		client.ObjectKey{Namespace: "fleet-default", Name: bundleName}, &bundle); err != nil {
		t.Fatalf("get bundle: %v", err)
	}

	// Same cluster-targeting mechanism as the pull-secret Bundle: by the
	// management-cluster-ID label, never by Fleet's own generated clusterName.
	targets, found, err := unstructured.NestedSlice(bundle.Object, "spec", "targets")
	if err != nil || !found || len(targets) != 1 {
		t.Fatalf("spec.targets: found=%v err=%v len=%d", found, err, len(targets))
	}
	t0, _ := targets[0].(map[string]any)
	gotLabel, found, err := unstructured.NestedString(t0, "clusterSelector", "matchLabels", "management.cattle.io/cluster-name")
	if err != nil || !found || gotLabel != "c-abc123" {
		t.Fatalf("target cluster-name label: found=%v err=%v got=%q want=c-abc123", found, err, gotLabel)
	}

	resources, found, err := unstructured.NestedSlice(bundle.Object, "spec", "resources")
	if err != nil || !found || len(resources) != 1 {
		t.Fatalf("spec.resources: found=%v err=%v len=%d (want 1)", found, err, len(resources))
	}
	rm, _ := resources[0].(map[string]any)
	content, _ := rm["content"].(string)

	for _, needle := range []string{
		"kind: Namespace", "name: aibrix-bootstrap",
		"kind: ServiceAccount",
		"kind: ClusterRoleBinding", "name: cluster-admin",
		"kind: Job", "aibrix-bootstrap-",
		"image: dtzar/helm-kubectl:3.16.4",
		"kubectl apply --server-side --force-conflicts",
		"aibrix-dependency-v0.7.0.yaml",
		"aibrix-core-crds-v0.7.0.yaml",
		"aibrix-core-v0.7.0.yaml",
		"rollout status deploy/aibrix-controller-manager",
	} {
		if !strings.Contains(content, needle) {
			t.Errorf("bootstrap manifest missing %q, got:\n%s", needle, content)
		}
	}

	// aibrix-dependency installs Envoy Gateway itself. Installing it a second
	// time leaves a live `eg-gateway-helm-certgen` Job whose immutable
	// spec.template the manifest's copy cannot overwrite, and the apply — with
	// it the whole bootstrap — fails.
	if strings.Contains(content, "helm ") {
		t.Errorf("bootstrap script must not install Envoy Gateway separately, got:\n%s", content)
	}

	// No heredoc: a `<<'WORD'` terminator would be indented by the block-scalar
	// splice and silently break the script (see buildAIBrixBootstrapResources).
	if strings.Contains(content, "<<") {
		t.Errorf("bootstrap script must not use heredocs (breaks under YAML block-scalar indent), got:\n%s", content)
	}

	// Whole-document YAML sanity: every document must parse.
	for i, doc := range strings.Split(content, "\n---\n") {
		var out map[string]any
		if err := yaml.Unmarshal([]byte(doc), &out); err != nil {
			t.Errorf("bootstrap YAML document %d failed to parse: %v\n--- doc ---\n%s", i, err, doc)
		}
	}

	// The script must survive the Job's block-scalar splice intact.
	var job map[string]any
	for _, doc := range strings.Split(content, "\n---\n") {
		var out map[string]any
		if err := yaml.Unmarshal([]byte(doc), &out); err != nil {
			continue
		}
		if out["kind"] == "Job" {
			job = out
		}
	}
	if job == nil {
		t.Fatalf("no Job document found in:\n%s", content)
	}
	containers := digContainers(job, "spec", "template", "spec")
	if len(containers) != 1 {
		t.Fatalf("want 1 container, got %d", len(containers))
	}
	args, _ := containers[0].(map[string]any)["args"].([]any)
	if len(args) != 1 {
		t.Fatalf("want 1 arg, got %v", args)
	}
	script, _ := args[0].(string)
	if !strings.Contains(script, "set -eu") || !strings.Contains(script, "kubectl -n envoy-gateway-system rollout status") {
		t.Errorf("script did not survive block-scalar round-trip, got:\n%s", script)
	}
}

// TestApplyAIBrixBundle_OneBundlePerCluster confirms multiple applies for the
// same cluster converge on a single Bundle (shared infra, not per-owner).
func TestApplyAIBrixBundle_OneBundlePerCluster(t *testing.T) {
	scheme := newBundleTestScheme(t)
	c := fake.NewClientBuilder().WithScheme(scheme).Build()

	for i := 0; i < 3; i++ {
		if err := cluster.ApplyAIBrixBundle(context.Background(), c, cluster.AIBrixBundleOptions{
			ClusterID:      "c-shared",
			FleetWorkspace: "fleet-default",
		}); err != nil {
			t.Fatalf("ApplyAIBrixBundle #%d: %v", i, err)
		}
	}

	var bundles unstructured.UnstructuredList
	bundles.SetGroupVersionKind(bundleListGVK)
	if err := c.List(context.Background(), &bundles, client.InNamespace("fleet-default")); err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(bundles.Items) != 1 {
		t.Errorf("expected exactly 1 bundle for one cluster after 3 applies, got %d", len(bundles.Items))
	}
}

// TestApplyAIBrixBundle_CustomImage confirms the image override is honored.
func TestApplyAIBrixBundle_CustomImage(t *testing.T) {
	scheme := newBundleTestScheme(t)
	c := fake.NewClientBuilder().WithScheme(scheme).Build()

	if err := cluster.ApplyAIBrixBundle(context.Background(), c, cluster.AIBrixBundleOptions{
		ClusterID:      "c-abc",
		FleetWorkspace: "fleet-default",
		Image:          "registry.example.com/mirror/helm-kubectl:1.0",
	}); err != nil {
		t.Fatalf("ApplyAIBrixBundle: %v", err)
	}

	var bundle unstructured.Unstructured
	bundle.SetGroupVersionKind(bundleGVK)
	if err := c.Get(context.Background(),
		client.ObjectKey{Namespace: "fleet-default", Name: "aibrix-bootstrap-c-abc"}, &bundle); err != nil {
		t.Fatalf("get bundle: %v", err)
	}
	resources, _, _ := unstructured.NestedSlice(bundle.Object, "spec", "resources")
	rm, _ := resources[0].(map[string]any)
	content, _ := rm["content"].(string)
	if !strings.Contains(content, "image: registry.example.com/mirror/helm-kubectl:1.0") {
		t.Errorf("custom image not honored, got:\n%s", content)
	}
	if strings.Contains(content, "dtzar/helm-kubectl") {
		t.Errorf("default image should not appear when overridden, got:\n%s", content)
	}
}
