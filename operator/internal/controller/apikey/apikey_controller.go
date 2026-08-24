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

// Package apikey pushes ApiKey CRs into the Token Factory meta-gateway.
//
// The CR is authoritative and the flow is one-way: allowed models come from
// the ModelAccessRules matching spec.groupRef, and the key is blocked whenever
// spec.revoked is set or the group's TokenQuotaPolicy has reached its limit.
// Nothing here writes back into a spec.
//
// Minting is deliberately not done here. A key's plaintext exists exactly once,
// in the response that creates it, and a controller has nowhere to hand it to;
// issuance belongs to the REST API, which can return it to the caller. This
// reconciler only ever sees the hash the issuer stored in spec.secretRef.
package apikey

import (
	"context"
	stderrors "errors"
	"fmt"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"
	"sigs.k8s.io/controller-runtime/pkg/handler"
	log "sigs.k8s.io/controller-runtime/pkg/log"
	"sigs.k8s.io/controller-runtime/pkg/reconcile"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
	"github.com/SUSE/aif-operator/internal/infra/litellm"
	"github.com/SUSE/aif-operator/internal/tokenfactory"
)

const (
	apiKeyFinalizer = "ai-factory.suse.com/litellm-key"

	// readyCondition reports whether the key is live at the gateway.
	readyCondition = "Ready"

	reasonSynced            = "Synced"
	reasonNotIssued         = "NotIssued"
	reasonRouterUnavailable = "RouterUnavailable"
	reasonUnknownToGateway  = "UnknownToGateway"
	reasonRevoked           = "Revoked"
	reasonNoModelAccess     = "NoModelAccess"
	reasonQuotaExceeded     = "QuotaExceeded"

	// retryInterval re-checks the two states that resolve without an event we
	// watch: a key not issued yet, and a router not configured yet.
	retryInterval = 5 * time.Minute
)

// Gateway is the slice of the LiteLLM admin API this reconciler drives.
// *litellm.Client satisfies it; tests substitute a fake.
type Gateway interface {
	UpdateKey(ctx context.Context, key string, models []string) error
	BlockKey(ctx context.Context, key string) error
	UnblockKey(ctx context.Context, key string) error
	DeleteKey(ctx context.Context, key string) error
}

// Reconciler keeps the meta-gateway's virtual keys in step with ApiKey CRs.
type Reconciler struct {
	client.Client
	Scheme *runtime.Scheme
	// OperatorNamespace holds the Settings CR and the key Secrets.
	OperatorNamespace string
	// NewGateway overrides how the admin client is built. Nil in production,
	// where it is resolved from Settings.
	NewGateway func(ctx context.Context) (Gateway, error)
}

// +kubebuilder:rbac:groups=ai-factory.suse.com,resources=apikeys,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups=ai-factory.suse.com,resources=apikeys/status,verbs=get;update;patch
// +kubebuilder:rbac:groups=ai-factory.suse.com,resources=apikeys/finalizers,verbs=update
// +kubebuilder:rbac:groups=ai-factory.suse.com,resources=modelaccessrules,verbs=get;list;watch
// +kubebuilder:rbac:groups=ai-factory.suse.com,resources=tokenquotapolicies,verbs=get;list;watch
// +kubebuilder:rbac:groups=ai-factory.suse.com,resources=settings,verbs=get;list;watch
// +kubebuilder:rbac:groups="",resources=secrets,verbs=get;list;watch;delete

