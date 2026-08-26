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

// Package aitenant expands an AITenant into the CRs that realise it.
//
// A tenant is one customer — an application or group of applications — served
// through the Token Factory's single endpoint. The UI used to assemble the
// same set of CRs client-side and recognise them again by a "<setup>--" name
// prefix, which gave no owner references, no cascade delete and no status
// rollup. This controller does that fan-out server-side instead; the naming
// convention is kept so a setup made by the old wizard is adopted on the first
// reconcile rather than duplicated.
//
// Ownership is deliberately split. TokenFactoryDeployments and
// ModelAccessRules belong to exactly one tenant, so they carry a controller
// reference and are pruned when they drop out of the spec. Groups and
// TokenQuotaPolicies are applied but never owned: a group is a set of people
// that outlives the tenant and may be shared with another one, and cascading a
// tenant's deletion into it would revoke somebody else's access.
package aitenant

import (
	"context"
	"fmt"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/handler"
	log "sigs.k8s.io/controller-runtime/pkg/log"
	"sigs.k8s.io/controller-runtime/pkg/reconcile"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
	"github.com/SUSE/aif-operator/internal/tokenfactory"
)

const (
	fieldOwner = "aif-operator-aitenant"

	readyCondition = "Ready"

	reasonReconciled = "Reconciled"
	reasonInvalid    = "InvalidSpec"
)

// Reconciler keeps a tenant's child CRs in step with its spec.
type Reconciler struct {
	client.Client
	Scheme *runtime.Scheme
	// OperatorNamespace is where the meta-gateway router runs.
	OperatorNamespace string
}

// +kubebuilder:rbac:groups=ai-factory.suse.com,resources=aitenants,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups=ai-factory.suse.com,resources=aitenants/status,verbs=get;update;patch
// +kubebuilder:rbac:groups=ai-factory.suse.com,resources=tokenfactorydeployments,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups=ai-factory.suse.com,resources=modelaccessrules,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups=ai-factory.suse.com,resources=groups,verbs=get;list;watch;create;update;patch
// +kubebuilder:rbac:groups=ai-factory.suse.com,resources=tokenquotapolicies,verbs=get;list;watch;create;update;patch
// +kubebuilder:rbac:groups=ai-factory.suse.com,resources=apikeys,verbs=get;list;watch
// +kubebuilder:rbac:groups="",resources=namespaces,verbs=get;list;watch;create;update;patch

func (r *Reconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	l := log.FromContext(ctx)

	var tenant aiplatformv1alpha1.AITenant
	if err := r.Get(ctx, req.NamespacedName, &tenant); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}
	// Owner references garbage-collect the owned children; the shared ones are
	// meant to survive. There is nothing to unwind, so no finalizer.
	if !tenant.DeletionTimestamp.IsZero() {
		return ctrl.Result{}, nil
	}

	if err := tokenfactory.ValidateTenant(&tenant); err != nil {
		setReady(&tenant, metav1.ConditionFalse, reasonInvalid, err.Error())
		return ctrl.Result{}, r.persistStatus(ctx, &tenant)
	}

	desired := build(&tenant)
	if err := r.apply(ctx, &tenant, desired); err != nil {
		return ctrl.Result{}, err
	}
	if err := r.prune(ctx, &tenant, desired); err != nil {
		return ctrl.Result{}, err
	}

	if err := r.observe(ctx, &tenant); err != nil {
		return ctrl.Result{}, err
	}
	setReady(&tenant, metav1.ConditionTrue, reasonReconciled,
		fmt.Sprintf("%d model(s) and %d access rule(s) applied", len(desired.Deployments), len(desired.Rules)))
	l.Info("reconciled tenant", "models", len(desired.Deployments), "rules", len(desired.Rules), "phase", tenant.Status.Phase)
	return ctrl.Result{}, r.persistStatus(ctx, &tenant)
}

