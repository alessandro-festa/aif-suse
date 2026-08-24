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

package tokenfactory

import (
	"fmt"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
)

// ValidateTenant rejects the tenant specs the CRD schema cannot express: a
// duplicate that would make two children collide on one name, and a rule
// granting a model the tenant does not serve. It lives here because both the
// REST API (which refuses such a request) and the controller (which refuses to
// apply a fan-out for it) have to agree on what is well-formed.
func ValidateTenant(t *aiplatformv1alpha1.AITenant) error {
	served := make(map[string]bool, len(t.Spec.Models))
	for _, m := range t.Spec.Models {
		if served[m.ModelId] {
			return fmt.Errorf("model %q is listed twice", m.ModelId)
		}
		served[m.ModelId] = true
	}
	seenGroup := make(map[string]bool, len(t.Spec.Rules))
	for _, rule := range t.Spec.Rules {
		if seenGroup[rule.GroupRef] {
			return fmt.Errorf("group %q has more than one rule", rule.GroupRef)
		}
		seenGroup[rule.GroupRef] = true
		for _, id := range rule.ModelIds {
			if !served[id] {
				return fmt.Errorf("rule for group %q grants model %q, which this tenant does not serve", rule.GroupRef, id)
			}
		}
	}
	return nil
}
