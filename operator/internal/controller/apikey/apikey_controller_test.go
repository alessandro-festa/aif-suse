package apikey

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
	"github.com/SUSE/aif-operator/internal/infra/litellm"
	"github.com/SUSE/aif-operator/internal/tokenfactory"
)

const (
	testOperatorNS = "aif-operator"
	testGroup      = "team-a"
	testToken      = "hashed-abc"
)

// fakeGateway records what the reconciler pushed, so the tests assert on the
// calls the proxy would see.
type fakeGateway struct {
	models    []string
	blocked   int
	unblocked int
	deleted   int
	updateErr error
}

func (g *fakeGateway) UpdateKey(_ context.Context, _ string, models []string) error {
	if g.updateErr != nil {
		return g.updateErr
	}
	g.models = models
	return nil
}
func (g *fakeGateway) BlockKey(context.Context, string) error   { g.blocked++; return nil }
func (g *fakeGateway) UnblockKey(context.Context, string) error { g.unblocked++; return nil }
func (g *fakeGateway) DeleteKey(context.Context, string) error  { g.deleted++; return nil }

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

func apiKey(name string, revoked bool) *aiplatformv1alpha1.ApiKey {
	return &aiplatformv1alpha1.ApiKey{
		ObjectMeta: metav1.ObjectMeta{Name: name, Finalizers: []string{apiKeyFinalizer}},
		Spec: aiplatformv1alpha1.ApiKeySpec{
			GroupRef:  testGroup,
			SecretRef: aiplatformv1alpha1.SecretKeyRef{Name: name + "-token", Key: "hash"},
			Revoked:   revoked,
		},
	}
}

func tokenSecret(keyName string) *corev1.Secret {
	return &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: keyName + "-token", Namespace: testOperatorNS},
		Data:       map[string][]byte{"hash": []byte(testToken)},
	}
}

func accessRule(models ...string) *aiplatformv1alpha1.ModelAccessRule {
	return &aiplatformv1alpha1.ModelAccessRule{
		ObjectMeta: metav1.ObjectMeta{Name: "rule"},
		Spec:       aiplatformv1alpha1.ModelAccessRuleSpec{GroupRef: testGroup, ModelIds: models},
	}
}

func newReconciler(t *testing.T, gw Gateway, objs ...client.Object) (*Reconciler, client.Client) {
	t.Helper()
	scheme := testScheme(t)
	c := fake.NewClientBuilder().
		WithScheme(scheme).
		WithObjects(objs...).
		WithStatusSubresource(&aiplatformv1alpha1.ApiKey{}).
		Build()
	return &Reconciler{
		Client:            c,
		Scheme:            scheme,
		OperatorNamespace: testOperatorNS,
		NewGateway:        func(context.Context) (Gateway, error) { return gw, nil },
	}, c
}

func runReconcile(t *testing.T, r *Reconciler, name string) ctrl.Result {
	t.Helper()
	res, err := r.Reconcile(context.Background(), ctrl.Request{NamespacedName: types.NamespacedName{Name: name}})
	if err != nil {
		t.Fatalf("Reconcile: %v", err)
	}
	return res
}

func get(t *testing.T, c client.Client, name string) aiplatformv1alpha1.ApiKey {
	t.Helper()
	var key aiplatformv1alpha1.ApiKey
	if err := c.Get(context.Background(), types.NamespacedName{Name: name}, &key); err != nil {
		t.Fatalf("get ApiKey: %v", err)
	}
	return key
}

func readyReason(key aiplatformv1alpha1.ApiKey) string {
	cond := meta.FindStatusCondition(key.Status.Conditions, readyCondition)
	if cond == nil {
		return ""
	}
	return cond.Reason
}

// TestReconcile_PushesModelsAndUnblocks is the happy path: an issued key whose
// group has access is live at the gateway with exactly that model set.
func TestReconcile_PushesModelsAndUnblocks(t *testing.T) {
	gw := &fakeGateway{}
	r, c := newReconciler(t, gw, apiKey("k1", false), tokenSecret("k1"), accessRule("Qwen/Qwen3-8B", "meta-llama/Llama-3.1-8B"))

	runReconcile(t, r, "k1")

	if len(gw.models) != 2 {
		t.Errorf("models pushed: got %v want both", gw.models)
	}
	if gw.unblocked != 1 || gw.blocked != 0 {
		t.Errorf("block calls: blocked=%d unblocked=%d", gw.blocked, gw.unblocked)
	}
	key := get(t, c, "k1")
	if key.Status.Blocked {
		t.Error("status.blocked: got true want false")
	}
	if got := readyReason(key); got != reasonSynced {
		t.Errorf("ready reason: got %q want %q", got, reasonSynced)
	}
}

