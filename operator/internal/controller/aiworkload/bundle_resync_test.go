package aiworkload

import (
	"testing"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	kruntime "k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"
)

func resyncReconciler(t *testing.T, annotation, bundleVersion string, withBundle bool) *AIWorkloadReconciler {
	t.Helper()
	s := kruntime.NewScheme()
	s.AddKnownTypeWithName(helmOpGVK, &unstructured.Unstructured{})
	s.AddKnownTypeWithName(bundleGVK, &unstructured.Unstructured{})
	s.AddKnownTypeWithName(schema.GroupVersionKind{Group: "fleet.cattle.io", Version: "v1alpha1", Kind: "BundleList"}, &unstructured.UnstructuredList{})

	ho := &unstructured.Unstructured{}
	ho.SetGroupVersionKind(helmOpGVK)
	ho.SetNamespace("fleet-local")
	ho.SetName("wl-volcano")
	ho.SetGeneration(3)
	if annotation != "" {
		ho.SetAnnotations(map[string]string{bundleResyncAnnotation: annotation})
	}
	_ = unstructured.SetNestedField(ho.Object, "1.9.0", "spec", "helm", "version")

	b := fake.NewClientBuilder().WithScheme(s).WithObjects(ho)
	if withBundle {
		bundle := &unstructured.Unstructured{}
		bundle.SetGroupVersionKind(bundleGVK)
		bundle.SetNamespace("fleet-local")
		bundle.SetName("wl-volcano")
		_ = unstructured.SetNestedField(bundle.Object, "volcano", "spec", "helm", "chart")
		if bundleVersion != "" {
			_ = unstructured.SetNestedField(bundle.Object, bundleVersion, "spec", "helm", "version")
		}
		b = b.WithObjects(bundle)
	}
	return &AIWorkloadReconciler{Client: b.Build(), Scheme: s}
}

func TestBundleResyncValue(t *testing.T) {
	cases := []struct {
		name, annotation, bundleVersion string
		withBundle                      bool
		want                            string
	}{
		{"bundle lost the version: nudge with the generation", "", "", true, "3"},
		{"already nudged for this generation: keep, no loop", "3", "", true, "3"},
		{"healthy bundle: nothing to do", "", "1.9.0", true, ""},
		{"healthy bundle keeps an earlier nudge", "2", "1.9.0", true, "2"},
		{"no bundle yet", "", "", false, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := resyncReconciler(t, tc.annotation, tc.bundleVersion, tc.withBundle)
			if got := r.bundleResyncValue(ctxTODO(), "fleet-local", "wl-volcano"); got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
		})
	}
	if got := resyncReconciler(t, "", "", true).bundleResyncValue(ctxTODO(), "fleet-local", "missing"); got != "" {
		t.Fatalf("missing HelmOp: got %q", got)
	}
}
