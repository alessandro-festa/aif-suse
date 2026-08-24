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
	"fmt"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"sigs.k8s.io/controller-runtime/pkg/client"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
	"github.com/SUSE/aif-operator/internal/tokenfactory"
)

// Resolving status.clusterStatuses[].aibrixGatewayEndpoint — the address the
// Token Factory meta-gateway routes to for a given cluster.
//
// Two sources, in order:
//  1. Settings.spec.tokenFactory.clusterGateways[] — an admin-supplied pin.
//     Required for downstream clusters: the operator only ever writes to those
//     (Fleet Bundles, see internal/cluster/client.go), it has no read path.
//  2. The local cluster's Gateway object, which the operator can read directly.
//     Its status.addresses is populated by Envoy Gateway once the Gateway is
//     programmed, and is stabler than digging through Envoy's own Services.
const (
	localClusterID = "local"
	// The singleton Settings CR in the operator namespace.
	operatorSettingsName = tokenfactory.SettingsName
	// The listener AIBrix v0.7.0 serves inference on; see rayclusterfleet.go
	// for the Gateway's namespace/name.
	aibrixHTTPListenerName = "http"
)

var gatewayGVK = schema.GroupVersionKind{
	Group: "gateway.networking.k8s.io", Version: "v1", Kind: "Gateway",
}

// gatewayOverrides reads the admin-pinned per-cluster endpoints. Missing
// Settings is not an error — no pins configured.
func (r *TokenFactoryDeploymentReconciler) gatewayOverrides(ctx context.Context) (map[string]string, error) {
	var s aiplatformv1alpha1.Settings
	err := r.Get(ctx, types.NamespacedName{
		Namespace: r.OperatorNamespace,
		Name:      operatorSettingsName,
	}, &s)
	if err != nil {
		return nil, client.IgnoreNotFound(err)
	}
	pins := make(map[string]string, len(s.Spec.TokenFactory.ClusterGateways))
	for _, g := range s.Spec.TokenFactory.ClusterGateways {
		pins[g.ClusterID] = g.Endpoint
	}
	return pins, nil
}

// resolveGatewayEndpoint returns the gateway base URL for one cluster, or ""
// with a message explaining what the admin must do.
func (r *TokenFactoryDeploymentReconciler) resolveGatewayEndpoint(ctx context.Context, clusterID string, pins map[string]string) (string, string) {
	if ep := pins[clusterID]; ep != "" {
		return ep, ""
	}
	if clusterID != localClusterID {
		return "", fmt.Sprintf("AIBrix gateway address unknown for cluster %s: add it to Settings spec.tokenFactory.clusterGateways", clusterID)
	}
	ep, err := r.localGatewayEndpoint(ctx)
	if err != nil {
		return "", fmt.Sprintf("read Gateway %s/%s: %v", aibrixGatewayNamespace, aibrixGatewayName, err)
	}
	if ep == "" {
		return "", fmt.Sprintf("Gateway %s/%s has no programmed address yet", aibrixGatewayNamespace, aibrixGatewayName)
	}
	return ep, ""
}

// localGatewayEndpoint builds the base URL from the local AIBrix Gateway's
// first status address and its "http" listener. Returns "" (no error) when the
// Gateway is absent or not yet programmed — both are transient states during
// AIBrix bootstrap, not failures.
func (r *TokenFactoryDeploymentReconciler) localGatewayEndpoint(ctx context.Context) (string, error) {
	gw := &unstructured.Unstructured{}
	gw.SetGroupVersionKind(gatewayGVK)
	if err := r.Get(ctx, types.NamespacedName{
		Namespace: aibrixGatewayNamespace,
		Name:      aibrixGatewayName,
	}, gw); err != nil {
		return "", client.IgnoreNotFound(err)
	}

	addr := firstGatewayAddress(gw)
	if addr == "" {
		return "", nil
	}
	scheme, port := httpListener(gw)
	if port == 0 {
		return "", nil
	}
	return gatewayURL(scheme, addr, port), nil
}

func firstGatewayAddress(gw *unstructured.Unstructured) string {
	addresses, _, _ := unstructured.NestedSlice(gw.Object, "status", "addresses")
	for _, a := range addresses {
		m, ok := a.(map[string]any)
		if !ok {
			continue
		}
		if v, _, _ := unstructured.NestedString(m, "value"); v != "" {
			return v
		}
	}
	return ""
}

// httpListener returns the URL scheme and port of the listener AIBrix serves
// inference on. Falls back to the first listener when none is named "http".
func httpListener(gw *unstructured.Unstructured) (string, int64) {
	listeners, _, _ := unstructured.NestedSlice(gw.Object, "spec", "listeners")
	var scheme string
	var port int64
	for _, l := range listeners {
		m, ok := l.(map[string]any)
		if !ok {
			continue
		}
		p, found, _ := unstructured.NestedInt64(m, "port")
		if !found {
			continue
		}
		s := "http"
		if proto, _, _ := unstructured.NestedString(m, "protocol"); proto == "HTTPS" {
			s = "https"
		}
		name, _, _ := unstructured.NestedString(m, "name")
		if name == aibrixHTTPListenerName {
			return s, p
		}
		if port == 0 {
			scheme, port = s, p
		}
	}
	return scheme, port
}

func gatewayURL(scheme, addr string, port int64) string {
	if (scheme == "http" && port == 80) || (scheme == "https" && port == 443) {
		return fmt.Sprintf("%s://%s", scheme, addr)
	}
	return fmt.Sprintf("%s://%s:%d", scheme, addr, port)
}
