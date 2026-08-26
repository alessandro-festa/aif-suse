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
	stderrors "errors"
	"fmt"

	"k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"
	"sigs.k8s.io/controller-runtime/pkg/handler"
	log "sigs.k8s.io/controller-runtime/pkg/log"
	"sigs.k8s.io/controller-runtime/pkg/reconcile"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
	"github.com/SUSE/aif-operator/internal/cluster"
)

const tokenFactoryDeploymentFinalizer = "ai-factory.suse.com/cleanup"

var (
	bundleGVK           = schema.GroupVersionKind{Group: "fleet.cattle.io", Version: "v1alpha1", Kind: "Bundle"}
	bundleDeploymentGVK = schema.GroupVersionKind{Group: "fleet.cattle.io", Version: "v1alpha1", Kind: "BundleDeployment"}
	fleetNamespaces     = []string{"fleet-local", "fleet-default"}
)

// TokenFactoryDeploymentReconciler reconciles TokenFactoryDeployment objects:
// for each spec.targetClusters entry it ensures AIBrix is bootstrapped there
// (Phase 1, cluster.ApplyAIBrixBundle) and delivers the workload exposing the
// model (manifests.go's buildModelResources), then mirrors Fleet's
// per-cluster BundleDeployment state into status.clusterStatuses — the same
// technique AIWorkloadReconciler uses for its Fleet-strategy workloads.
type TokenFactoryDeploymentReconciler struct {
	client.Client
	Scheme *runtime.Scheme
	// OperatorNamespace is where the singleton Settings CR lives.
	OperatorNamespace string
}

// +kubebuilder:rbac:groups=ai-factory.suse.com,resources=tokenfactorydeployments,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups=ai-factory.suse.com,resources=tokenfactorydeployments/status,verbs=get;update;patch
// +kubebuilder:rbac:groups=ai-factory.suse.com,resources=tokenfactorydeployments/finalizers,verbs=update
// +kubebuilder:rbac:groups=fleet.cattle.io,resources=bundles,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups=fleet.cattle.io,resources=bundledeployments,verbs=get;list;watch
// +kubebuilder:rbac:groups=ai-factory.suse.com,resources=settings,verbs=get;list;watch
// +kubebuilder:rbac:groups=gateway.networking.k8s.io,resources=gateways,verbs=get;list;watch

func (r *TokenFactoryDeploymentReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	l := log.FromContext(ctx)

	var td aiplatformv1alpha1.TokenFactoryDeployment
	if err := r.Get(ctx, req.NamespacedName, &td); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}

	if !td.DeletionTimestamp.IsZero() {
		return r.handleDeletion(ctx, &td)
	}

	if !controllerutil.ContainsFinalizer(&td, tokenFactoryDeploymentFinalizer) {
		controllerutil.AddFinalizer(&td, tokenFactoryDeploymentFinalizer)
		return ctrl.Result{Requeue: true}, r.Update(ctx, &td)
	}

	if err := r.reconcileClusters(ctx, &td); err != nil {
		l.Error(err, "reconcile clusters failed")
		if statusErr := r.Status().Update(ctx, &td); statusErr != nil {
			l.Error(statusErr, "failed to persist status after reconcile error")
		}
		return ctrl.Result{}, err
	}

	if err := r.mirrorFleetStatus(ctx, &td); err != nil {
		return ctrl.Result{}, err
	}
	td.Status.ObservedGeneration = td.Generation
	if err := r.Status().Update(ctx, &td); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}

	l.Info("reconciled TokenFactoryDeployment", "clusters", len(td.Status.ClusterStatuses))
	return ctrl.Result{}, nil
}

// reconcileClusters ensures AIBrix is bootstrapped on every target cluster
// (idempotent, shared infra — see cluster.ApplyAIBrixBundle) and delivers the
// RayClusterFleet Bundle covering all of them.
func (r *TokenFactoryDeploymentReconciler) reconcileClusters(ctx context.Context, td *aiplatformv1alpha1.TokenFactoryDeployment) error {
	for _, clusterID := range td.Spec.TargetClusters {
		workspace := "fleet-default"
		if clusterID == "local" {
			workspace = "fleet-local"
		}
		if err := cluster.ApplyAIBrixBundle(ctx, r.Client, cluster.AIBrixBundleOptions{
			ClusterID:      clusterID,
			FleetWorkspace: workspace,
		}); err != nil {
			return fmt.Errorf("bootstrap AIBrix on cluster %s: %w", clusterID, err)
		}
	}
	return r.deliverModelBundle(ctx, td)
}

