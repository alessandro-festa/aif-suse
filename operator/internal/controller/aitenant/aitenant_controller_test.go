package aitenant

import (
	"context"
	"testing"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
)

const operatorNS = "aif-operator"

func testScheme(t *testing.T) *runtime.Scheme {
	t.Helper()
	s := runtime.NewScheme()
	if err := aiplatformv1alpha1.AddToScheme(s); err != nil {
		t.Fatalf("add api scheme: %v", err)
	}
	if err := corev1.AddToScheme(s); err != nil {
		t.Fatalf("add corev1: %v", err)
	}
	return s
}

func newReconciler(t *testing.T, objs ...client.Object) *Reconciler {
	t.Helper()
	scheme := testScheme(t)
	c := fake.NewClientBuilder().
		WithScheme(scheme).
		WithObjects(objs...).
		WithStatusSubresource(&aiplatformv1alpha1.AITenant{}).
		Build()
	return &Reconciler{Client: c, Scheme: scheme, OperatorNamespace: operatorNS}
}

func runReconcile(t *testing.T, r *Reconciler) aiplatformv1alpha1.AITenant {
	t.Helper()
	if _, err := r.Reconcile(context.Background(), ctrl.Request{NamespacedName: types.NamespacedName{Name: "acme"}}); err != nil {
		t.Fatalf("Reconcile: %v", err)
	}
	var got aiplatformv1alpha1.AITenant
	if err := r.Get(context.Background(), types.NamespacedName{Name: "acme"}, &got); err != nil {
		t.Fatalf("get tenant: %v", err)
	}
	return got
}

func readyReason(t *testing.T, tn aiplatformv1alpha1.AITenant) string {
	t.Helper()
	cond := meta.FindStatusCondition(tn.Status.Conditions, readyCondition)
	if cond == nil {
		t.Fatalf("no %s condition on %+v", readyCondition, tn.Status)
	}
	return cond.Reason
}

func quotaRule(group string, modelIDs ...string) aiplatformv1alpha1.AITenantRule {
	r := rule(group, modelIDs...)
	r.Quota = &aiplatformv1alpha1.AITenantQuota{LimitTokens: 1000, Window: aiplatformv1alpha1.TokenQuotaWindowMonthly, ResetDay: 1}
	return r
}

// TestReconcile_CreatesEveryChild is the fan-out that used to happen in the
// browser, where nothing tied the pieces together.
func TestReconcile_CreatesEveryChild(t *testing.T) {
	tn := tenant([]aiplatformv1alpha1.AITenantModel{model("m1"), model("m2")},
		[]aiplatformv1alpha1.AITenantRule{quotaRule("team-a", "m1")})
	r := newReconciler(t, tn)

	got := runReconcile(t, r)
	ctx := context.Background()

	var deployments aiplatformv1alpha1.TokenFactoryDeploymentList
	if err := r.List(ctx, &deployments); err != nil {
		t.Fatalf("list deployments: %v", err)
	}
	if len(deployments.Items) != 2 {
		t.Errorf("deployments: got %d want 2", len(deployments.Items))
	}
	var rules aiplatformv1alpha1.ModelAccessRuleList
	if err := r.List(ctx, &rules); err != nil {
		t.Fatalf("list rules: %v", err)
	}
	if len(rules.Items) != 1 || rules.Items[0].Name != "acme--team-a-access" {
		t.Errorf("access rules: %+v", rules.Items)
	}
	var group aiplatformv1alpha1.Group
	if err := r.Get(ctx, types.NamespacedName{Name: "team-a"}, &group); err != nil {
		t.Errorf("group not created: %v", err)
	}
	var quota aiplatformv1alpha1.TokenQuotaPolicy
	if err := r.Get(ctx, types.NamespacedName{Name: "team-a-quota"}, &quota); err != nil {
		t.Errorf("quota not created: %v", err)
	}
	// The namespaced children need their namespace to exist first.
	var ns corev1.Namespace
	if err := r.Get(ctx, types.NamespacedName{Name: "tenant-acme"}, &ns); err != nil {
		t.Errorf("namespace not created: %v", err)
	}
	if readyReason(t, got) != reasonReconciled {
		t.Errorf("ready reason: got %q", readyReason(t, got))
	}
	if got.Status.EndpointURL == "" {
		t.Error("status.endpointUrl is empty; the tenant's single endpoint is the point of the object")
	}
	if got.Status.ObservedGeneration != got.Generation {
		t.Errorf("observedGeneration: got %d want %d", got.Status.ObservedGeneration, got.Generation)
	}
}

