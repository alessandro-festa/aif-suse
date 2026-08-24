package tokenquotapolicy

import (
	"testing"
	"time"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
)

func mustParse(t *testing.T, s string) time.Time {
	t.Helper()
	ts, err := time.Parse(time.RFC3339, s)
	if err != nil {
		t.Fatalf("parse %q: %v", s, err)
	}
	return ts
}

func TestWindowBounds(t *testing.T) {
	cases := []struct {
		name       string
		now        string
		window     aiplatformv1alpha1.TokenQuotaWindow
		resetDay   int32
		start, end string
	}{
		{
			name: "weekly resets on the most recent matching weekday",
			// 2026-08-24 is a Monday; resetDay 1 = Monday, so today.
			now: "2026-08-24T13:45:00Z", window: aiplatformv1alpha1.TokenQuotaWindowWeekly, resetDay: 1,
			start: "2026-08-24T00:00:00Z", end: "2026-08-31T00:00:00Z",
		},
		{
			name: "weekly looks back when the reset day is later in the week",
			now:  "2026-08-24T13:45:00Z", window: aiplatformv1alpha1.TokenQuotaWindowWeekly, resetDay: 3,
			start: "2026-08-19T00:00:00Z", end: "2026-08-26T00:00:00Z",
		},
		{
			name: "weekly defaults to Sunday",
			now:  "2026-08-24T13:45:00Z", window: aiplatformv1alpha1.TokenQuotaWindowWeekly, resetDay: 0,
			start: "2026-08-23T00:00:00Z", end: "2026-08-30T00:00:00Z",
		},
		{
			name: "monthly resets this month once the day has passed",
			now:  "2026-08-24T13:45:00Z", window: aiplatformv1alpha1.TokenQuotaWindowMonthly, resetDay: 15,
			start: "2026-08-15T00:00:00Z", end: "2026-09-15T00:00:00Z",
		},
		{
			name: "monthly falls back to last month before the day",
			now:  "2026-08-05T13:45:00Z", window: aiplatformv1alpha1.TokenQuotaWindowMonthly, resetDay: 15,
			start: "2026-07-15T00:00:00Z", end: "2026-08-15T00:00:00Z",
		},
		{
			// resetDay 0 passes CRD validation but is not a day of the month.
			name: "monthly treats day 0 as the first",
			now:  "2026-08-24T13:45:00Z", window: aiplatformv1alpha1.TokenQuotaWindowMonthly, resetDay: 0,
			start: "2026-08-01T00:00:00Z", end: "2026-09-01T00:00:00Z",
		},
		{
			// February is why the CRD caps resetDay at 28.
			name: "monthly day 28 survives February",
			now:  "2026-03-01T00:00:00Z", window: aiplatformv1alpha1.TokenQuotaWindowMonthly, resetDay: 28,
			start: "2026-02-28T00:00:00Z", end: "2026-03-28T00:00:00Z",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			start, end := windowBounds(mustParse(t, tc.now), aiplatformv1alpha1.TokenQuotaPolicySpec{
				Window: tc.window, ResetDay: tc.resetDay,
			})
			if !start.Equal(mustParse(t, tc.start)) {
				t.Errorf("start: got %s want %s", start.Format(time.RFC3339), tc.start)
			}
			if !end.Equal(mustParse(t, tc.end)) {
				t.Errorf("end: got %s want %s", end.Format(time.RFC3339), tc.end)
			}
		})
	}
}

// TestWindowBoundsIgnoresLocalTime: a quota window must not shift with the
// operator pod's timezone.
func TestWindowBoundsIgnoresLocalTime(t *testing.T) {
	spec := aiplatformv1alpha1.TokenQuotaPolicySpec{Window: aiplatformv1alpha1.TokenQuotaWindowMonthly, ResetDay: 15}
	utc := mustParse(t, "2026-08-24T13:45:00Z")
	elsewhere := utc.In(time.FixedZone("UTC-9", -9*3600))

	a, _ := windowBounds(utc, spec)
	b, _ := windowBounds(elsewhere, spec)
	if !a.Equal(b) {
		t.Errorf("window moved with the zone: %s vs %s", a, b)
	}
}

func TestPhaseForThresholds(t *testing.T) {
	cases := []struct {
		percent int32
		want    aiplatformv1alpha1.TokenQuotaPhase
	}{
		{0, aiplatformv1alpha1.TokenQuotaPhaseNormal},
		{94, aiplatformv1alpha1.TokenQuotaPhaseNormal},
		{95, aiplatformv1alpha1.TokenQuotaPhaseElevated},
		{97, aiplatformv1alpha1.TokenQuotaPhaseElevated},
		{98, aiplatformv1alpha1.TokenQuotaPhaseCritical},
		{99, aiplatformv1alpha1.TokenQuotaPhaseCritical},
		{100, aiplatformv1alpha1.TokenQuotaPhaseBlocked},
		{250, aiplatformv1alpha1.TokenQuotaPhaseBlocked},
	}
	for _, tc := range cases {
		if got := phaseFor(tc.percent); got != tc.want {
			t.Errorf("phaseFor(%d): got %q want %q", tc.percent, got, tc.want)
		}
	}
}

func TestUsagePercent(t *testing.T) {
	if got := usagePercent(999, 1000); got != 99 {
		t.Errorf("rounds down: got %d want 99", got)
	}
	if got := usagePercent(2000, 1000); got != 200 {
		t.Errorf("overrun is not capped: got %d want 200", got)
	}
	if got := usagePercent(5, 0); got != 0 {
		t.Errorf("zero limit: got %d want 0", got)
	}
}

// TestRequeueAfter: the cadence tightens with the phase, never overshoots the
// window reset, and never busy-loops.
func TestRequeueAfter(t *testing.T) {
	now := mustParse(t, "2026-08-24T00:00:00Z")
	far := now.Add(30 * 24 * time.Hour)

	cases := []struct {
		phase aiplatformv1alpha1.TokenQuotaPhase
		want  time.Duration
	}{
		{aiplatformv1alpha1.TokenQuotaPhaseNormal, normalInterval},
		{aiplatformv1alpha1.TokenQuotaPhaseElevated, elevatedInterval},
		{aiplatformv1alpha1.TokenQuotaPhaseCritical, criticalInterval},
		{aiplatformv1alpha1.TokenQuotaPhaseBlocked, blockedInterval},
	}
	for _, tc := range cases {
		if got := requeueAfter(tc.phase, now, far); got != tc.want {
			t.Errorf("%s: got %v want %v", tc.phase, got, tc.want)
		}
	}

	// A blocked group must be re-evaluated when its window rolls, not in 12h.
	soon := now.Add(20 * time.Minute)
	if got := requeueAfter(aiplatformv1alpha1.TokenQuotaPhaseBlocked, now, soon); got != 21*time.Minute {
		t.Errorf("near reset: got %v want 21m", got)
	}
	if got := requeueAfter(aiplatformv1alpha1.TokenQuotaPhaseCritical, now, now.Add(-time.Hour)); got != minInterval {
		t.Errorf("expired window: got %v want the floor %v", got, minInterval)
	}
}
