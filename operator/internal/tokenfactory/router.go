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

// Package tokenfactory holds the pieces of the Token Factory meta-gateway that
// both the controllers and the REST API need: how to reach the router, and
// which models a group is allowed to call.
package tokenfactory

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/types"
	"sigs.k8s.io/controller-runtime/pkg/client"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
	"github.com/SUSE/aif-operator/internal/infra/litellm"
)

const (
	// RouterName is the Deployment/Service name of the meta-gateway.
	RouterName = "token-factory-router"
	// RouterPort is LiteLLM's default proxy port.
	RouterPort = 4000

	// SettingsName is the singleton Settings CR in the operator namespace.
	SettingsName = "settings"
)

// ErrRouterNotConfigured means Settings spec.tokenFactory.router has no master
// key yet, so the router is not deployed and its admin API cannot be called.
// Callers treat this as "not ready", not as a failure.
var ErrRouterNotConfigured = errors.New("token factory router is not configured")

// RouterURL is the router's in-cluster address.
func RouterURL(operatorNamespace string) string {
	return fmt.Sprintf("http://%s.%s:%d", RouterName, operatorNamespace, RouterPort)
}

// ExternalRouterURL is the router's address as reachable from outside the
// cluster, or "" when it is not published anywhere.
//
// Precedence is settings first: a configured PublicURL wins over anything read
// off the Service, because the whole reason to set it is that something the
// operator cannot see — an ingress controller, a corporate load balancer, a
// mesh gateway — is the real front door, and the Service address would be the
// wrong answer even though it exists.
//
// A LoadBalancer that has not been assigned an address yet reports "", which is
// correct: there is no external endpoint to hand out until the cloud provider
// finishes, and guessing one would send callers somewhere that does not answer.
func ExternalRouterURL(ctx context.Context, c client.Client, operatorNamespace string) (string, error) {
	var s aiplatformv1alpha1.Settings
	if err := c.Get(ctx, types.NamespacedName{Namespace: operatorNamespace, Name: SettingsName}, &s); err != nil {
		if apierrors.IsNotFound(err) {
			return "", nil
		}
		return "", err
	}
	rs := s.Spec.TokenFactory.Router
	if u := strings.TrimSpace(rs.PublicURL); u != "" {
		return strings.TrimSuffix(u, "/"), nil
	}
	if rs.ServiceType != corev1.ServiceTypeNodePort && rs.ServiceType != corev1.ServiceTypeLoadBalancer {
		return "", nil
	}

	var svc corev1.Service
	if err := c.Get(ctx, types.NamespacedName{Namespace: operatorNamespace, Name: RouterName}, &svc); err != nil {
		if apierrors.IsNotFound(err) {
			return "", nil
		}
		return "", err
	}
	return serviceExternalURL(&svc), nil
}

// serviceExternalURL reads a published address off a Service, or "" if it has
// none. Scheme is always http: the router serves plaintext, and anything
// terminating TLS in front of it is exactly the case PublicURL exists for.
//
// NodePort deliberately yields nothing. The port is allocated cluster-wide but
// the host is not — every node answers on it and the operator has no basis for
// preferring one, nor (by design) any RBAC to list them. An address is only
// ever reported when it is one callers can actually use, so NodePort needs
// PublicURL to name the front door.
func serviceExternalURL(svc *corev1.Service) string {
	if svc.Spec.Type != corev1.ServiceTypeLoadBalancer {
		return ""
	}
	for _, ing := range svc.Status.LoadBalancer.Ingress {
		if host := ing.Hostname; host != "" {
			return fmt.Sprintf("http://%s:%d", host, RouterPort)
		}
		if ing.IP != "" {
			return fmt.Sprintf("http://%s:%d", ing.IP, RouterPort)
		}
	}
	return ""
}

// NewRouterClient builds an admin client for the router, reading its master
// key from the Secret Settings points at.
func NewRouterClient(ctx context.Context, c client.Client, operatorNamespace string) (*litellm.Client, error) {
	var s aiplatformv1alpha1.Settings
	if err := c.Get(ctx, types.NamespacedName{Namespace: operatorNamespace, Name: SettingsName}, &s); err != nil {
		if apierrors.IsNotFound(err) {
			return nil, ErrRouterNotConfigured
		}
		return nil, err
	}
	ref := s.Spec.TokenFactory.Router.MasterKeySecretRef
	if ref == nil {
		return nil, ErrRouterNotConfigured
	}

	var secret corev1.Secret
	if err := c.Get(ctx, types.NamespacedName{Namespace: operatorNamespace, Name: ref.Name}, &secret); err != nil {
		if apierrors.IsNotFound(err) {
			return nil, fmt.Errorf("%w: secret %s not found", ErrRouterNotConfigured, ref.Name)
		}
		return nil, err
	}
	master := string(secret.Data[ref.Key])
	if master == "" {
		return nil, fmt.Errorf("%w: secret %s has no key %q", ErrRouterNotConfigured, ref.Name, ref.Key)
	}
	return litellm.New(RouterURL(operatorNamespace), master), nil
}

// ModelsForGroup is the union of the model ids every ModelAccessRule grants
// this group. An empty result means the group may call nothing — which is
// deliberately different from LiteLLM's "no restriction" reading of an empty
// list, so callers must not pass it straight through.
func ModelsForGroup(ctx context.Context, c client.Client, group string) ([]string, error) {
	var rules aiplatformv1alpha1.ModelAccessRuleList
	if err := c.List(ctx, &rules); err != nil {
		return nil, err
	}
	seen := map[string]struct{}{}
	for _, r := range rules.Items {
		if r.Spec.GroupRef != group {
			continue
		}
		for _, id := range r.Spec.ModelIds {
			seen[id] = struct{}{}
		}
	}
	models := make([]string, 0, len(seen))
	for id := range seen {
		models = append(models, id)
	}
	sort.Strings(models)
	return models, nil
}
