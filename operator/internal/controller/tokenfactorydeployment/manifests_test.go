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
	"strings"
	"testing"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
)

// TestBuildModelResources_DispatchesOnEngine: the engine alone decides the
// workload kind, and an engine the renderer does not know must fail loudly
// rather than silently render a GPU fleet.
func TestBuildModelResources_DispatchesOnEngine(t *testing.T) {
	cases := []struct {
		engine  aiplatformv1alpha1.TokenFactoryEngine
		want    string
		wantErr bool
	}{
		{aiplatformv1alpha1.TokenFactoryEngineUpstreamVLLM, "kind: RayClusterFleet", false},
		{aiplatformv1alpha1.TokenFactoryEngineSUSEVLLM, "kind: RayClusterFleet", false},
		{"", "kind: RayClusterFleet", false},
		{aiplatformv1alpha1.TokenFactoryEngineLlamaCPP, "kind: Deployment", false},
		{"nonesuch", "", true},
	}
	for _, tc := range cases {
		td := &aiplatformv1alpha1.TokenFactoryDeployment{
			ObjectMeta: metav1.ObjectMeta{Name: "m", Namespace: "default"},
			Spec: aiplatformv1alpha1.TokenFactoryDeploymentSpec{
				ModelId:         "Qwen/Qwen2.5-0.5B-Instruct",
				TargetNamespace: "models",
				Engine:          tc.engine,
				EngineVersion:   "0.7.1",
				GGUFRepo:        "Qwen/Qwen2.5-0.5B-Instruct-GGUF",
				TargetClusters:  []string{"local"},
			},
		}
		if tc.engine != aiplatformv1alpha1.TokenFactoryEngineLlamaCPP {
			// ggufRepo is rejected on the vLLM paths by ValidateTenant; the
			// renderer simply ignores it.
			td.Spec.GGUFRepo = ""
		}

		content, err := buildModelResources(td)
		if tc.wantErr {
			if err == nil {
				t.Errorf("engine %q: expected an error", tc.engine)
			}
			continue
		}
		if err != nil {
			t.Errorf("engine %q: %v", tc.engine, err)
			continue
		}
		if !strings.Contains(content, tc.want) {
			t.Errorf("engine %q: missing %q, got:\n%s", tc.engine, tc.want, content)
		}
	}
}

// TestRenderModelManifests_MetricsTargetPort: the two engines expose metrics
// from different ports (aibrix-runtime sidecar on 8080 vs llama.cpp's own
// /metrics on 8000), and the shared Service has to follow.
func TestRenderModelManifests_MetricsTargetPort(t *testing.T) {
	shared := sharedManifestData{
		Name:              "tfd-default-m",
		Namespace:         "models",
		GatewayNS:         aibrixGatewayNamespace,
		GatewayName:       aibrixGatewayName,
		MetricsTargetPort: 8000,
	}
	content, err := renderModelManifests(shared, "kind: Fake\n")
	if err != nil {
		t.Fatalf("renderModelManifests: %v", err)
	}
	if !strings.Contains(content, "- name: http\n      port: 8080\n      protocol: TCP\n      targetPort: 8000") {
		t.Errorf("metrics port not honoured, got:\n%s", content)
	}
	if !strings.Contains(content, "---\nkind: Fake\n---\n") {
		t.Errorf("workload not wrapped between the shared documents, got:\n%s", content)
	}
}