func (r *Reconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	l := log.FromContext(ctx)

	var key aiplatformv1alpha1.ApiKey
	if err := r.Get(ctx, req.NamespacedName, &key); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}

	if !key.DeletionTimestamp.IsZero() {
		return r.handleDeletion(ctx, &key)
	}

	if !controllerutil.ContainsFinalizer(&key, apiKeyFinalizer) {
		controllerutil.AddFinalizer(&key, apiKeyFinalizer)
		return ctrl.Result{Requeue: true}, r.Update(ctx, &key)
	}

	token, err := r.hashedToken(ctx, &key)
	if err != nil {
		return ctrl.Result{}, err
	}
	if token == "" {
		return r.retryLater(ctx, &key, reasonNotIssued,
			"no key has been issued for this resource yet; issue one through the API")
	}

	gw, err := r.gateway(ctx)
	if err != nil {
		if stderrors.Is(err, tokenfactory.ErrRouterNotConfigured) {
			return r.retryLater(ctx, &key, reasonRouterUnavailable, err.Error())
		}
		return ctrl.Result{}, err
	}

	models, err := tokenfactory.ModelsForGroup(ctx, r.Client, key.Spec.GroupRef)
	if err != nil {
		return ctrl.Result{}, fmt.Errorf("resolve models for group %s: %w", key.Spec.GroupRef, err)
	}
	blockReason, err := r.blockReason(ctx, &key, models)
	if err != nil {
		return ctrl.Result{}, err
	}

	// An empty model list means "no access" here but "every model" to LiteLLM,
	// so it is never pushed — such a key is blocked outright instead.
	if len(models) > 0 {
		if err := gw.UpdateKey(ctx, token, models); err != nil {
			if stderrors.Is(err, litellm.ErrNotFound) {
				return r.retryLater(ctx, &key, reasonUnknownToGateway,
					"the gateway does not know this key; re-issue it through the API")
			}
			return ctrl.Result{}, fmt.Errorf("push allowed models: %w", err)
		}
	}

	// Block and unblock are pushed on every reconcile rather than diffed
	// against status: both are idempotent, and doing so repairs any drift from
	// a gateway that was rebuilt behind us.
	if blockReason != "" {
		err = gw.BlockKey(ctx, token)
	} else {
		err = gw.UnblockKey(ctx, token)
	}
	if err != nil {
		return ctrl.Result{}, fmt.Errorf("set blocked=%t: %w", blockReason != "", err)
	}

	key.Status.Models = models
	key.Status.Blocked = blockReason != ""
	if blockReason != "" {
		setReady(&key, metav1.ConditionFalse, blockReason, blockMessage(blockReason))
	} else {
		setReady(&key, metav1.ConditionTrue, reasonSynced, fmt.Sprintf("key is live for %d model(s)", len(models)))
	}
	l.Info("synced ApiKey with the meta-gateway", "models", len(models), "blocked", key.Status.Blocked)
	return ctrl.Result{}, r.persistStatus(ctx, &key)
}

// handleDeletion removes the key from the gateway before letting the CR go.
func (r *Reconciler) handleDeletion(ctx context.Context, key *aiplatformv1alpha1.ApiKey) (ctrl.Result, error) {
	if !controllerutil.ContainsFinalizer(key, apiKeyFinalizer) {
		return ctrl.Result{}, nil
	}

	token, err := r.hashedToken(ctx, key)
	if err != nil {
		return ctrl.Result{}, err
	}
	if token != "" {
		gw, err := r.gateway(ctx)
		switch {
		case stderrors.Is(err, tokenfactory.ErrRouterNotConfigured):
			// No router means no deployment, so the key cannot authenticate
			// anywhere: releasing the CR leaves nothing exploitable behind.
			// A configured-but-failing router is a different case and retries.
			log.FromContext(ctx).Info("router not configured; releasing ApiKey without a gateway delete")
		case err != nil:
			return ctrl.Result{}, err
		default:
			if err := gw.DeleteKey(ctx, token); err != nil && !stderrors.Is(err, litellm.ErrNotFound) {
				return ctrl.Result{}, fmt.Errorf("delete key at the gateway: %w", err)
			}
		}
	}

	// The hash Secret outlives the gateway call on purpose: it is how the key
	// is identified above, so it can only go once the credential is withdrawn.
	if ref := key.Spec.SecretRef; ref.Name != "" {
		secret := &corev1.Secret{ObjectMeta: metav1.ObjectMeta{Name: ref.Name, Namespace: r.OperatorNamespace}}
		if err := r.Delete(ctx, secret); err != nil && !apierrors.IsNotFound(err) {
			return ctrl.Result{}, fmt.Errorf("delete key secret %s: %w", ref.Name, err)
		}
	}

	controllerutil.RemoveFinalizer(key, apiKeyFinalizer)
	return ctrl.Result{}, client.IgnoreNotFound(r.Update(ctx, key))
}

// hashedToken reads the gateway's token hash out of the Secret spec.secretRef
// points at. An absent Secret or key means the ApiKey has not been issued yet,
// which is a state, not an error.
func (r *Reconciler) hashedToken(ctx context.Context, key *aiplatformv1alpha1.ApiKey) (string, error) {
	ref := key.Spec.SecretRef
	if ref.Name == "" || ref.Key == "" {
		return "", nil
	}
	var secret corev1.Secret
	err := r.Get(ctx, types.NamespacedName{Namespace: r.OperatorNamespace, Name: ref.Name}, &secret)
	if apierrors.IsNotFound(err) {
		return "", nil
	}
	if err != nil {
		return "", fmt.Errorf("read key secret %s: %w", ref.Name, err)
	}
	return string(secret.Data[ref.Key]), nil
}