// deliverModelBundle ships one Fleet Bundle per Fleet workspace (fleet-local
// for the "local" sentinel, fleet-default for everything else — mirroring
// internal/controller/aiworkload/blueprint.go's local/downstream split)
// carrying the same workload/Service/HTTPRoute content to every
// spec.targetClusters entry. A workspace whose targets all disappeared (the
// CR was edited to drop clusters) has its Bundle deleted.
func (r *TokenFactoryDeploymentReconciler) deliverModelBundle(ctx context.Context, td *aiplatformv1alpha1.TokenFactoryDeployment) error {
	content, err := buildModelResources(td)
	if err != nil {
		return fmt.Errorf("build model resources: %w", err)
	}

	localTargets := make([]any, 0)
	downstreamTargets := make([]any, 0)
	for _, id := range td.Spec.TargetClusters {
		if id == "local" {
			localTargets = append(localTargets, map[string]any{"clusterName": "local"})
		} else {
			downstreamTargets = append(downstreamTargets, map[string]any{
				"clusterSelector": map[string]any{
					"matchLabels": map[string]any{"management.cattle.io/cluster-name": id},
				},
			})
		}
	}

	bundleName := resourceName(td.Namespace, td.Name)
	for _, pair := range []struct {
		ns      string
		targets []any
	}{
		{"fleet-local", localTargets},
		{"fleet-default", downstreamTargets},
	} {
		if len(pair.targets) == 0 {
			if err := r.deleteBundleFrom(ctx, pair.ns, bundleName); err != nil {
				return err
			}
			continue
		}

		bundle := &unstructured.Unstructured{}
		bundle.SetGroupVersionKind(bundleGVK)
		bundle.SetName(bundleName)
		bundle.SetNamespace(pair.ns)
		bundle.SetLabels(map[string]string{
			"ai-factory.suse.com/owner-name":      td.Name,
			"ai-factory.suse.com/owner-namespace": td.Namespace,
		})
		spec := map[string]any{
			"resources": []any{
				map[string]any{"name": "rayclusterfleet.yaml", "content": content},
			},
			"targets": pair.targets,
			"helm": map[string]any{
				// resourceName caps at 63 (DNS label) but Fleet rejects a
				// releaseName over 53, so the Bundle name cannot be reused
				// verbatim — a tenant-generated name lands between the two
				// limits and Fleet refuses the whole Bundle.
				"releaseName":   cluster.HelmReleaseName(bundleName),
				"takeOwnership": true,
			},
		}
		if err := unstructured.SetNestedField(bundle.Object, spec, "spec"); err != nil {
			return fmt.Errorf("set bundle spec: %w", err)
		}
		if err := r.Patch(ctx, bundle, client.Apply, client.ForceOwnership, client.FieldOwner("aif-operator")); err != nil {
			return fmt.Errorf("patch bundle %s/%s: %w", pair.ns, bundleName, err)
		}
	}
	return nil
}

func (r *TokenFactoryDeploymentReconciler) deleteBundleFrom(ctx context.Context, namespace, name string) error {
	b := &unstructured.Unstructured{}
	b.SetGroupVersionKind(bundleGVK)
	b.SetName(name)
	b.SetNamespace(namespace)
	if err := r.Delete(ctx, b); err != nil && !errors.IsNotFound(err) {
		return fmt.Errorf("delete bundle %s/%s: %w", namespace, name, err)
	}
	return nil
}