// TestReconcile_NotIssuedDoesNotMint: a hand-created CR with no key behind it
// must never cause a mint, because the plaintext would be unrecoverable.
func TestReconcile_NotIssuedDoesNotMint(t *testing.T) {
	gw := &fakeGateway{}
	r, c := newReconciler(t, gw, apiKey("k1", false), accessRule("Qwen/Qwen3-8B"))

	res := runReconcile(t, r, "k1")

	if gw.models != nil || gw.blocked+gw.unblocked+gw.deleted != 0 {
		t.Errorf("gateway was touched: %+v", gw)
	}
	if res.RequeueAfter != retryInterval {
		t.Errorf("requeue: got %v want %v", res.RequeueAfter, retryInterval)
	}
	if got := readyReason(get(t, c, "k1")); got != reasonNotIssued {
		t.Errorf("ready reason: got %q want %q", got, reasonNotIssued)
	}
}

// TestReconcile_QuotaBlockedBlocksTheKey is the point of the whole reconciler:
// a quota reaching its limit must bite at the gateway.
func TestReconcile_QuotaBlockedBlocksTheKey(t *testing.T) {
	policy := &aiplatformv1alpha1.TokenQuotaPolicy{
		ObjectMeta: metav1.ObjectMeta{Name: "quota"},
		Spec:       aiplatformv1alpha1.TokenQuotaPolicySpec{GroupRef: testGroup, LimitTokens: 100},
		Status:     aiplatformv1alpha1.TokenQuotaPolicyStatus{Phase: aiplatformv1alpha1.TokenQuotaPhaseBlocked},
	}
	gw := &fakeGateway{}
	r, c := newReconciler(t, gw, apiKey("k1", false), tokenSecret("k1"), accessRule("Qwen/Qwen3-8B"), policy)

	runReconcile(t, r, "k1")

	if gw.blocked != 1 || gw.unblocked != 0 {
		t.Errorf("block calls: blocked=%d unblocked=%d", gw.blocked, gw.unblocked)
	}
	key := get(t, c, "k1")
	if !key.Status.Blocked {
		t.Error("status.blocked: got false want true")
	}
	if got := readyReason(key); got != reasonQuotaExceeded {
		t.Errorf("ready reason: got %q want %q", got, reasonQuotaExceeded)
	}
}

// TestReconcile_QuotaOnAnotherGroupIsIgnored guards the group fan-out from
// blocking every tenant on one tenant's overrun.
func TestReconcile_QuotaOnAnotherGroupIsIgnored(t *testing.T) {
	policy := &aiplatformv1alpha1.TokenQuotaPolicy{
		ObjectMeta: metav1.ObjectMeta{Name: "quota"},
		Spec:       aiplatformv1alpha1.TokenQuotaPolicySpec{GroupRef: "team-b", LimitTokens: 100},
		Status:     aiplatformv1alpha1.TokenQuotaPolicyStatus{Phase: aiplatformv1alpha1.TokenQuotaPhaseBlocked},
	}
	gw := &fakeGateway{}
	r, _ := newReconciler(t, gw, apiKey("k1", false), tokenSecret("k1"), accessRule("Qwen/Qwen3-8B"), policy)

	runReconcile(t, r, "k1")

	if gw.blocked != 0 || gw.unblocked != 1 {
		t.Errorf("block calls: blocked=%d unblocked=%d", gw.blocked, gw.unblocked)
	}
}

func TestReconcile_RevokedBlocksTheKey(t *testing.T) {
	gw := &fakeGateway{}
	r, c := newReconciler(t, gw, apiKey("k1", true), tokenSecret("k1"), accessRule("Qwen/Qwen3-8B"))

	runReconcile(t, r, "k1")

	if gw.blocked != 1 {
		t.Errorf("blocked: got %d want 1", gw.blocked)
	}
	if got := readyReason(get(t, c, "k1")); got != reasonRevoked {
		t.Errorf("ready reason: got %q want %q", got, reasonRevoked)
	}
}

