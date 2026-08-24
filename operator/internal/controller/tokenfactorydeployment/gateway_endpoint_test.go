package tokenfactorydeployment

import (
	"context"
	"strings"
	"testing"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
)

const testOperatorNS = "aif-operator"

func makeGateway(address string, listeners []any) *unstructured.Unstructured {
	gw := &unstructured.Unstructured{}
	gw.SetGroupVersionKind(gatewayGVK)
	gw.SetName(aibrixGatewayName)
	gw.SetNamespace(aibrixGatewayNamespace)
	_ = unstructured.SetNestedSlice(gw.Object, listeners, "spec", "listeners")
	if address != "" {
		_ = unstructured.SetNestedSlice(gw.Object, []any{
			map[string]any{"type": "IPAddress", "value": address},
		}, "status", "addresses")
	}
	return gw
}

func httpListeners(port int64) []any {
	return []any{map[string]any{"name": aibrixHTTPListenerName, "port": port, "protocol": "HTTP"}}
}

// TestResolveGatewayEndpoint_LocalFromGatewayStatus covers the only cluster the
// operator can discover for itself: the local one, read off the AIBrix
// Gateway's programmed address. Port 80 is elided from the URL.
func TestResolveGatewayEndpoint_LocalFromGatewayStatus(t *testing.T) {
	scheme := newTestScheme(t)
	c := fake.NewClientBuilder().WithScheme(scheme).
		WithObjects(makeGateway("10.0.0.7", httpListeners(80))).Build()
	r := &TokenFactoryDeploymentReconciler{Client: c, Scheme: scheme, OperatorNamespace: testOperatorNS}

	ep, msg := r.resolveGatewayEndpoint(context.Background(), localClusterID, nil)
	if ep != "http://10.0.0.7" {
		t.Errorf("endpoint: got %q want %q", ep, "http://10.0.0.7")
	}
	if msg != "" {
		t.Errorf("message: got %q want empty", msg)
	}
}

// TestResolveGatewayEndpoint_NonDefaultPortKept guards the URL formatting: only
// the protocol's default port is elided.
func TestResolveGatewayEndpoint_NonDefaultPortKept(t *testing.T) {
	scheme := newTestScheme(t)
	c := fake.NewClientBuilder().WithScheme(scheme).
		WithObjects(makeGateway("gw.example.com", httpListeners(8080))).Build()
	r := &TokenFactoryDeploymentReconciler{Client: c, Scheme: scheme, OperatorNamespace: testOperatorNS}

	if ep, _ := r.resolveGatewayEndpoint(context.Background(), localClusterID, nil); ep != "http://gw.example.com:8080" {
		t.Errorf("endpoint: got %q want %q", ep, "http://gw.example.com:8080")
	}
}

// TestResolveGatewayEndpoint_LocalNotProgrammed: an AIBrix install still
// converging is a transient state, not an error — empty endpoint plus a
// message saying why.
func TestResolveGatewayEndpoint_LocalNotProgrammed(t *testing.T) {
	scheme := newTestScheme(t)
	c := fake.NewClientBuilder().WithScheme(scheme).
		WithObjects(makeGateway("", httpListeners(80))).Build()
	r := &TokenFactoryDeploymentReconciler{Client: c, Scheme: scheme, OperatorNamespace: testOperatorNS}

	ep, msg := r.resolveGatewayEndpoint(context.Background(), localClusterID, nil)
	if ep != "" {
		t.Errorf("endpoint: got %q want empty", ep)
	}
	if !strings.Contains(msg, "no programmed address") {
		t.Errorf("message: got %q want a not-programmed explanation", msg)
	}
}

// TestResolveGatewayEndpoint_DownstreamNeedsPin: the operator writes to
// downstream clusters through Fleet but never reads from them, so a downstream
// address can only come from Settings.
func TestResolveGatewayEndpoint_DownstreamNeedsPin(t *testing.T) {
	scheme := newTestScheme(t)
	c := fake.NewClientBuilder().WithScheme(scheme).Build()
	r := &TokenFactoryDeploymentReconciler{Client: c, Scheme: scheme, OperatorNamespace: testOperatorNS}

	ep, msg := r.resolveGatewayEndpoint(context.Background(), "c-abc123", nil)
	if ep != "" {
		t.Errorf("endpoint: got %q want empty", ep)
	}
	if !strings.Contains(msg, "clusterGateways") {
		t.Errorf("message: got %q want a pointer at the Settings field", msg)
	}

	pins := map[string]string{"c-abc123": "http://aibrix.eu-1.example.com"}
	if ep, msg := r.resolveGatewayEndpoint(context.Background(), "c-abc123", pins); ep != pins["c-abc123"] || msg != "" {
		t.Errorf("pinned: got (%q, %q) want (%q, \"\")", ep, msg, pins["c-abc123"])
	}
}

