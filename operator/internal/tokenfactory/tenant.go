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

// EngineOrDefault resolves an unset engine to the CRD's default, so callers
// validate and render the engine the controller will actually use.
func EngineOrDefault(e aiplatformv1alpha1.TokenFactoryEngine) aiplatformv1alpha1.TokenFactoryEngine {
	if e == "" {
		return aiplatformv1alpha1.TokenFactoryEngineUpstreamVLLM
	}
	return e
}

// ValidateTenant rejects the tenant specs the CRD schema cannot express: a
// duplicate that would make two children collide on one name, a rule granting
// a model the tenant does not serve, and the engine-specific fields the schema
// can only mark optional (a vLLM model needs an engineVersion, a llama.cpp one
// needs a ggufRepo). It lives here because both the REST API (which refuses
// such a request) and the controller (which refuses to apply a fan-out for it)
// have to agree on what is well-formed.
func ValidateTenant(t *aiplatformv1alpha1.AITenant) error {
	placed := make(map[string]bool, len(t.Spec.Placement.TargetClusters))
	for _, id := range t.Spec.Placement.TargetClusters {
		placed[id] = true
	}
	served := make(map[string]bool, len(t.Spec.Models))
	for _, m := range t.Spec.Models {
		if served[m.ModelId] {
			return fmt.Errorf("model %q is listed twice", m.ModelId)
		}
		served[m.ModelId] = true
		if err := validateModelEngine(m); err != nil {
			return err
		}
		// A per-model narrowing that escapes the placement would deploy to a
		// cluster the tenant was never granted, so treat it as a typo.
		for _, id := range m.TargetClusters {
			if !placed[id] {
				return fmt.Errorf("model %q targets cluster %q, which is not in the tenant's placement", m.ModelId, id)
			}
		}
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

// validateModelEngine enforces the per-engine field requirements. Without the
// engineVersion check an empty version renders the image tag
// "vllm/vllm-openai:v"; without the ggufRepo check llama.cpp has nothing to
// serve.
func validateModelEngine(m aiplatformv1alpha1.AITenantModel) error {
	switch EngineOrDefault(m.Engine) {
	case aiplatformv1alpha1.TokenFactoryEngineLlamaCPP:
		if m.GGUFRepo == "" {
			return fmt.Errorf("model %q: ggufRepo is required for engine %s", m.ModelId, aiplatformv1alpha1.TokenFactoryEngineLlamaCPP)
		}
	default:
		if m.EngineVersion == "" {
			return fmt.Errorf("model %q: engineVersion is required for engine %s", m.ModelId, EngineOrDefault(m.Engine))
		}
		if m.GGUFRepo != "" {
			return fmt.Errorf("model %q: ggufRepo is only valid for engine %s", m.ModelId, aiplatformv1alpha1.TokenFactoryEngineLlamaCPP)
		}
	}
	return nil
}
