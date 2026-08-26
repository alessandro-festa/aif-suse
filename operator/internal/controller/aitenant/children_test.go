package aitenant

import (
	"testing"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
	"github.com/SUSE/aif-operator/internal/tokenfactory"
)

func tenant(models []aiplatformv1alpha1.AITenantModel, rules []aiplatformv1alpha1.AITenantRule) *aiplatformv1alpha1.AITenant {
	return &aiplatformv1alpha1.AITenant{
		ObjectMeta: metav1.ObjectMeta{Name: "acme", UID: "uid-acme"},
		Spec: aiplatformv1alpha1.AITenantSpec{
			DisplayName: "Acme",
			Placement: aiplatformv1alpha1.AITenantPlacement{
				TargetClusters: []string{"local", "c-eu-1"}, NodesPerCluster: 2, GPUPerNode: 4,
			},
			Models: models,
			Rules:  rules,
		},
	}
}

// model builds a valid vLLM model entry: engineVersion is required for the
// default engine (see tokenfactory.ValidateTenant).
func model(id string) aiplatformv1alpha1.AITenantModel {
	return aiplatformv1alpha1.AITenantModel{ModelId: id, EngineVersion: "0.7.1"}
}

func rule(group string, modelIDs ...string) aiplatformv1alpha1.AITenantRule {
	return aiplatformv1alpha1.AITenantRule{GroupRef: group, Members: []string{"a@example.com"}, ModelIds: modelIDs}
}

// TestBuild_OneDeploymentPerModel: list order is the reply priority the
// wizard collected, and it has to survive into the child spec.
func TestBuild_OneDeploymentPerModel(t *testing.T) {
	tn := tenant([]aiplatformv1alpha1.AITenantModel{model("Qwen/Qwen3-8B"), model("meta-llama/Llama-3.1-70B")}, nil)

	c := build(tn)

	if len(c.Deployments) != 2 {
		t.Fatalf("deployments: got %d want 2", len(c.Deployments))
	}
	first := c.Deployments[0]
	if first.Name != "acme--qwen-qwen3-8b" {
		t.Errorf("name: got %q want the <tenant>--<slug> convention", first.Name)
	}
	if first.Namespace != "tenant-acme" || first.Spec.TargetNamespace != "tenant-acme" {
		t.Errorf("namespace: got %q/%q want tenant-acme", first.Namespace, first.Spec.TargetNamespace)
	}
	if first.Spec.Priority != 0 || c.Deployments[1].Spec.Priority != 1 {
		t.Errorf("priority: got %d,%d want 0,1", first.Spec.Priority, c.Deployments[1].Spec.Priority)
	}
	if first.Spec.Engine != aiplatformv1alpha1.TokenFactoryEngineUpstreamVLLM {
		t.Errorf("engine: got %q want the upstream-vllm default", first.Spec.Engine)
	}
	if first.Spec.NodesPerCluster != 2 || first.Spec.GPUPerNode != 4 {
		t.Errorf("placement not carried through: %+v", first.Spec)
	}
	if len(first.Spec.TargetClusters) != 2 {
		t.Errorf("targetClusters: got %v", first.Spec.TargetClusters)
	}
}

// TestBuild_PerModelClustersNarrowThePlacement: a tenant serving a GPU vLLM
// model and a CPU llama.cpp model needs each on its own hardware, so a model
// may narrow the placement — and a model that says nothing still gets all of
// it.
func TestBuild_PerModelClustersNarrowThePlacement(t *testing.T) {
	gpu := model("Qwen/Qwen3-8B")
	gpu.TargetClusters = []string{"c-eu-1"}
	tn := tenant([]aiplatformv1alpha1.AITenantModel{gpu, model("meta-llama/Llama-3.1-70B")}, nil)

	c := build(tn)

	if got := c.Deployments[0].Spec.TargetClusters; len(got) != 1 || got[0] != "c-eu-1" {
		t.Errorf("narrowed model: got %v want [c-eu-1]", got)
	}
	if got := c.Deployments[1].Spec.TargetClusters; len(got) != 2 {
		t.Errorf("unnarrowed model should inherit the whole placement: got %v", got)
	}
}

// TestBuild_ExplicitNamespaceWins: an existing setup pins its own namespace.
func TestBuild_ExplicitNamespaceWins(t *testing.T) {
	tn := tenant([]aiplatformv1alpha1.AITenantModel{model("m")}, nil)
	tn.Spec.TargetNamespace = "shared-inference"

	if got := build(tn).Deployments[0].Namespace; got != "shared-inference" {
		t.Errorf("namespace: got %q want shared-inference", got)
	}
}