// TestResolveGatewayEndpoint_PinOverridesLocalDiscovery: a pin wins even for
// "local", so an admin can point the meta-gateway at an external hostname
// rather than the in-cluster address.
func TestResolveGatewayEndpoint_PinOverridesLocalDiscovery(t *testing.T) {
	scheme := newTestScheme(t)
	c := fake.NewClientBuilder().WithScheme(scheme).
		WithObjects(makeGateway("10.0.0.7", httpListeners(80))).Build()
	r := &TokenFactoryDeploymentReconciler{Client: c, Scheme: scheme, OperatorNamespace: testOperatorNS}

	pins := map[string]string{localClusterID: "https://ai.example.com"}
	if ep, _ := r.resolveGatewayEndpoint(context.Background(), localClusterID, pins); ep != "https://ai.example.com" {
		t.Errorf("endpoint: got %q want the pinned value", ep)
	}
}

// TestGatewayOverrides covers reading the pins out of the singleton Settings CR,
// including the no-Settings case (nothing configured, not an error).
func TestGatewayOverrides(t *testing.T) {
	scheme := newTestScheme(t)
	c := fake.NewClientBuilder().WithScheme(scheme).Build()
	r := &TokenFactoryDeploymentReconciler{Client: c, Scheme: scheme, OperatorNamespace: testOperatorNS}

	pins, err := r.gatewayOverrides(context.Background())
	if err != nil {
		t.Fatalf("no Settings should not error: %v", err)
	}
	if len(pins) != 0 {
		t.Errorf("pins: got %v want empty", pins)
	}

	settings := &aiplatformv1alpha1.Settings{
		ObjectMeta: metav1.ObjectMeta{Name: operatorSettingsName, Namespace: testOperatorNS},
		Spec: aiplatformv1alpha1.SettingsSpec{
			TokenFactory: aiplatformv1alpha1.TokenFactorySettings{
				ClusterGateways: []aiplatformv1alpha1.ClusterGatewayEndpoint{
					{ClusterID: "c-abc123", Endpoint: "http://eu-1.example.com"},
				},
			},
		},
	}
	if err := c.Create(context.Background(), settings); err != nil {
		t.Fatalf("create Settings: %v", err)
	}
	pins, err = r.gatewayOverrides(context.Background())
	if err != nil {
		t.Fatalf("gatewayOverrides: %v", err)
	}
	if pins["c-abc123"] != "http://eu-1.example.com" {
		t.Errorf("pins: got %v want the configured endpoint", pins)
	}
}

// TestMirrorFleetStatus_PopulatesEndpointForRunningOnly: the endpoint is only
// meaningful where the model is actually serving.
func TestMirrorFleetStatus_PopulatesEndpointForRunningOnly(t *testing.T) {
	td := &aiplatformv1alpha1.TokenFactoryDeployment{
		ObjectMeta: metav1.ObjectMeta{Name: "qwen", Namespace: "default"},
	}
	bundleName := resourceName("default", "qwen")

	makeBD := func(name, clusterID, state string) *unstructured.Unstructured {
		bd := &unstructured.Unstructured{}
		bd.SetGroupVersionKind(bundleDeploymentGVK)
		bd.SetName(name)
		bd.SetNamespace("cluster-fleet-ns")
		bd.SetLabels(map[string]string{
			"fleet.cattle.io/bundle-name": bundleName,
			"fleet.cattle.io/cluster":     clusterID,
		})
		_ = unstructured.SetNestedField(bd.Object, state, "status", "display", "state")
		return bd
	}

	scheme := newTestScheme(t)
	scheme.AddKnownTypeWithName(bundleDeploymentGVK, &unstructured.Unstructured{})
	scheme.AddKnownTypeWithName(bundleDeploymentGVK.GroupVersion().WithKind("BundleDeploymentList"), &unstructured.UnstructuredList{})
	c := fake.NewClientBuilder().WithScheme(scheme).
		WithObjects(makeGateway("10.0.0.7", httpListeners(80))).
		WithObjects(makeBD("bd-1", "local", "Ready"), makeBD("bd-2", "c-abc123", "WaitApplied")).
		Build()
	r := &TokenFactoryDeploymentReconciler{Client: c, Scheme: scheme, OperatorNamespace: testOperatorNS}

	if err := r.mirrorFleetStatus(context.Background(), td); err != nil {
		t.Fatalf("mirrorFleetStatus: %v", err)
	}
	got := map[string]string{}
	for _, s := range td.Status.ClusterStatuses {
		got[s.ClusterID] = s.AIBrixGatewayEndpoint
	}
	if got["local"] != "http://10.0.0.7" {
		t.Errorf("local endpoint: got %q want %q", got["local"], "http://10.0.0.7")
	}
	if got["c-abc123"] != "" {
		t.Errorf("pending cluster endpoint: got %q want empty", got["c-abc123"])
	}
}
