package tokenfactorydeployment

import (
	"context"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
)

func routerTestScheme(t *testing.T) *runtime.Scheme {
	t.Helper()
	s := newTestScheme(t)
	if err := corev1.AddToScheme(s); err != nil {
		t.Fatalf("add corev1: %v", err)
	}
	if err := appsv1.AddToScheme(s); err != nil {
		t.Fatalf("add appsv1: %v", err)
	}
	return s
}

func configuredRouterSettings() *aiplatformv1alpha1.RouterSettings {
	return &aiplatformv1alpha1.RouterSettings{
		DatabaseURLSecretRef: &aiplatformv1alpha1.SecretKeyRef{Name: "litellm-db", Key: "url"},
		MasterKeySecretRef:   &aiplatformv1alpha1.SecretKeyRef{Name: "litellm-master", Key: "key"},
	}
}

// TestRouterDeployment_SecretsStayReferences: the database URL and master key
// must reach the pod as secret references, never as literal values baked into
// the Deployment.
func TestRouterDeployment_SecretsStayReferences(t *testing.T) {
	dep := routerDeployment(testOperatorNS, configuredRouterSettings(), "model_list: []\n")

	env := dep.Spec.Template.Spec.Containers[0].Env
	if len(env) != 2 {
		t.Fatalf("env: got %d vars want 2: %+v", len(env), env)
	}
	for _, e := range env {
		if e.Value != "" {
			t.Errorf("%s: got a literal value %q, want a secret reference", e.Name, e.Value)
		}
		if e.ValueFrom == nil || e.ValueFrom.SecretKeyRef == nil {
			t.Errorf("%s: got %+v want a secretKeyRef", e.Name, e.ValueFrom)
		}
	}
}

// TestRouterDeployment_ConfigHashRollsPods: LiteLLM reads its config once at
// startup, so a changed model list must change the pod template.
func TestRouterDeployment_ConfigHashRollsPods(t *testing.T) {
	rs := configuredRouterSettings()
	a := routerDeployment(testOperatorNS, rs, "model_list: []\n")
	b := routerDeployment(testOperatorNS, rs, "model_list:\n- model_name: x\n")

	hashA := a.Spec.Template.Annotations[configHashAnnotation]
	hashB := b.Spec.Template.Annotations[configHashAnnotation]
	if hashA == "" || hashB == "" {
		t.Fatalf("config hash annotation missing: %q, %q", hashA, hashB)
	}
	if hashA == hashB {
		t.Errorf("config hash did not change with the config: %q", hashA)
	}
	if again := routerDeployment(testOperatorNS, rs, "model_list: []\n").Spec.Template.Annotations[configHashAnnotation]; again != hashA {
		t.Errorf("config hash is not stable: %q then %q", hashA, again)
	}
}

// TestRouterDeployment_ImageOverride covers the air-gap mirror path.
func TestRouterDeployment_ImageOverride(t *testing.T) {
	if got := routerDeployment(testOperatorNS, configuredRouterSettings(), "").Spec.Template.Spec.Containers[0].Image; got != defaultRouterImage {
		t.Errorf("image: got %q want the default %q", got, defaultRouterImage)
	}
	rs := configuredRouterSettings()
	rs.Image = "registry.internal/litellm:pinned"
	if got := routerDeployment(testOperatorNS, rs, "").Spec.Template.Spec.Containers[0].Image; got != rs.Image {
		t.Errorf("image: got %q want the override %q", got, rs.Image)
	}
}

// TestReconcile_DeploysRouterOnceSettingsConfigured: no database and master key
// means no router, and supplying them brings it up.
func TestReconcile_DeploysRouterOnceSettingsConfigured(t *testing.T) {
	scheme := routerTestScheme(t)
	c := fake.NewClientBuilder().WithScheme(scheme).Build()
	r := &RouterReconciler{Client: c, Scheme: scheme, OperatorNamespace: testOperatorNS}
	ctx := context.Background()

	if _, err := r.Reconcile(ctx, ctrl.Request{}); err != nil {
		t.Fatalf("Reconcile without Settings: %v", err)
	}
	var dep appsv1.Deployment
	err := c.Get(ctx, types.NamespacedName{Namespace: testOperatorNS, Name: RouterName}, &dep)
	if !apierrors.IsNotFound(err) {
		t.Fatalf("router should not be deployed unconfigured: err=%v", err)
	}
	// The config is written regardless, so the router has something to mount
	// the moment it is configured.
	var cm corev1.ConfigMap
	if err := c.Get(ctx, types.NamespacedName{Namespace: testOperatorNS, Name: RouterConfigMapName}, &cm); err != nil {
		t.Fatalf("router config should be written regardless: %v", err)
	}

	settings := &aiplatformv1alpha1.Settings{
		ObjectMeta: metav1.ObjectMeta{Name: operatorSettingsName, Namespace: testOperatorNS},
		Spec: aiplatformv1alpha1.SettingsSpec{
			TokenFactory: aiplatformv1alpha1.TokenFactorySettings{Router: *configuredRouterSettings()},
		},
	}
	if err := c.Create(ctx, settings); err != nil {
		t.Fatalf("create Settings: %v", err)
	}
	if _, err := r.Reconcile(ctx, ctrl.Request{}); err != nil {
		t.Fatalf("Reconcile with Settings: %v", err)
	}
	if err := c.Get(ctx, types.NamespacedName{Namespace: testOperatorNS, Name: RouterName}, &dep); err != nil {
		t.Fatalf("router Deployment: %v", err)
	}
	var svc corev1.Service
	if err := c.Get(ctx, types.NamespacedName{Namespace: testOperatorNS, Name: RouterName}, &svc); err != nil {
		t.Fatalf("router Service: %v", err)
	}
	if svc.Spec.Ports[0].Port != RouterPort {
		t.Errorf("service port: got %d want %d", svc.Spec.Ports[0].Port, RouterPort)
	}
}

// TestReconcile_RemovesRouterWhenUnconfigured: unsetting the prerequisites must
// take the router down rather than leave a pod that cannot reach its database.
func TestReconcile_RemovesRouterWhenUnconfigured(t *testing.T) {
	scheme := routerTestScheme(t)
	settings := &aiplatformv1alpha1.Settings{
		ObjectMeta: metav1.ObjectMeta{Name: operatorSettingsName, Namespace: testOperatorNS},
	}
	existing := routerDeployment(testOperatorNS, configuredRouterSettings(), "")
	c := fake.NewClientBuilder().WithScheme(scheme).WithObjects(settings, existing).Build()
	r := &RouterReconciler{Client: c, Scheme: scheme, OperatorNamespace: testOperatorNS}
	ctx := context.Background()

	if _, err := r.Reconcile(ctx, ctrl.Request{}); err != nil {
		t.Fatalf("Reconcile: %v", err)
	}
	var dep appsv1.Deployment
	if err := c.Get(ctx, types.NamespacedName{Namespace: testOperatorNS, Name: RouterName}, &dep); !apierrors.IsNotFound(err) {
		t.Fatalf("router should have been removed: err=%v", err)
	}
}