// TestBuild_RuleExpandsToRuleGroupAndQuota covers the fan-out the UI used to
// do client-side.
func TestBuild_RuleExpandsToRuleGroupAndQuota(t *testing.T) {
	r := rule("team-a", "Qwen/Qwen3-8B")
	r.Quota = &aiplatformv1alpha1.AITenantQuota{LimitTokens: 1000, Window: aiplatformv1alpha1.TokenQuotaWindowMonthly, ResetDay: 1}
	tn := tenant([]aiplatformv1alpha1.AITenantModel{model("Qwen/Qwen3-8B")}, []aiplatformv1alpha1.AITenantRule{r})
	tn.Spec.GuardrailPolicyRef = "default-guardrail"

	c := build(tn)

	if len(c.Rules) != 1 || c.Rules[0].Name != "acme--team-a-access" {
		t.Fatalf("access rules: %+v", c.Rules)
	}
	if c.Rules[0].Spec.GuardrailPolicyRef != "default-guardrail" {
		t.Errorf("guardrail not propagated: %+v", c.Rules[0].Spec)
	}
	if len(c.Groups) != 1 || c.Groups[0].Name != "team-a" || len(c.Groups[0].Spec.Members) != 1 {
		t.Fatalf("groups: %+v", c.Groups)
	}
	if len(c.Quotas) != 1 || c.Quotas[0].Name != "team-a-quota" || c.Quotas[0].Spec.LimitTokens != 1000 {
		t.Fatalf("quotas: %+v", c.Quotas)
	}
}

// TestBuild_NoQuotaMeansNoPolicy: an unlimited group must not get a policy
// object, since a TokenQuotaPolicy always carries a limit.
func TestBuild_NoQuotaMeansNoPolicy(t *testing.T) {
	tn := tenant([]aiplatformv1alpha1.AITenantModel{model("m")}, []aiplatformv1alpha1.AITenantRule{rule("team-a", "m")})

	if c := build(tn); len(c.Quotas) != 0 {
		t.Errorf("quotas: got %+v want none", c.Quotas)
	}
}

// TestBuild_OnlyPerTenantChildrenAreOwned is the safety property behind the
// ownership split: cascading a tenant delete into a shared Group would revoke
// another tenant's access.
func TestBuild_OnlyPerTenantChildrenAreOwned(t *testing.T) {
	tn := tenant([]aiplatformv1alpha1.AITenantModel{model("m")}, []aiplatformv1alpha1.AITenantRule{{
		GroupRef: "team-a", ModelIds: []string{"m"},
		Quota: &aiplatformv1alpha1.AITenantQuota{LimitTokens: 1, Window: aiplatformv1alpha1.TokenQuotaWindowWeekly},
	}})

	c := build(tn)

	for _, o := range []metav1.Object{c.Deployments[0], c.Rules[0]} {
		refs := o.GetOwnerReferences()
		if len(refs) != 1 || refs[0].UID != "uid-acme" || refs[0].Controller == nil || !*refs[0].Controller {
			t.Errorf("%s: got owner refs %+v want a controller ref to the tenant", o.GetName(), refs)
		}
		if o.GetLabels()[tenantLabel] != "acme" {
			t.Errorf("%s: missing the %s label", o.GetName(), tenantLabel)
		}
	}
	for _, o := range []metav1.Object{c.Groups[0], c.Quotas[0]} {
		if refs := o.GetOwnerReferences(); len(refs) != 0 {
			t.Errorf("%s is shared and must not be owned, got %+v", o.GetName(), refs)
		}
	}
}

func TestValidate(t *testing.T) {
	cases := []struct {
		name    string
		tenant  *aiplatformv1alpha1.AITenant
		wantErr bool
	}{
		{
			name:   "a rule over the tenant's own models",
			tenant: tenant([]aiplatformv1alpha1.AITenantModel{model("m1"), model("m2")}, []aiplatformv1alpha1.AITenantRule{rule("team-a", "m1")}),
		},
		{
			name:    "a rule granting a model the tenant does not serve",
			tenant:  tenant([]aiplatformv1alpha1.AITenantModel{model("m1")}, []aiplatformv1alpha1.AITenantRule{rule("team-a", "m2")}),
			wantErr: true,
		},
		{
			// Two entries for one model would collide on the child's name.
			name:    "the same model twice",
			tenant:  tenant([]aiplatformv1alpha1.AITenantModel{model("m1"), model("m1")}, nil),
			wantErr: true,
		},
		{
			// Two rules for one group would collide on the child's name.
			name: "two rules for one group",
			tenant: tenant([]aiplatformv1alpha1.AITenantModel{model("m1")},
				[]aiplatformv1alpha1.AITenantRule{rule("team-a", "m1"), rule("team-a", "m1")}),
			wantErr: true,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := tokenfactory.ValidateTenant(tc.tenant)
			if (err != nil) != tc.wantErr {
				t.Errorf("got %v, wantErr=%t", err, tc.wantErr)
			}
		})
	}
}

func TestSlugifyModelId(t *testing.T) {
	// Must match the UI's slugifyModelId, or names stop round-tripping.
	cases := map[string]string{
		"Qwen/Qwen3-8B":            "qwen-qwen3-8b",
		"meta-llama/Llama-3.1-70B": "meta-llama-llama-3-1-70b",
		"_weird__id_":              "weird-id",
	}
	for in, want := range cases {
		if got := slugifyModelId(in); got != want {
			t.Errorf("slugifyModelId(%q): got %q want %q", in, got, want)
		}
	}
}