// mirrorFleetStatus reads Fleet's per-cluster BundleDeployment state for this
// TokenFactoryDeployment's Bundle(s) into status.clusterStatuses. Mirrors
// AIWorkloadReconciler.mirrorFleetStatus.
func (r *TokenFactoryDeploymentReconciler) mirrorFleetStatus(ctx context.Context, td *aiplatformv1alpha1.TokenFactoryDeployment) error {
	bundleName := resourceName(td.Namespace, td.Name)
	bdList := &unstructured.UnstructuredList{}
	bdList.SetGroupVersionKind(schema.GroupVersionKind{
		Group: "fleet.cattle.io", Version: "v1alpha1", Kind: "BundleDeploymentList",
	})
	if err := r.List(ctx, bdList, client.MatchingLabels{
		"fleet.cattle.io/bundle-name": bundleName,
	}); err != nil {
		return err
	}

	pins, err := r.gatewayOverrides(ctx)
	if err != nil {
		return err
	}

	statuses := make([]aiplatformv1alpha1.TokenFactoryClusterStatus, 0, len(bdList.Items))
	for _, bd := range bdList.Items {
		clusterID, _, _ := unstructured.NestedString(bd.Object, "metadata", "labels", "fleet.cattle.io/cluster")
		if clusterID == "" {
			continue
		}
		state, _, _ := unstructured.NestedString(bd.Object, "status", "display", "state")
		message, _, _ := unstructured.NestedString(bd.Object, "status", "display", "message")
		phase := fleetStateToClusterPhase(state)
		// The endpoint only means anything once the model is actually
		// serving there, so resolve it for Running clusters only — and
		// surface why it could not be resolved in place of Fleet's
		// (now empty) message.
		var endpoint string
		if phase == aiplatformv1alpha1.TokenFactoryClusterPhaseRunning {
			endpoint, message = r.resolveGatewayEndpoint(ctx, clusterID, pins)
		}
		statuses = append(statuses, aiplatformv1alpha1.TokenFactoryClusterStatus{
			ClusterID:             clusterID,
			Phase:                 phase,
			AIBrixGatewayEndpoint: endpoint,
			Message:               message,
		})
	}
	td.Status.ClusterStatuses = statuses
	return nil
}

func fleetStateToClusterPhase(state string) aiplatformv1alpha1.TokenFactoryClusterPhase {
	switch state {
	case "Ready", "Modified":
		return aiplatformv1alpha1.TokenFactoryClusterPhaseRunning
	case "ErrApplied":
		return aiplatformv1alpha1.TokenFactoryClusterPhaseFailed
	default:
		return aiplatformv1alpha1.TokenFactoryClusterPhasePending
	}
}

// handleDeletion removes the RayClusterFleet Bundle(s) this TokenFactoryDeployment
// owns. AIBrix itself is left installed — it is shared cluster infrastructure
// (see cluster.ApplyAIBrixBundle) that other TokenFactoryDeployments may still use.
func (r *TokenFactoryDeploymentReconciler) handleDeletion(ctx context.Context, td *aiplatformv1alpha1.TokenFactoryDeployment) (ctrl.Result, error) {
	bundleName := resourceName(td.Namespace, td.Name)
	var errs []error
	for _, ns := range fleetNamespaces {
		if err := r.deleteBundleFrom(ctx, ns, bundleName); err != nil {
			errs = append(errs, err)
		}
	}
	if err := stderrors.Join(errs...); err != nil {
		return ctrl.Result{}, err
	}
	controllerutil.RemoveFinalizer(td, tokenFactoryDeploymentFinalizer)
	return ctrl.Result{}, r.Update(ctx, td)
}

// bundleDeploymentToRequests re-enqueues the owning TokenFactoryDeployment
// when Fleet updates a BundleDeployment's status, so Ready/Failed transitions
// on the downstream cluster are reflected promptly instead of waiting for the
// next unrelated reconcile.
func (r *TokenFactoryDeploymentReconciler) bundleDeploymentToRequests(ctx context.Context, obj client.Object) []reconcile.Request {
	bundleName := obj.GetLabels()["fleet.cattle.io/bundle-name"]
	if bundleName == "" {
		return nil
	}
	var list aiplatformv1alpha1.TokenFactoryDeploymentList
	if err := r.List(ctx, &list); err != nil {
		return nil
	}
	for _, td := range list.Items {
		if resourceName(td.Namespace, td.Name) == bundleName {
			return []reconcile.Request{{NamespacedName: types.NamespacedName{Name: td.Name, Namespace: td.Namespace}}}
		}
	}
	return nil
}

func (r *TokenFactoryDeploymentReconciler) SetupWithManager(mgr ctrl.Manager) error {
	bd := &unstructured.Unstructured{}
	bd.SetGroupVersionKind(bundleDeploymentGVK)

	return ctrl.NewControllerManagedBy(mgr).
		For(&aiplatformv1alpha1.TokenFactoryDeployment{}).
		Watches(bd, handler.EnqueueRequestsFromMapFunc(r.bundleDeploymentToRequests)).
		Complete(r)
}
