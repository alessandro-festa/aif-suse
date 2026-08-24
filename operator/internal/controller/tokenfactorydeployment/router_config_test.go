package tokenfactorydeployment

import (
	"context"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"
	"sigs.k8s.io/yaml"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
)

func tdWith(name string, modelID string, statuses ...aiplatformv1alpha1.TokenFactoryClusterStatus) aiplatformv1alpha1.TokenFactoryDeployment {
	return aiplatformv1alpha1.TokenFactoryDeployment{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "default"},
		Spec:       aiplatformv1alpha1.TokenFactoryDeploymentSpec{ModelId: modelID},
		Status:     aiplatformv1alpha1.TokenFactoryDeploymentStatus{ClusterStatuses: statuses},
	}
}

func parseRouterConfig(t *testing.T, s string) routerConfig {
	t.Helper()
	var cfg routerConfig
	if err := yaml.Unmarshal([]byte(s), &cfg); err != nil {
		t.Fatalf("unmarshal router config: %v\n%s", err, s)
	}
	return cfg
}

// TestBuildRouterConfig_OneEntryPerReachableCluster: the same model served on
// two clusters becomes two entries sharing a model_name, which is how LiteLLM
// load-balances between them.
func TestBuildRouterConfig_OneEntryPerReachableCluster(t *testing.T) {
	tds := []aiplatformv1alpha1.TokenFactoryDeployment{
		tdWith("qwen", "Qwen/Qwen3-8B",
			aiplatformv1alpha1.TokenFactoryClusterStatus{ClusterID: "local", AIBrixGatewayEndpoint: "http://10.0.0.7"},
			aiplatformv1alpha1.TokenFactoryClusterStatus{ClusterID: "c-abc123", AIBrixGatewayEndpoint: "http://eu-1.example.com"},
		),
	}

	cfg := parseRouterConfig(t, mustBuild(t, tds))
	if len(cfg.ModelList) != 2 {
		t.Fatalf("model_list: got %d entries want 2: %+v", len(cfg.ModelList), cfg.ModelList)
	}
	served := resourceName("default", "qwen")
	for _, m := range cfg.ModelList {
		if m.ModelName != "Qwen/Qwen3-8B" {
			t.Errorf("model_name: got %q want the catalog model id", m.ModelName)
		}
		if m.Params.Model != "openai/"+served {
			t.Errorf("litellm_params.model: got %q want %q", m.Params.Model, "openai/"+served)
		}
		if !strings.HasSuffix(m.Params.APIBase, "/v1") {
			t.Errorf("api_base: got %q want an OpenAI /v1 base", m.Params.APIBase)
		}
	}
	// Sorted by model_info.id, so the ordering is stable across reconciles.
	if cfg.ModelList[0].Info.ID != served+"@c-abc123" || cfg.ModelList[1].Info.ID != served+"@local" {
		t.Errorf("ids not in stable order: %q, %q", cfg.ModelList[0].Info.ID, cfg.ModelList[1].Info.ID)
	}
}

// TestBuildRouterConfig_SkipsUnreachableClusters: a cluster with no resolved
// gateway endpoint cannot be routed to, so it must not appear.
func TestBuildRouterConfig_SkipsUnreachableClusters(t *testing.T) {
	tds := []aiplatformv1alpha1.TokenFactoryDeployment{
		tdWith("qwen", "Qwen/Qwen3-8B",
			aiplatformv1alpha1.TokenFactoryClusterStatus{ClusterID: "local", AIBrixGatewayEndpoint: "http://10.0.0.7"},
			aiplatformv1alpha1.TokenFactoryClusterStatus{ClusterID: "c-abc123", Phase: aiplatformv1alpha1.TokenFactoryClusterPhasePending},
		),
	}

	cfg := parseRouterConfig(t, mustBuild(t, tds))
	if len(cfg.ModelList) != 1 {
		t.Fatalf("model_list: got %d entries want 1: %+v", len(cfg.ModelList), cfg.ModelList)
	}
	if cfg.ModelList[0].Info.ID != resourceName("default", "qwen")+"@local" {
		t.Errorf("kept the wrong cluster: %q", cfg.ModelList[0].Info.ID)
	}
}

// TestBuildRouterConfig_Empty: no deployments still yields a valid config, so
// the router starts rather than crash-looping on a malformed file.
func TestBuildRouterConfig_Empty(t *testing.T) {
	out := mustBuild(t, nil)
	cfg := parseRouterConfig(t, out)
	if len(cfg.ModelList) != 0 {
		t.Errorf("model_list: got %+v want empty", cfg.ModelList)
	}
	if !strings.Contains(out, "model_list") {
		t.Errorf("config should still declare model_list:\n%s", out)
	}
}

func mustBuild(t *testing.T, tds []aiplatformv1alpha1.TokenFactoryDeployment) string {
	t.Helper()
	out, err := buildRouterConfig(tds)
	if err != nil {
		t.Fatalf("buildRouterConfig: %v", err)
	}
	return out
}

// TestRouterConfigReconciler_WritesConfigMap covers the reconcile loop end to
// end: every deployment in the cluster is folded into the one ConfigMap the
// meta-gateway mounts.
func TestRouterConfigReconciler_WritesConfigMap(t *testing.T) {
	scheme := newTestScheme(t)
	if err := corev1.AddToScheme(scheme); err != nil {
		t.Fatalf("add corev1: %v", err)
	}
	a := tdWith("qwen", "Qwen/Qwen3-8B",
		aiplatformv1alpha1.TokenFactoryClusterStatus{ClusterID: "local", AIBrixGatewayEndpoint: "http://10.0.0.7"})
	b := tdWith("llama", "meta-llama/Llama-3.1-8B",
		aiplatformv1alpha1.TokenFactoryClusterStatus{ClusterID: "local", AIBrixGatewayEndpoint: "http://10.0.0.7"})
	c := fake.NewClientBuilder().WithScheme(scheme).WithObjects(&a, &b).Build()
	r := &RouterConfigReconciler{Client: c, Scheme: scheme, OperatorNamespace: testOperatorNS}

	if _, err := r.Reconcile(context.Background(), ctrl.Request{}); err != nil {
		t.Fatalf("Reconcile: %v", err)
	}

	var cm corev1.ConfigMap
	if err := c.Get(context.Background(), types.NamespacedName{Namespace: testOperatorNS, Name: RouterConfigMapName}, &cm); err != nil {
		t.Fatalf("get router ConfigMap: %v", err)
	}
	cfg := parseRouterConfig(t, cm.Data[RouterConfigKey])
	if len(cfg.ModelList) != 2 {
		t.Fatalf("model_list: got %d entries want 2: %+v", len(cfg.ModelList), cfg.ModelList)
	}
}
