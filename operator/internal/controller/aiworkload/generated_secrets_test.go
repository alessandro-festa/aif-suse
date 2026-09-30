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

package aiworkload

import (
	"context"
	"encoding/base64"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
)

func helixKeyComponent() aiplatformv1alpha1.BlueprintComponent {
	return aiplatformv1alpha1.BlueprintComponent{
		ChartName:       "nemo-helix",
		TargetNamespace: "nemo-helix",
		GeneratedSecrets: []aiplatformv1alpha1.GeneratedSecret{
			{Name: "helix-key", Key: "NHX_SECRETS_DEFAULT_ENCRYPTION_KEY"},
		},
	}
}

func genSecretsWorkload(clusters ...string) *aiplatformv1alpha1.AIWorkload {
	return &aiplatformv1alpha1.AIWorkload{
		ObjectMeta: metav1.ObjectMeta{Name: "wl", Namespace: "aif-operator", UID: "uid-1"},
		Spec:       aiplatformv1alpha1.AIWorkloadSpec{TargetClusters: clusters},
	}
}

func getSecretValue(t *testing.T, r *AIWorkloadReconciler, ns, name, key string) []byte {
	t.Helper()
	sec := &corev1.Secret{}
	if err := r.Get(context.Background(), types.NamespacedName{Namespace: ns, Name: name}, sec); err != nil {
		t.Fatalf("get secret %s/%s: %v", ns, name, err)
	}
	return sec.Data[key]
}

func TestEnsureGeneratedSecrets_LocalCreatesStableValue(t *testing.T) {
	r := newRepoFakeClient(t)
	w := genSecretsWorkload()
	comps := []aiplatformv1alpha1.BlueprintComponent{helixKeyComponent()}

	if err := r.ensureGeneratedSecrets(context.Background(), w, comps); err != nil {
		t.Fatalf("ensureGeneratedSecrets: %v", err)
	}
	v := getSecretValue(t, r, "nemo-helix", "helix-key", "NHX_SECRETS_DEFAULT_ENCRYPTION_KEY")
	raw, err := base64.StdEncoding.DecodeString(string(v))
	if err != nil || len(raw) != defaultGeneratedSecretBytes {
		t.Fatalf("value must be base64 of %d bytes; got %d bytes, err %v", defaultGeneratedSecretBytes, len(raw), err)
	}

	master := &corev1.Secret{}
	if err := r.Get(context.Background(), types.NamespacedName{Namespace: "aif-operator", Name: "aif-gen-wl"}, master); err != nil {
		t.Fatalf("get master: %v", err)
	}
	if len(master.OwnerReferences) != 1 || master.OwnerReferences[0].UID != "uid-1" {
		t.Errorf("master must be owned by the AIWorkload: %v", master.OwnerReferences)
	}

	if err := r.ensureGeneratedSecrets(context.Background(), w, comps); err != nil {
		t.Fatalf("second ensureGeneratedSecrets: %v", err)
	}
	if got := getSecretValue(t, r, "nemo-helix", "helix-key", "NHX_SECRETS_DEFAULT_ENCRYPTION_KEY"); string(got) != string(v) {
		t.Errorf("value changed across reconciles")
	}
}

func TestEnsureGeneratedSecrets_KeepsExistingLocalCopy(t *testing.T) {
	r := newRepoFakeClient(t)
	existing := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: "helix-key", Namespace: "nemo-helix"},
		Data:       map[string][]byte{"NHX_SECRETS_DEFAULT_ENCRYPTION_KEY": []byte("old-key")},
	}
	if err := r.Create(context.Background(), existing); err != nil {
		t.Fatal(err)
	}
	w := genSecretsWorkload("local")
	if err := r.ensureGeneratedSecrets(context.Background(), w, []aiplatformv1alpha1.BlueprintComponent{helixKeyComponent()}); err != nil {
		t.Fatalf("ensureGeneratedSecrets: %v", err)
	}
	if got := getSecretValue(t, r, "nemo-helix", "helix-key", "NHX_SECRETS_DEFAULT_ENCRYPTION_KEY"); string(got) != "old-key" {
		t.Errorf("existing copy overwritten: %q", got)
	}
	if got := getSecretValue(t, r, "aif-operator", "aif-gen-wl", "helix-key.NHX_SECRETS_DEFAULT_ENCRYPTION_KEY"); string(got) != "old-key" {
		t.Errorf("master must be seeded from the existing copy, got %q", got)
	}
}

func TestEnsureGeneratedSecrets_DownstreamShipsBundleOnly(t *testing.T) {
	r := newRepoFakeClient(t)
	r.Scheme.AddKnownTypeWithName(schema.GroupVersionKind{Group: "fleet.cattle.io", Version: "v1alpha1", Kind: "Bundle"}, &unstructured.Unstructured{})
	w := genSecretsWorkload("c-down")
	if err := r.ensureGeneratedSecrets(context.Background(), w, []aiplatformv1alpha1.BlueprintComponent{helixKeyComponent()}); err != nil {
		t.Fatalf("ensureGeneratedSecrets: %v", err)
	}
	local := &corev1.Secret{}
	if err := r.Get(context.Background(), types.NamespacedName{Namespace: "nemo-helix", Name: "helix-key"}, local); err == nil {
		t.Errorf("downstream-only workload must not write a local copy")
	}
	bundle := &unstructured.Unstructured{}
	bundle.SetGroupVersionKind(schema.GroupVersionKind{Group: "fleet.cattle.io", Version: "v1alpha1", Kind: "Bundle"})
	if err := r.Get(context.Background(), types.NamespacedName{Namespace: "fleet-default", Name: "ai-gensecrets-wl-c-down-nemo-helix"}, bundle); err != nil {
		t.Fatalf("get bundle: %v", err)
	}
}

func TestEnsureGeneratedSecrets_NoneIsNoOp(t *testing.T) {
	r := newRepoFakeClient(t)
	w := genSecretsWorkload()
	if err := r.ensureGeneratedSecrets(context.Background(), w, []aiplatformv1alpha1.BlueprintComponent{{ChartName: "x"}}); err != nil {
		t.Fatal(err)
	}
	master := &corev1.Secret{}
	if err := r.Get(context.Background(), types.NamespacedName{Namespace: "aif-operator", Name: "aif-gen-wl"}, master); err == nil {
		t.Errorf("no generatedSecrets must not create a master Secret")
	}
}