// apply writes the desired children, creating the tenant's namespace first so
// the namespaced deployments have somewhere to land.
func (r *Reconciler) apply(ctx context.Context, tenant *aiplatformv1alpha1.AITenant, desired children) error {
	ns := &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: targetNamespace(tenant)}}
	ns.APIVersion, ns.Kind = "v1", "Namespace"
	objs := []client.Object{ns}
	for _, o := range desired.Groups {
		objs = append(objs, o)
	}
	for _, o := range desired.Quotas {
		objs = append(objs, o)
	}
	for _, o := range desired.Deployments {
		objs = append(objs, o)
	}
	for _, o := range desired.Rules {
		objs = append(objs, o)
	}

	for _, obj := range objs {
		if err := r.Patch(ctx, obj, client.Apply, client.ForceOwnership, client.FieldOwner(fieldOwner)); err != nil {
			return fmt.Errorf("apply %s %s: %w", obj.GetObjectKind().GroupVersionKind().Kind, obj.GetName(), err)
		}
	}
	return nil
}

// prune deletes owned children that are no longer in the spec — the case
// owner-reference garbage collection cannot cover, since the owner is still
// very much alive.
func (r *Reconciler) prune(ctx context.Context, tenant *aiplatformv1alpha1.AITenant, desired children) error {
	keepDeployments := make(map[string]bool, len(desired.Deployments))
	for _, d := range desired.Deployments {
		keepDeployments[d.Name] = true
	}
	keepRules := make(map[string]bool, len(desired.Rules))
	for _, r := range desired.Rules {
		keepRules[r.Name] = true
	}

	owned := client.MatchingLabels{tenantLabel: tenant.Name}

	var deployments aiplatformv1alpha1.TokenFactoryDeploymentList
	if err := r.List(ctx, &deployments, owned); err != nil {
		return fmt.Errorf("list owned deployments: %w", err)
	}
	for i := range deployments.Items {
		if keepDeployments[deployments.Items[i].Name] {
			continue
		}
		if err := r.Delete(ctx, &deployments.Items[i]); err != nil && !isGone(err) {
			return fmt.Errorf("prune deployment %s: %w", deployments.Items[i].Name, err)
		}
	}

	var rules aiplatformv1alpha1.ModelAccessRuleList
	if err := r.List(ctx, &rules, owned); err != nil {
		return fmt.Errorf("list owned access rules: %w", err)
	}
	for i := range rules.Items {
		if keepRules[rules.Items[i].Name] {
			continue
		}
		if err := r.Delete(ctx, &rules.Items[i]); err != nil && !isGone(err) {
			return fmt.Errorf("prune access rule %s: %w", rules.Items[i].Name, err)
		}
	}
	return nil
}

// observe reads the children back and rolls their state up onto the tenant.
func (r *Reconciler) observe(ctx context.Context, tenant *aiplatformv1alpha1.AITenant) error {
	var deployments aiplatformv1alpha1.TokenFactoryDeploymentList
	if err := r.List(ctx, &deployments, client.MatchingLabels{tenantLabel: tenant.Name}); err != nil {
		return fmt.Errorf("list deployments: %w", err)
	}
	var quotas aiplatformv1alpha1.TokenQuotaPolicyList
	if err := r.List(ctx, &quotas); err != nil {
		return fmt.Errorf("list quota policies: %w", err)
	}
	var keys aiplatformv1alpha1.ApiKeyList
	if err := r.List(ctx, &keys); err != nil {
		return fmt.Errorf("list api keys: %w", err)
	}

	// An unreadable external address is not worth failing the whole status
	// over — the in-cluster endpoint is the one the tenant cannot work without.
	external, err := tokenfactory.ExternalRouterURL(ctx, r.Client, r.OperatorNamespace)
	if err != nil {
		log.FromContext(ctx).Error(err, "resolve external router endpoint")
	}

	status := rollup(tenant, deployments.Items, quotas.Items, keys.Items,
		tokenfactory.RouterURL(r.OperatorNamespace), external)
	status.Conditions = tenant.Status.Conditions
	tenant.Status = status
	return nil
}

func (r *Reconciler) persistStatus(ctx context.Context, tenant *aiplatformv1alpha1.AITenant) error {
	tenant.Status.ObservedGeneration = tenant.Generation
	return client.IgnoreNotFound(r.Status().Update(ctx, tenant))
}

