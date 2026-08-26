package aitenant

import (
	"testing"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
)

func clusterStatus(id string, phase aiplatformv1alpha1.TokenFactoryClusterPhase, endpoint string) aiplatformv1alpha1.TokenFactoryClusterStatus {
	return aiplatformv1alpha1.TokenFactoryClusterStatus{ClusterID: id, Phase: phase, AIBrixGatewayEndpoint: endpoint}
}

func deployed(name string, statuses ...aiplatformv1alpha1.TokenFactoryClusterStatus) aiplatformv1alpha1.TokenFactoryDeployment {
	return aiplatformv1alpha1.TokenFactoryDeployment{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "tenant-acme"},
		Status:     aiplatformv1alpha1.TokenFactoryDeploymentStatus{ClusterStatuses: statuses},
	}
}

func TestDerivePhase(t *testing.T) {
	const (
		running = aiplatformv1alpha1.TokenFactoryClusterPhaseRunning
		pending = aiplatformv1alpha1.TokenFactoryClusterPhasePending
		failed  = aiplatformv1alpha1.TokenFactoryClusterPhaseFailed
	)
	cases := []struct {
		name string
		in   []aiplatformv1alpha1.TokenFactoryClusterPhase
		want aiplatformv1alpha1.AITenantPhase
	}{
		{name: "nothing reported yet", in: nil, want: aiplatformv1alpha1.AITenantPhasePending},
		{name: "everywhere up", in: []aiplatformv1alpha1.TokenFactoryClusterPhase{running, running}, want: aiplatformv1alpha1.AITenantPhaseRunning},
		{name: "nothing up yet", in: []aiplatformv1alpha1.TokenFactoryClusterPhase{pending, pending}, want: aiplatformv1alpha1.AITenantPhasePending},
		{name: "everywhere down", in: []aiplatformv1alpha1.TokenFactoryClusterPhase{failed, failed}, want: aiplatformv1alpha1.AITenantPhaseFailed},
		{name: "serving, but not everywhere", in: []aiplatformv1alpha1.TokenFactoryClusterPhase{running, failed}, want: aiplatformv1alpha1.AITenantPhaseDegraded},
		{name: "one up, one still coming", in: []aiplatformv1alpha1.TokenFactoryClusterPhase{running, pending}, want: aiplatformv1alpha1.AITenantPhaseDegraded},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := derivePhase(tc.in); got != tc.want {
				t.Errorf("got %q want %q", got, tc.want)
			}
		})
	}
}

// TestRollup_PerModelAndPerCluster: the tenant list must render from the
// tenant alone, without walking every child.
func TestRollup_PerModelAndPerCluster(t *testing.T) {
	tn := tenant([]aiplatformv1alpha1.AITenantModel{model("m1"), model("m2")}, nil)
	deployments := []aiplatformv1alpha1.TokenFactoryDeployment{
		deployed("acme--m1",
			clusterStatus("local", aiplatformv1alpha1.TokenFactoryClusterPhaseRunning, "http://10.0.0.7"),
			clusterStatus("c-eu-1", aiplatformv1alpha1.TokenFactoryClusterPhaseRunning, "http://eu"),
		),
		deployed("acme--m2",
			clusterStatus("local", aiplatformv1alpha1.TokenFactoryClusterPhaseRunning, "http://10.0.0.7"),
			clusterStatus("c-eu-1", aiplatformv1alpha1.TokenFactoryClusterPhaseFailed, ""),
		),
	}

	got := rollup(tn, deployments, nil, nil, "http://router:4000", "")

	if got.Phase != aiplatformv1alpha1.AITenantPhaseDegraded {
		t.Errorf("phase: got %q want Degraded", got.Phase)
	}
	if got.EndpointURL != "http://router:4000" {
		t.Errorf("endpointUrl: got %q", got.EndpointURL)
	}
	if len(got.Models) != 2 || got.Models[0].Phase != aiplatformv1alpha1.AITenantPhaseRunning ||
		got.Models[1].Phase != aiplatformv1alpha1.AITenantPhaseDegraded {
		t.Fatalf("per-model rollup: %+v", got.Models)
	}
	if len(got.ClusterStatuses) != 2 {
		t.Fatalf("cluster statuses: %+v", got.ClusterStatuses)
	}
	// Sorted by cluster id, so the status does not churn between reconciles.
	eu, local := got.ClusterStatuses[0], got.ClusterStatuses[1]
	if eu.ClusterID != "c-eu-1" || eu.Phase != aiplatformv1alpha1.TokenFactoryClusterPhaseFailed {
		t.Errorf("eu cluster: %+v", eu)
	}
	if local.ClusterID != "local" || local.Phase != aiplatformv1alpha1.TokenFactoryClusterPhaseRunning ||
		local.AIBrixGatewayEndpoint != "http://10.0.0.7" {
		t.Errorf("local cluster: %+v", local)
	}
}