// blockReason returns why the key must be refused, or "" if it may serve.
func (r *Reconciler) blockReason(ctx context.Context, key *aiplatformv1alpha1.ApiKey, models []string) (string, error) {
	if key.Spec.Revoked {
		return reasonRevoked, nil
	}
	if len(models) == 0 {
		return reasonNoModelAccess, nil
	}

	var policies aiplatformv1alpha1.TokenQuotaPolicyList
	if err := r.List(ctx, &policies); err != nil {
		return "", fmt.Errorf("list token quota policies: %w", err)
	}
	for _, p := range policies.Items {
		if p.Spec.GroupRef == key.Spec.GroupRef && p.Status.Phase == aiplatformv1alpha1.TokenQuotaPhaseBlocked {
			return reasonQuotaExceeded, nil
		}
	}
	return "", nil
}

func blockMessage(reason string) string {
	switch reason {
	case reasonRevoked:
		return "spec.revoked is set"
	case reasonNoModelAccess:
		return "no ModelAccessRule grants this group any model"
	case reasonQuotaExceeded:
		return "the group's token quota is exhausted"
	default:
		return reason
	}
}

func (r *Reconciler) gateway(ctx context.Context) (Gateway, error) {
	if r.NewGateway != nil {
		return r.NewGateway(ctx)
	}
	return tokenfactory.NewRouterClient(ctx, r.Client, r.OperatorNamespace)
}

// retryLater records why the key is not live and comes back later: neither a
// missing issuance nor an unconfigured router produces an event we watch.
func (r *Reconciler) retryLater(ctx context.Context, key *aiplatformv1alpha1.ApiKey, reason, message string) (ctrl.Result, error) {
	setReady(key, metav1.ConditionFalse, reason, message)
	return ctrl.Result{RequeueAfter: retryInterval}, r.persistStatus(ctx, key)
}

func (r *Reconciler) persistStatus(ctx context.Context, key *aiplatformv1alpha1.ApiKey) error {
	key.Status.ObservedGeneration = key.Generation
	return client.IgnoreNotFound(r.Status().Update(ctx, key))
}

func setReady(key *aiplatformv1alpha1.ApiKey, status metav1.ConditionStatus, reason, message string) {
	meta.SetStatusCondition(&key.Status.Conditions, metav1.Condition{
		Type:               readyCondition,
		Status:             status,
		Reason:             reason,
		Message:            message,
		ObservedGeneration: key.Generation,
	})
}

func (r *Reconciler) SetupWithManager(mgr ctrl.Manager) error {
	// Access and quota changes must reach the gateway without waiting for the
	// owning key to be touched — a quota hitting "blocked" has to bite now.
	return ctrl.NewControllerManagedBy(mgr).
		For(&aiplatformv1alpha1.ApiKey{}).
		Watches(&aiplatformv1alpha1.ModelAccessRule{}, handler.EnqueueRequestsFromMapFunc(
			func(ctx context.Context, obj client.Object) []reconcile.Request {
				rule, ok := obj.(*aiplatformv1alpha1.ModelAccessRule)
				if !ok {
					return nil
				}
				return r.keysInGroup(ctx, rule.Spec.GroupRef)
			})).
		Watches(&aiplatformv1alpha1.TokenQuotaPolicy{}, handler.EnqueueRequestsFromMapFunc(
			func(ctx context.Context, obj client.Object) []reconcile.Request {
				policy, ok := obj.(*aiplatformv1alpha1.TokenQuotaPolicy)
				if !ok {
					return nil
				}
				return r.keysInGroup(ctx, policy.Spec.GroupRef)
			})).
		Named("apikey").
		Complete(r)
}

// keysInGroup is the fan-out from a group-scoped resource to the keys it governs.
func (r *Reconciler) keysInGroup(ctx context.Context, group string) []reconcile.Request {
	if group == "" {
		return nil
	}
	var keys aiplatformv1alpha1.ApiKeyList
	if err := r.List(ctx, &keys); err != nil {
		log.FromContext(ctx).Error(err, "list ApiKeys for group fan-out", "group", group)
		return nil
	}
	var reqs []reconcile.Request
	for _, k := range keys.Items {
		if k.Spec.GroupRef == group {
			reqs = append(reqs, reconcile.Request{NamespacedName: types.NamespacedName{Name: k.Name}})
		}
	}
	return reqs
}