func setReady(tenant *aiplatformv1alpha1.AITenant, status metav1.ConditionStatus, reason, message string) {
	meta.SetStatusCondition(&tenant.Status.Conditions, metav1.Condition{
		Type:               readyCondition,
		Status:             status,
		Reason:             reason,
		Message:            message,
		ObservedGeneration: tenant.Generation,
	})
}

func isGone(err error) bool {
	return client.IgnoreNotFound(err) == nil
}

func (r *Reconciler) SetupWithManager(mgr ctrl.Manager) error {
	return ctrl.NewControllerManagedBy(mgr).
		For(&aiplatformv1alpha1.AITenant{}).
		Owns(&aiplatformv1alpha1.TokenFactoryDeployment{}).
		Owns(&aiplatformv1alpha1.ModelAccessRule{}).
		// Quotas are not owned, but their usage is reported on the tenant, so
		// their status still has to reach it.
		Watches(&aiplatformv1alpha1.TokenQuotaPolicy{}, handler.EnqueueRequestsFromMapFunc(
			func(ctx context.Context, obj client.Object) []reconcile.Request {
				policy, ok := obj.(*aiplatformv1alpha1.TokenQuotaPolicy)
				if !ok {
					return nil
				}
				return r.tenantsUsingGroup(ctx, policy.Spec.GroupRef)
			})).
		// Keys are issued and deleted by the REST API, not by this controller,
		// so without this watch status.apiKeyNames only caught up when
		// something else happened to touch the tenant.
		Watches(&aiplatformv1alpha1.ApiKey{}, handler.EnqueueRequestsFromMapFunc(
			func(ctx context.Context, obj client.Object) []reconcile.Request {
				key, ok := obj.(*aiplatformv1alpha1.ApiKey)
				if !ok {
					return nil
				}
				return r.tenantsUsingGroup(ctx, key.Spec.GroupRef)
			})).
		// The reported endpoint comes from Settings and, for a LoadBalancer,
		// from the router Service's assigned address. Both change outside any
		// tenant, and every tenant reports the same endpoint, so both fan out
		// to all of them.
		Watches(&aiplatformv1alpha1.Settings{}, handler.EnqueueRequestsFromMapFunc(
			func(ctx context.Context, obj client.Object) []reconcile.Request {
				if obj.GetNamespace() != r.OperatorNamespace || obj.GetName() != tokenfactory.SettingsName {
					return nil
				}
				return r.allTenants(ctx)
			})).
		Watches(&corev1.Service{}, handler.EnqueueRequestsFromMapFunc(
			func(ctx context.Context, obj client.Object) []reconcile.Request {
				if obj.GetNamespace() != r.OperatorNamespace || obj.GetName() != tokenfactory.RouterName {
					return nil
				}
				return r.allTenants(ctx)
			})).
		Named("aitenant").
		Complete(r)
}

// tenantsUsingGroup is the fan-out from a group-scoped resource to the tenants
// whose rules reference it.
// allTenants enqueues every tenant, for the cluster-wide inputs — the router's
// address and the settings behind it — that are the same for all of them.
func (r *Reconciler) allTenants(ctx context.Context) []reconcile.Request {
	var tenants aiplatformv1alpha1.AITenantList
	if err := r.List(ctx, &tenants); err != nil {
		log.FromContext(ctx).Error(err, "list AITenants for router fan-out")
		return nil
	}
	reqs := make([]reconcile.Request, 0, len(tenants.Items))
	for _, t := range tenants.Items {
		reqs = append(reqs, reconcile.Request{NamespacedName: types.NamespacedName{Name: t.Name}})
	}
	return reqs
}

func (r *Reconciler) tenantsUsingGroup(ctx context.Context, group string) []reconcile.Request {
	if group == "" {
		return nil
	}
	var tenants aiplatformv1alpha1.AITenantList
	if err := r.List(ctx, &tenants); err != nil {
		log.FromContext(ctx).Error(err, "list AITenants for group fan-out", "group", group)
		return nil
	}
	var reqs []reconcile.Request
	for _, t := range tenants.Items {
		for _, rule := range t.Spec.Rules {
			if rule.GroupRef == group {
				reqs = append(reqs, reconcile.Request{NamespacedName: types.NamespacedName{Name: t.Name}})
				break
			}
		}
	}
	return reqs
}
