package tokenquotapolicy

import (
	"context"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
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
)

// fakeGateway returns a fixed spend per key hash and records the window start
// it was asked about.
type fakeGateway struct {
	perKey map[string]int64
	since  string
	calls  int
}

func (g *fakeGateway) SpendLogs(_ context.Context, key, start string) ([]litellm.SpendLog, error) {
	g.calls++
	g.since = start
	total, ok := g.perKey[key]
	if !ok {
		return nil, litellm.ErrNotFound
	}
	// Two entries, to prove the reconciler sums rather than takes the first.
	return []litellm.SpendLog{
		{APIKey: key, TotalTokens: total / 2},
		{APIKey: key, TotalTokens: total - total/2},
	}, nil
}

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

func policy(limit int64) *aiplatformv1alpha1.TokenQuotaPolicy {
	return &aiplatformv1alpha1.TokenQuotaPolicy{
		ObjectMeta: metav1.ObjectMeta{Name: "quota"},
		Spec: aiplatformv1alpha1.TokenQuotaPolicySpec{
			GroupRef:    testGroup,
			LimitTokens: limit,
			Window:      aiplatformv1alpha1.TokenQuotaWindowMonthly,
			ResetDay:    1,
		},
	}
}

// issuedKey is an ApiKey plus the Secret carrying its gateway hash.
func issuedKey(name, group, hash string) []client.Object {
	key := &aiplatformv1alpha1.ApiKey{
		ObjectMeta: metav1.ObjectMeta{Name: name},
		Spec: aiplatformv1alpha1.ApiKeySpec{
			GroupRef:  group,
			SecretRef: aiplatformv1alpha1.SecretKeyRef{Name: name + "-token", Key: "hash"},
		},
	}
	secret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: name + "-token", Namespace: testOperatorNS},
		Data:       map[string][]byte{"hash": []byte(hash)},
	}
	return []client.Object{key, secret}
}

func newReconciler(t *testing.T, gw Gateway, objs ...client.Object) (*Reconciler, client.Client) {
	t.Helper()
	scheme := testScheme(t)
	c := fake.NewClientBuilder().
		WithScheme(scheme).
		WithObjects(objs...).
		WithStatusSubresource(&aiplatformv1alpha1.TokenQuotaPolicy{}).
		Build()
	return &Reconciler{
		Client:            c,
		Scheme:            scheme,
		OperatorNamespace: testOperatorNS,
		Now:               func() time.Time { return mustParse(t, "2026-08-24T13:45:00Z") },
		NewGateway:        func(context.Context) (Gateway, error) { return gw, nil },
	}, c
}

func run(t *testing.T, r *Reconciler) (ctrl.Result, aiplatformv1alpha1.TokenQuotaPolicy) {
	t.Helper()
	res, err := r.Reconcile(context.Background(), ctrl.Request{NamespacedName: types.NamespacedName{Name: "quota"}})
	if err != nil {
		t.Fatalf("Reconcile: %v", err)
	}
	var got aiplatformv1alpha1.TokenQuotaPolicy
	if err := r.Get(context.Background(), types.NamespacedName{Name: "quota"}, &got); err != nil {
		t.Fatalf("get policy: %v", err)
	}
	return res, got
}

func flatten(groups ...[]client.Object) []client.Object {
	var all []client.Object
	for _, g := range groups {
		all = append(all, g...)
	}
	return all
}

// TestReconcile_SumsEveryKeyInTheGroup: a group's budget spans all its keys,
// so usage has to be totalled across them.
func TestReconcile_SumsEveryKeyInTheGroup(t *testing.T) {
	gw := &fakeGateway{perKey: map[string]int64{"hash-1": 300, "hash-2": 200}}
	objs := flatten([]client.Object{policy(1000)}, issuedKey("k1", testGroup, "hash-1"), issuedKey("k2", testGroup, "hash-2"))
	r, _ := newReconciler(t, gw, objs...)

	_, got := run(t, r)

	if got.Status.UsedTokens != 500 {
		t.Errorf("usedTokens: got %d want 500", got.Status.UsedTokens)
	}
	if got.Status.UsagePercent != 50 {
		t.Errorf("usagePercent: got %d want 50", got.Status.UsagePercent)
	}
	if got.Status.Phase != aiplatformv1alpha1.TokenQuotaPhaseNormal {
		t.Errorf("phase: got %q want normal", got.Status.Phase)
	}
	// Spend is asked for from the window start, not from the beginning of time.
	if gw.since != "2026-08-01T00:00:00Z" {
		t.Errorf("spend logs queried from %q want the window start", gw.since)
	}
	if got.Status.WindowStart == nil || got.Status.WindowEnd == nil || got.Status.LastEvaluated == nil {
		t.Errorf("window bookkeeping missing: %+v", got.Status)
	}
}

// TestReconcile_IgnoresOtherGroupsKeys guards one tenant's usage from being
// charged to another.
func TestReconcile_IgnoresOtherGroupsKeys(t *testing.T) {
	gw := &fakeGateway{perKey: map[string]int64{"hash-1": 100, "hash-b": 900}}
	objs := flatten([]client.Object{policy(1000)}, issuedKey("k1", testGroup, "hash-1"), issuedKey("kb", "team-b", "hash-b"))
	r, _ := newReconciler(t, gw, objs...)

	_, got := run(t, r)

	if got.Status.UsedTokens != 100 {
		t.Errorf("usedTokens: got %d want 100", got.Status.UsedTokens)
	}
	if gw.calls != 1 {
		t.Errorf("gateway calls: got %d want 1", gw.calls)
	}
}