// TestReconcile_DroppingAModelPrunesItsDeployment: owner-reference GC cannot
// cover this, because the owner is still alive.
func TestReconcile_DroppingAModelPrunesItsDeployment(t *testing.T) {
	tn := tenant([]aiplatformv1alpha1.AITenantModel{model("m1"), model("m2")}, nil)
	r := newReconciler(t, tn)
	runReconcile(t, r)

	ctx := context.Background()
	var live aiplatformv1alpha1.AITenant
	if err := r.Get(ctx, types.NamespacedName{Name: "acme"}, &live); err != nil {
		t.Fatalf("get tenant: %v", err)
	}
	live.Spec.Models = []aiplatformv1alpha1.AITenantModel{model("m1")}
	if err := r.Update(ctx, &live); err != nil {
		t.Fatalf("update tenant: %v", err)
	}

	runReconcile(t, r)

	var deployments aiplatformv1alpha1.TokenFactoryDeploymentList
	if err := r.List(ctx, &deployments); err != nil {
		t.Fatalf("list deployments: %v", err)
	}
	if len(deployments.Items) != 1 || deployments.Items[0].Name != "acme--m1" {
		t.Errorf("deployments after pruning: %+v", deployments.Items)
	}
}

// TestReconcile_DroppingARulePrunesAccessButKeepsTheGroup: revoking access is
// the security-relevant half; the group is people and stays.
func TestReconcile_DroppingARulePrunesAccessButKeepsTheGroup(t *testing.T) {
	tn := tenant([]aiplatformv1alpha1.AITenantModel{model("m1")},
		[]aiplatformv1alpha1.AITenantRule{quotaRule("team-a", "m1")})
	r := newReconciler(t, tn)
	runReconcile(t, r)

	ctx := context.Background()
	var live aiplatformv1alpha1.AITenant
	if err := r.Get(ctx, types.NamespacedName{Name: "acme"}, &live); err != nil {
		t.Fatalf("get tenant: %v", err)
	}
	live.Spec.Rules = nil
	if err := r.Update(ctx, &live); err != nil {
		t.Fatalf("update tenant: %v", err)
	}

	runReconcile(t, r)

	var rules aiplatformv1alpha1.ModelAccessRuleList
	if err := r.List(ctx, &rules); err != nil {
		t.Fatalf("list rules: %v", err)
	}
	if len(rules.Items) != 0 {
		t.Errorf("access rules: got %+v want none", rules.Items)
	}
	var group aiplatformv1alpha1.Group
	if err := r.Get(ctx, types.NamespacedName{Name: "team-a"}, &group); err != nil {
		t.Errorf("the group must survive the rule: %v", err)
	}
}

// TestReconcile_PruningIgnoresAnotherTenantsChildren: the label is the only
// thing separating two tenants' children in a cluster-scoped list.
func TestReconcile_PruningIgnoresAnotherTenantsChildren(t *testing.T) {
	tn := tenant([]aiplatformv1alpha1.AITenantModel{model("m1")}, nil)
	other := &aiplatformv1alpha1.TokenFactoryDeployment{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "other--m9",
			Namespace: "tenant-other",
			Labels:    map[string]string{tenantLabel: "other"},
		},
	}
	r := newReconciler(t, tn, other)

	runReconcile(t, r)

	var got aiplatformv1alpha1.TokenFactoryDeployment
	err := r.Get(context.Background(), types.NamespacedName{Namespace: "tenant-other", Name: "other--m9"}, &got)
	if err != nil {
		t.Errorf("another tenant's deployment was pruned: %v", err)
	}
}

// TestReconcile_InvalidSpecAppliesNothing: half a fan-out is harder to reason
// about than none, and the UI cannot produce this state anyway.
func TestReconcile_InvalidSpecAppliesNothing(t *testing.T) {
	tn := tenant([]aiplatformv1alpha1.AITenantModel{model("m1")},
		[]aiplatformv1alpha1.AITenantRule{rule("team-a", "not-served")})
	r := newReconciler(t, tn)

	got := runReconcile(t, r)

	if readyReason(t, got) != reasonInvalid {
		t.Errorf("ready reason: got %q want %q", readyReason(t, got), reasonInvalid)
	}
	var deployments aiplatformv1alpha1.TokenFactoryDeploymentList
	if err := r.List(context.Background(), &deployments); err != nil {
		t.Fatalf("list deployments: %v", err)
	}
	if len(deployments.Items) != 0 {
		t.Errorf("deployments: got %+v want none", deployments.Items)
	}
}

