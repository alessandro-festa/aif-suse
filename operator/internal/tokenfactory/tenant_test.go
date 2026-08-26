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
	"testing"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
)

func TestEngineOrDefault(t *testing.T) {
	if got := EngineOrDefault(""); got != aiplatformv1alpha1.TokenFactoryEngineUpstreamVLLM {
		t.Errorf("empty engine: got %q", got)
	}
	if got := EngineOrDefault(aiplatformv1alpha1.TokenFactoryEngineLlamaCPP); got != aiplatformv1alpha1.TokenFactoryEngineLlamaCPP {
		t.Errorf("explicit engine changed: got %q", got)
	}
}

func TestValidateTenant_EngineFields(t *testing.T) {
	cases := []struct {
		name    string
		model   aiplatformv1alpha1.AITenantModel
		wantErr bool
	}{
		{
			name:  "vLLM with a version",
			model: aiplatformv1alpha1.AITenantModel{ModelId: "Qwen/Qwen3-8B", Engine: aiplatformv1alpha1.TokenFactoryEngineUpstreamVLLM, EngineVersion: "0.7.1"},
		},
		{
			// The default engine is vLLM, so an unset engine has the same needs.
			name:    "unset engine without a version",
			model:   aiplatformv1alpha1.AITenantModel{ModelId: "Qwen/Qwen3-8B"},
			wantErr: true,
		},
		{
			name:    "vLLM without a version",
			model:   aiplatformv1alpha1.AITenantModel{ModelId: "Qwen/Qwen3-8B", Engine: aiplatformv1alpha1.TokenFactoryEngineSUSEVLLM},
			wantErr: true,
		},
		{
			name:    "vLLM with a GGUF repo",
			model:   aiplatformv1alpha1.AITenantModel{ModelId: "Qwen/Qwen3-8B", Engine: aiplatformv1alpha1.TokenFactoryEngineUpstreamVLLM, EngineVersion: "0.7.1", GGUFRepo: "Qwen/Qwen3-8B-GGUF"},
			wantErr: true,
		},
		{
			name:  "llama.cpp with a GGUF repo",
			model: aiplatformv1alpha1.AITenantModel{ModelId: "Qwen/Qwen3-8B", Engine: aiplatformv1alpha1.TokenFactoryEngineLlamaCPP, GGUFRepo: "Qwen/Qwen3-8B-GGUF:Q4_K_M"},
		},
		{
			name:    "llama.cpp without a GGUF repo",
			model:   aiplatformv1alpha1.AITenantModel{ModelId: "Qwen/Qwen3-8B", Engine: aiplatformv1alpha1.TokenFactoryEngineLlamaCPP},
			wantErr: true,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			tn := &aiplatformv1alpha1.AITenant{
				ObjectMeta: metav1.ObjectMeta{Name: "acme"},
				Spec: aiplatformv1alpha1.AITenantSpec{
					DisplayName: "Acme",
					Placement:   aiplatformv1alpha1.AITenantPlacement{TargetClusters: []string{"local"}},
					Models:      []aiplatformv1alpha1.AITenantModel{tc.model},
				},
			}
			err := ValidateTenant(tn)
			if (err != nil) != tc.wantErr {
				t.Errorf("got %v, wantErr=%v", err, tc.wantErr)
			}
		})
	}
}

// TestValidateTenant_PerModelClusters: a model may narrow the tenant's
// placement but never escape it — a cluster outside the placement is a typo,
// not a grant.
func TestValidateTenant_PerModelClusters(t *testing.T) {
	cases := []struct {
		name     string
		clusters []string
		wantErr  bool
	}{
		{name: "unset inherits the placement"},
		{name: "narrowing to one of the placement's clusters", clusters: []string{"c-eu-1"}},
		{name: "the whole placement", clusters: []string{"local", "c-eu-1"}},
		{name: "a cluster outside the placement", clusters: []string{"c-us-9"}, wantErr: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			tn := &aiplatformv1alpha1.AITenant{
				ObjectMeta: metav1.ObjectMeta{Name: "acme"},
				Spec: aiplatformv1alpha1.AITenantSpec{
					DisplayName: "Acme",
					Placement:   aiplatformv1alpha1.AITenantPlacement{TargetClusters: []string{"local", "c-eu-1"}},
					Models: []aiplatformv1alpha1.AITenantModel{{
						ModelId:        "Qwen/Qwen3-8B",
						EngineVersion:  "0.7.1",
						TargetClusters: tc.clusters,
					}},
				},
			}
			if err := ValidateTenant(tn); (err != nil) != tc.wantErr {
				t.Errorf("got %v, wantErr=%v", err, tc.wantErr)
			}
		})
	}
}