// TestRollup_MissingDeploymentIsPending: the child is applied before it is
// observed, so an absent one is not an error.
func TestRollup_MissingDeploymentIsPending(t *testing.T) {
	tn := tenant([]aiplatformv1alpha1.AITenantModel{model("m1")}, nil)

	got := rollup(tn, nil, nil, nil, "", "")

	if got.Phase != aiplatformv1alpha1.AITenantPhasePending {
		t.Errorf("phase: got %q want Pending", got.Phase)
	}
	if len(got.Models) != 1 || got.Models[0].DeploymentName != "acme--m1" {
		t.Errorf("models: %+v", got.Models)
	}
}

// TestRollup_UsageAndKeysAreScopedToTheTenantsGroups: quota policies and keys
// are cluster-scoped and shared, so another tenant's must not leak in.
func TestRollup_UsageAndKeysAreScopedToTheTenantsGroups(t *testing.T) {
	tn := tenant([]aiplatformv1alpha1.AITenantModel{model("m1")}, []aiplatformv1alpha1.AITenantRule{rule("team-a", "m1")})
	quotas := []aiplatformv1alpha1.TokenQuotaPolicy{
		{
			ObjectMeta: metav1.ObjectMeta{Name: "team-a-quota"},
			Spec:       aiplatformv1alpha1.TokenQuotaPolicySpec{GroupRef: "team-a", LimitTokens: 1000},
			Status: aiplatformv1alpha1.TokenQuotaPolicyStatus{
				UsedTokens: 950, UsagePercent: 95, Phase: aiplatformv1alpha1.TokenQuotaPhaseElevated,
			},
		},
		{
			ObjectMeta: metav1.ObjectMeta{Name: "team-b-quota"},
			Spec:       aiplatformv1alpha1.TokenQuotaPolicySpec{GroupRef: "team-b", LimitTokens: 50},
		},
	}
	keys := []aiplatformv1alpha1.ApiKey{
		{ObjectMeta: metav1.ObjectMeta{Name: "k-a"}, Spec: aiplatformv1alpha1.ApiKeySpec{GroupRef: "team-a"}},
		{ObjectMeta: metav1.ObjectMeta{Name: "k-b"}, Spec: aiplatformv1alpha1.ApiKeySpec{GroupRef: "team-b"}},
	}

	got := rollup(tn, nil, quotas, keys, "", "")

	if len(got.Usage) != 1 || got.Usage[0].GroupRef != "team-a" || got.Usage[0].UsagePercent != 95 ||
		got.Usage[0].LimitTokens != 1000 || got.Usage[0].Phase != aiplatformv1alpha1.TokenQuotaPhaseElevated {
		t.Errorf("usage: %+v", got.Usage)
	}
	if len(got.ApiKeyNames) != 1 || got.ApiKeyNames[0] != "k-a" {
		t.Errorf("apiKeyNames: %+v", got.ApiKeyNames)
	}
}