// TestReconcile_NoAccessNeverPushesAnEmptyModelList: LiteLLM reads an empty
// models list as "every model", the exact opposite of what no rule means here.
func TestReconcile_NoAccessNeverPushesAnEmptyModelList(t *testing.T) {
	gw := &fakeGateway{}
	r, c := newReconciler(t, gw, apiKey("k1", false), tokenSecret("k1"))

	runReconcile(t, r, "k1")

	if gw.models != nil {
		t.Errorf("models pushed: got %v want no push at all", gw.models)
	}
	if gw.blocked != 1 {
		t.Errorf("blocked: got %d want 1", gw.blocked)
	}
	if got := readyReason(get(t, c, "k1")); got != reasonNoModelAccess {
		t.Errorf("ready reason: got %q want %q", got, reasonNoModelAccess)
	}
}

// TestReconcile_UnknownKeyDoesNotRetryForever: a key the gateway has never seen
// cannot be repaired by this controller, so it reports and backs off rather
// than failing the reconcile in a hot loop.
func TestReconcile_UnknownKeyDoesNotRetryForever(t *testing.T) {
	gw := &fakeGateway{updateErr: litellm.ErrNotFound}
	r, c := newReconciler(t, gw, apiKey("k1", false), tokenSecret("k1"), accessRule("Qwen/Qwen3-8B"))

	res := runReconcile(t, r, "k1")

	if res.RequeueAfter != retryInterval {
		t.Errorf("requeue: got %v want %v", res.RequeueAfter, retryInterval)
	}
	if got := readyReason(get(t, c, "k1")); got != reasonUnknownToGateway {
		t.Errorf("ready reason: got %q want %q", got, reasonUnknownToGateway)
	}
}

// TestReconcile_RouterUnavailableIsNotAnError: the router being unconfigured is
// a normal early state, not a reconcile failure.
func TestReconcile_RouterUnavailableIsNotAnError(t *testing.T) {
	r, c := newReconciler(t, nil, apiKey("k1", false), tokenSecret("k1"), accessRule("Qwen/Qwen3-8B"))
	r.NewGateway = func(context.Context) (Gateway, error) { return nil, tokenfactory.ErrRouterNotConfigured }

	res := runReconcile(t, r, "k1")

	if res.RequeueAfter != retryInterval {
		t.Errorf("requeue: got %v want %v", res.RequeueAfter, retryInterval)
	}
	if got := readyReason(get(t, c, "k1")); got != reasonRouterUnavailable {
		t.Errorf("ready reason: got %q want %q", got, reasonRouterUnavailable)
	}
}

// TestReconcile_DeletionRemovesTheKeyFromTheGateway: the CR must not be
// released while a usable credential survives at the gateway.
func TestReconcile_DeletionRemovesTheKeyFromTheGateway(t *testing.T) {
	key := apiKey("k1", false)
	now := metav1.Now()
	key.DeletionTimestamp = &now
	gw := &fakeGateway{}
	r, c := newReconciler(t, gw, key, tokenSecret("k1"))

	runReconcile(t, r, "k1")

	if gw.deleted != 1 {
		t.Errorf("deleted: got %d want 1", gw.deleted)
	}
	var got aiplatformv1alpha1.ApiKey
	if err := c.Get(context.Background(), types.NamespacedName{Name: "k1"}, &got); err == nil {
		t.Errorf("ApiKey still present with finalizers %v", got.Finalizers)
	}
	var secret corev1.Secret
	err := c.Get(context.Background(), types.NamespacedName{Namespace: testOperatorNS, Name: "k1-token"}, &secret)
	if !apierrors.IsNotFound(err) {
		t.Errorf("hash secret should be gone once the credential is withdrawn: err=%v", err)
	}
}

// TestKeysInGroup is the fan-out that lets a quota change reach its keys.
func TestKeysInGroup(t *testing.T) {
	other := apiKey("k2", false)
	other.Spec.GroupRef = "team-b"
	r, _ := newReconciler(t, &fakeGateway{}, apiKey("k1", false), other)

	reqs := r.keysInGroup(context.Background(), testGroup)

	if len(reqs) != 1 || reqs[0].Name != "k1" {
		t.Errorf("requests: got %v want just k1", reqs)
	}
	if got := r.keysInGroup(context.Background(), ""); got != nil {
		t.Errorf("empty group: got %v want nil", got)
	}
}
