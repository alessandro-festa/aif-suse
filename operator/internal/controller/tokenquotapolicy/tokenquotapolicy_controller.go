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

// Package tokenquotapolicy measures a group's token consumption against its
// TokenQuotaPolicy.
//
// Usage is read from the meta-gateway's spend log rather than by parsing
// inference responses: the gateway already counts every request, and its own
// budgets are denominated in USD whereas a TokenQuotaPolicy is denominated in
// tokens, so the accounting has to happen here.
//
// This controller only publishes status.phase. Enforcement belongs to the
// ApiKey controller, which watches this resource and blocks the group's keys
// the moment the phase turns blocked.
package tokenquotapolicy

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
	log "sigs.k8s.io/controller-runtime/pkg/log"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
	"github.com/SUSE/aif-operator/internal/infra/litellm"
	"github.com/SUSE/aif-operator/internal/tokenfactory"
)

const (
	readyCondition = "Ready"

	reasonWithinQuota       = "WithinQuota"
	reasonQuotaExceeded     = "QuotaExceeded"
	reasonRouterUnavailable = "RouterUnavailable"
)

// Gateway is the slice of the meta-gateway admin API usage accounting needs.
type Gateway interface {
	SpendLogs(ctx context.Context, key, startRFC3339 string) ([]litellm.SpendLog, error)
}

// Reconciler evaluates TokenQuotaPolicy usage on an escalating cadence.
type Reconciler struct {
	client.Client
	Scheme *runtime.Scheme
	// OperatorNamespace holds the Settings CR and the key hash Secrets.
	OperatorNamespace string
	// Now is overridden in tests; nil means time.Now.
	Now func() time.Time
	// NewGateway overrides how the admin client is built. Nil in production,
	// where it is resolved from Settings.
	NewGateway func(ctx context.Context) (Gateway, error)
}

// +kubebuilder:rbac:groups=ai-factory.suse.com,resources=tokenquotapolicies,verbs=get;list;watch
// +kubebuilder:rbac:groups=ai-factory.suse.com,resources=tokenquotapolicies/status,verbs=get;update;patch
// +kubebuilder:rbac:groups=ai-factory.suse.com,resources=apikeys,verbs=get;list;watch
// +kubebuilder:rbac:groups=ai-factory.suse.com,resources=settings,verbs=get;list;watch
// +kubebuilder:rbac:groups="",resources=secrets,verbs=get;list;watch

func (r *Reconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	l := log.FromContext(ctx)

	var policy aiplatformv1alpha1.TokenQuotaPolicy
	if err := r.Get(ctx, req.NamespacedName, &policy); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}

	now := r.now()
	start, end := windowBounds(now, policy.Spec)

	used, err := r.usageSince(ctx, policy.Spec.GroupRef, start)
	if err != nil {
		if stderrors.Is(err, tokenfactory.ErrRouterNotConfigured) {
			// Leave phase alone: reporting "normal" because usage cannot be
			// read would unblock a group that is over its limit.
			setReady(&policy, metav1.ConditionFalse, reasonRouterUnavailable, err.Error())
			return ctrl.Result{RequeueAfter: unavailableInterval}, r.persistStatus(ctx, &policy)
		}
		return ctrl.Result{}, err
	}

	percent := usagePercent(used, policy.Spec.LimitTokens)
	phase := phaseFor(percent)

	policy.Status.UsedTokens = used
	policy.Status.UsagePercent = percent
	policy.Status.Phase = phase
	policy.Status.WindowStart = &metav1.Time{Time: start}
	policy.Status.WindowEnd = &metav1.Time{Time: end}
	policy.Status.LastEvaluated = &metav1.Time{Time: now}
	if phase == aiplatformv1alpha1.TokenQuotaPhaseBlocked {
		setReady(&policy, metav1.ConditionFalse, reasonQuotaExceeded,
			fmt.Sprintf("%d of %d tokens used this window", used, policy.Spec.LimitTokens))
	} else {
		setReady(&policy, metav1.ConditionTrue, reasonWithinQuota,
			fmt.Sprintf("%d%% of the token budget used this window", percent))
	}

	if err := r.persistStatus(ctx, &policy); err != nil {
		return ctrl.Result{}, err
	}
	l.Info("evaluated token quota", "group", policy.Spec.GroupRef, "percent", percent, "phase", phase)
	return ctrl.Result{RequeueAfter: requeueAfter(phase, now, end)}, nil
}

// usageSince totals the tokens every key in the group has spent since start.
// Keys that have not been issued yet contribute nothing.
func (r *Reconciler) usageSince(ctx context.Context, group string, start time.Time) (int64, error) {
	var keys aiplatformv1alpha1.ApiKeyList
	if err := r.List(ctx, &keys); err != nil {
		return 0, fmt.Errorf("list api keys: %w", err)
	}

	var tokens []string
	for i := range keys.Items {
		if keys.Items[i].Spec.GroupRef != group {
			continue
		}
		token, err := r.hashedToken(ctx, &keys.Items[i])
		if err != nil {
			return 0, err
		}
		if token != "" {
			tokens = append(tokens, token)
		}
	}
	if len(tokens) == 0 {
		return 0, nil
	}

	gw, err := r.gateway(ctx)
	if err != nil {
		return 0, err
	}

	since := start.UTC().Format(time.RFC3339)
	var total int64
	for _, token := range tokens {
		logs, err := gw.SpendLogs(ctx, token, since)
		if err != nil {
			// A key the gateway has forgotten has spent nothing there; the
			// ApiKey controller is the one that reports it as unusable.
			if stderrors.Is(err, litellm.ErrNotFound) {
				continue
			}
			return 0, fmt.Errorf("read spend logs: %w", err)
		}
		for _, entry := range logs {
			total += entry.TotalTokens
		}
	}
	return total, nil
}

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

func (r *Reconciler) now() time.Time {
	if r.Now != nil {
		return r.Now()
	}
	return time.Now()
}

func (r *Reconciler) gateway(ctx context.Context) (Gateway, error) {
	if r.NewGateway != nil {
		return r.NewGateway(ctx)
	}
	return tokenfactory.NewRouterClient(ctx, r.Client, r.OperatorNamespace)
}

func (r *Reconciler) persistStatus(ctx context.Context, policy *aiplatformv1alpha1.TokenQuotaPolicy) error {
	policy.Status.ObservedGeneration = policy.Generation
	return client.IgnoreNotFound(r.Status().Update(ctx, policy))
}

func setReady(policy *aiplatformv1alpha1.TokenQuotaPolicy, status metav1.ConditionStatus, reason, message string) {
	meta.SetStatusCondition(&policy.Status.Conditions, metav1.Condition{
		Type:               readyCondition,
		Status:             status,
		Reason:             reason,
		Message:            message,
		ObservedGeneration: policy.Generation,
	})
}

func (r *Reconciler) SetupWithManager(mgr ctrl.Manager) error {
	return ctrl.NewControllerManagedBy(mgr).
		For(&aiplatformv1alpha1.TokenQuotaPolicy{}).
		Named("tokenquotapolicy").
		Complete(r)
}
