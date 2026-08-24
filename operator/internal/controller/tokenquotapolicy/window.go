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

package tokenquotapolicy

import (
	"time"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
)

// windowBounds is the quota window containing now: the most recent reset at or
// before it, and the next one. Everything is UTC — a tenant's usage must not
// shift by an hour twice a year.
func windowBounds(now time.Time, spec aiplatformv1alpha1.TokenQuotaPolicySpec) (start, end time.Time) {
	t := now.UTC()
	midnight := time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, time.UTC)

	if spec.Window == aiplatformv1alpha1.TokenQuotaWindowMonthly {
		// resetDay is capped at 28 by the CRD so every month has the day; 0 is
		// within the CRD's range but is not a day of the month.
		day := int(spec.ResetDay)
		if day < 1 {
			day = 1
		}
		start = time.Date(t.Year(), t.Month(), day, 0, 0, 0, 0, time.UTC)
		if start.After(t) {
			start = start.AddDate(0, -1, 0)
		}
		return start, start.AddDate(0, 1, 0)
	}

	// Weekly: resetDay is a day-of-week, 0=Sunday.
	back := (int(midnight.Weekday()) - int(spec.ResetDay)%7 + 7) % 7
	start = midnight.AddDate(0, 0, -back)
	return start, start.AddDate(0, 0, 7)
}

// phaseFor maps usage onto the escalating phases the CRD documents.
func phaseFor(percent int32) aiplatformv1alpha1.TokenQuotaPhase {
	switch {
	case percent >= 100:
		return aiplatformv1alpha1.TokenQuotaPhaseBlocked
	case percent >= 98:
		return aiplatformv1alpha1.TokenQuotaPhaseCritical
	case percent >= 95:
		return aiplatformv1alpha1.TokenQuotaPhaseElevated
	default:
		return aiplatformv1alpha1.TokenQuotaPhaseNormal
	}
}

// usagePercent is used/limit as a whole percent, rounded down and not capped:
// an overrun should be visible as such.
func usagePercent(used, limit int64) int32 {
	if limit <= 0 {
		return 0
	}
	return int32(used * 100 / limit)
}

// Evaluation cadence per phase, tightening as the limit approaches.
const (
	normalInterval   = 12 * time.Hour
	elevatedInterval = 10 * time.Minute
	criticalInterval = time.Minute
	// blockedInterval bounds how long a blocked group waits when the window
	// end is further out than this; usage cannot grow while it is blocked.
	blockedInterval = 12 * time.Hour
	// minInterval keeps a near-expired window from producing a hot loop.
	minInterval = 30 * time.Second
	// unavailableInterval is the retry when usage cannot be read at all.
	unavailableInterval = 5 * time.Minute
)

// requeueAfter is the phase's cadence, shortened so a window never rolls over
// unnoticed and floored so it never busy-loops.
func requeueAfter(phase aiplatformv1alpha1.TokenQuotaPhase, now, windowEnd time.Time) time.Duration {
	var d time.Duration
	switch phase {
	case aiplatformv1alpha1.TokenQuotaPhaseBlocked:
		d = blockedInterval
	case aiplatformv1alpha1.TokenQuotaPhaseCritical:
		d = criticalInterval
	case aiplatformv1alpha1.TokenQuotaPhaseElevated:
		d = elevatedInterval
	default:
		d = normalInterval
	}
	if untilReset := windowEnd.Sub(now) + time.Minute; untilReset < d {
		d = untilReset
	}
	if d < minInterval {
		d = minInterval
	}
	return d
}