// TestReconcile_AdoptsAPreExistingSetup: a setup made by the old wizard has
// the same child names, so it must be taken over rather than duplicated.
func TestReconcile_AdoptsAPreExistingSetup(t *testing.T) {
	tn := tenant([]aiplatformv1alpha1.AITenantModel{model("m1")}, nil)
	tn.Spec.TargetNamespace = "legacy"
	existing := &aiplatformv1alpha1.TokenFactoryDeployment{
		ObjectMeta: metav1.ObjectMeta{Name: "acme--m1", Namespace: "legacy"},
		Spec: aiplatformv1alpha1.TokenFactoryDeploymentSpec{
			ModelId: "m1", TargetNamespace: "legacy", TargetClusters: []string{"local"},
		},
	}
	r := newReconciler(t, tn, existing)

	runReconcile(t, r)

	var got aiplatformv1alpha1.TokenFactoryDeployment
	if err := r.Get(context.Background(), types.NamespacedName{Namespace: "legacy", Name: "acme--m1"}, &got); err != nil {
		t.Fatalf("get adopted deployment: %v", err)
	}
	if got.Labels[tenantLabel] != "acme" {
		t.Errorf("not labelled as the tenant's: %+v", got.Labels)
	}
	if len(got.OwnerReferences) != 1 || got.OwnerReferences[0].UID != "uid-acme" {
		t.Errorf("not adopted: owner refs %+v", got.OwnerReferences)
	}
	var deployments aiplatformv1alpha1.TokenFactoryDeploymentList
	if err := r.List(context.Background(), &deployments); err != nil {
		t.Fatalf("list deployments: %v", err)
	}
	if len(deployments.Items) != 1 {
		t.Errorf("the pre-existing deployment was duplicated: %+v", deployments.Items)
	}
}

// TestReconcile_DeletingTenantDoesNothingItself — garbage collection removes
// the owned children, so the reconciler must not fight it or block on a
// finalizer it does not need.
func TestReconcile_DeletingTenantDoesNothingItself(t *testing.T) {
	now := metav1.Now()
	tn := tenant([]aiplatformv1alpha1.AITenantModel{model("m1")}, nil)
	tn.DeletionTimestamp = &now
	tn.Finalizers = []string{"test/keep-alive"}
	r := newReconciler(t, tn)

	if _, err := r.Reconcile(context.Background(), ctrl.Request{NamespacedName: types.NamespacedName{Name: "acme"}}); err != nil {
		t.Fatalf("Reconcile: %v", err)
	}

	var deployments aiplatformv1alpha1.TokenFactoryDeploymentList
	if err := r.List(context.Background(), &deployments); err != nil {
		t.Fatalf("list deployments: %v", err)
	}
	if len(deployments.Items) != 0 {
		t.Errorf("children re-applied during deletion: %+v", deployments.Items)
	}
}

// TestReconcile_MissingTenantIsNotAnError guards the delete race.
func TestReconcile_MissingTenantIsNotAnError(t *testing.T) {
	r := newReconciler(t)

	if _, err := r.Reconcile(context.Background(), ctrl.Request{NamespacedName: types.NamespacedName{Name: "gone"}}); err != nil {
		t.Fatalf("Reconcile: %v", err)
	}
	var tn aiplatformv1alpha1.AITenant
	if err := r.Get(context.Background(), types.NamespacedName{Name: "gone"}, &tn); !apierrors.IsNotFound(err) {
		t.Errorf("expected the tenant to stay absent, got %v", err)
	}
}

func TestTenantsUsingGroup(t *testing.T) {
	a := tenant([]aiplatformv1alpha1.AITenantModel{model("m1")}, []aiplatformv1alpha1.AITenantRule{rule("team-a", "m1")})
	b := tenant([]aiplatformv1alpha1.AITenantModel{model("m1")}, []aiplatformv1alpha1.AITenantRule{rule("team-b", "m1")})
	b.Name = "beta"
	r := newReconciler(t, a, b)

	reqs := r.tenantsUsingGroup(context.Background(), "team-b")

	if len(reqs) != 1 || reqs[0].Name != "beta" {
		t.Errorf("fan-out: got %+v want only beta", reqs)
	}
	if got := r.tenantsUsingGroup(context.Background(), ""); got != nil {
		t.Errorf("an empty group must not fan out: %+v", got)
	}
}