// TestReconcile_BlocksAtTheLimit is what the ApiKey controller watches for.
func TestReconcile_BlocksAtTheLimit(t *testing.T) {
	gw := &fakeGateway{perKey: map[string]int64{"hash-1": 1000}}
	objs := flatten([]client.Object{policy(1000)}, issuedKey("k1", testGroup, "hash-1"))
	r, _ := newReconciler(t, gw, objs...)

	res, got := run(t, r)

	if got.Status.Phase != aiplatformv1alpha1.TokenQuotaPhaseBlocked {
		t.Errorf("phase: got %q want blocked", got.Status.Phase)
	}
	cond := meta.FindStatusCondition(got.Status.Conditions, readyCondition)
	if cond == nil || cond.Reason != reasonQuotaExceeded {
		t.Errorf("ready condition: got %+v", cond)
	}
	// The window ends 2026-09-01, well beyond the blocked cadence.
	if res.RequeueAfter != blockedInterval {
		t.Errorf("requeue: got %v want %v", res.RequeueAfter, blockedInterval)
	}
}

// TestReconcile_EscalatesCadence: approaching the limit is checked far more
// often than sitting well below it.
func TestReconcile_EscalatesCadence(t *testing.T) {
	for _, tc := range []struct {
		used int64
		want time.Duration
	}{
		{500, normalInterval},
		{960, elevatedInterval},
		{985, criticalInterval},
	} {
		gw := &fakeGateway{perKey: map[string]int64{"hash-1": tc.used}}
		objs := flatten([]client.Object{policy(1000)}, issuedKey("k1", testGroup, "hash-1"))
		r, _ := newReconciler(t, gw, objs...)

		res, _ := run(t, r)

		if res.RequeueAfter != tc.want {
			t.Errorf("used=%d: requeue got %v want %v", tc.used, res.RequeueAfter, tc.want)
		}
	}
}

// TestReconcile_UnissuedKeysCostNothing: a CR with no credential behind it
// must not make the gateway be called at all.
func TestReconcile_UnissuedKeysCostNothing(t *testing.T) {
	unissued := &aiplatformv1alpha1.ApiKey{
		ObjectMeta: metav1.ObjectMeta{Name: "k1"},
		Spec: aiplatformv1alpha1.ApiKeySpec{
			GroupRef:  testGroup,
			SecretRef: aiplatformv1alpha1.SecretKeyRef{Name: "k1-token", Key: "hash"},
		},
	}
	gw := &fakeGateway{perKey: map[string]int64{}}
	r, _ := newReconciler(t, gw, policy(1000), unissued)

	_, got := run(t, r)

	if gw.calls != 0 {
		t.Errorf("gateway calls: got %d want 0", gw.calls)
	}
	if got.Status.UsedTokens != 0 || got.Status.Phase != aiplatformv1alpha1.TokenQuotaPhaseNormal {
		t.Errorf("status: got %+v", got.Status)
	}
}

// TestReconcile_UnknownKeyContributesNothing: a key the gateway has forgotten
// has spent nothing there, and must not fail the whole evaluation.
func TestReconcile_UnknownKeyContributesNothing(t *testing.T) {
	gw := &fakeGateway{perKey: map[string]int64{"hash-1": 400}}
	objs := flatten([]client.Object{policy(1000)}, issuedKey("k1", testGroup, "hash-1"), issuedKey("k2", testGroup, "gone"))
	r, _ := newReconciler(t, gw, objs...)

	_, got := run(t, r)

	if got.Status.UsedTokens != 400 {
		t.Errorf("usedTokens: got %d want 400", got.Status.UsedTokens)
	}
}

// TestReconcile_RouterUnavailableKeepsTheBlock: reporting "normal" because
// usage cannot be read would unblock a group that is over its limit.
func TestReconcile_RouterUnavailableKeepsTheBlock(t *testing.T) {
	p := policy(1000)
	p.Status.Phase = aiplatformv1alpha1.TokenQuotaPhaseBlocked
	p.Status.UsedTokens = 1000
	objs := flatten([]client.Object{p}, issuedKey("k1", testGroup, "hash-1"))
	r, _ := newReconciler(t, nil, objs...)
	r.NewGateway = func(context.Context) (Gateway, error) { return nil, tokenfactory.ErrRouterNotConfigured }

	res, got := run(t, r)

	if got.Status.Phase != aiplatformv1alpha1.TokenQuotaPhaseBlocked {
		t.Errorf("phase: got %q want the block to survive", got.Status.Phase)
	}
	if got.Status.UsedTokens != 1000 {
		t.Errorf("usedTokens: got %d want the last known 1000", got.Status.UsedTokens)
	}
	cond := meta.FindStatusCondition(got.Status.Conditions, readyCondition)
	if cond == nil || cond.Reason != reasonRouterUnavailable {
		t.Errorf("ready condition: got %+v", cond)
	}
	if res.RequeueAfter != unavailableInterval {
		t.Errorf("requeue: got %v want %v", res.RequeueAfter, unavailableInterval)
	}
}
