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
	"sigs.k8s.io/yaml"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
)

func llamaCppDeployment() *aiplatformv1alpha1.TokenFactoryDeployment {
	return &aiplatformv1alpha1.TokenFactoryDeployment{
		ObjectMeta: metav1.ObjectMeta{Name: "tiny", Namespace: "default"},
		Spec: aiplatformv1alpha1.TokenFactoryDeploymentSpec{
			ModelId:         "Qwen/Qwen2.5-0.5B-Instruct",
			TargetNamespace: "models",
			Engine:          aiplatformv1alpha1.TokenFactoryEngineLlamaCPP,
			GGUFRepo:        "Qwen/Qwen2.5-0.5B-Instruct-GGUF:Q4_K_M",
			TargetClusters:  []string{"c-9npgm"},
			NodesPerCluster: 2,
			// Set to prove the GPU path's fields are ignored, not rendered.
			GPUPerNode:           4,
			Precision:            "bf16",
			GPUMemoryUtilization: "0.9",
			MaxModelLen:          4096,
		},
	}
}

func TestBuildLlamaCppResources(t *testing.T) {
	td := llamaCppDeployment()
	content, err := buildLlamaCppResources(td)
	if err != nil {
		t.Fatalf("buildLlamaCppResources: %v", err)
	}

	name := resourceName("default", "tiny")
	for _, needle := range []string{
		"kind: Namespace",
		"kind: Deployment",
		"image: ghcr.io/ggml-org/llama.cpp:server",
		"replicas: 2", // NodesPerCluster
		"- -hf\n            - Qwen/Qwen2.5-0.5B-Instruct-GGUF:Q4_K_M",
		"- -a\n            - " + name,
		"- -c\n            - \"4096\"",
		"--metrics",
		"--threads",
		"name: LLAMA_CACHE",
		"value: /models",
		"emptyDir: {}",
		"model.aibrix.ai/name: " + name,
		`model.aibrix.ai/port: "8000"`,
		"kind: Service",
		"kind: ReferenceGrant",
		"kind: HTTPRoute",
	} {
		if !strings.Contains(content, needle) {
			t.Errorf("rendered manifest missing %q, got:\n%s", needle, content)
		}
	}

	// The whole point of this path: no GPU is requested, and no Ray CRD is
	// emitted, even though the deployment carries GPU-shaped fields.
	for _, forbidden := range []string{"nvidia.com/gpu", "RayClusterFleet", "aibrix-runtime", "model.aibrix.ai/engine"} {
		if strings.Contains(content, forbidden) {
			t.Errorf("rendered manifest must not contain %q, got:\n%s", forbidden, content)
		}
	}

	for i, doc := range strings.Split(content, "\n---\n") {
		var out map[string]any
		if err := yaml.Unmarshal([]byte(doc), &out); err != nil {
			t.Errorf("document %d failed to parse: %v\n--- doc ---\n%s", i, err, doc)
		}
	}
}

func TestBuildLlamaCppResources_Defaults(t *testing.T) {
	td := llamaCppDeployment()
	td.Spec.NodesPerCluster = 0
	td.Spec.MaxModelLen = 0
	content, err := buildLlamaCppResources(td)
	if err != nil {
		t.Fatalf("buildLlamaCppResources: %v", err)
	}
	if !strings.Contains(content, "replicas: 1") {
		t.Errorf("unset NodesPerCluster must render one replica, got:\n%s", content)
	}
	// -c 0 would tell llama.cpp to take the context from the model; better to
	// omit the flag entirely than to render an argument the user never set.
	if strings.Contains(content, "- -c") {
		t.Errorf("unset MaxModelLen must not render -c, got:\n%s", content)
	}
}

// TestBuildLlamaCppResources_EngineVersionIsVerbatim: llama.cpp tags look like
// "server-b1234", so the vLLM "v" prefixing must not leak onto this path.
func TestBuildLlamaCppResources_EngineVersionIsVerbatim(t *testing.T) {
	td := llamaCppDeployment()
	td.Spec.EngineVersion = "server-b4567"
	content, err := buildLlamaCppResources(td)
	if err != nil {
		t.Fatalf("buildLlamaCppResources: %v", err)
	}
	if !strings.Contains(content, "image: ghcr.io/ggml-org/llama.cpp:server-b4567") {
		t.Errorf("engine version not used verbatim, got:\n%s", content)
	}
}

func TestBuildLlamaCppResources_Rejects(t *testing.T) {
	noNamespace := llamaCppDeployment()
	noNamespace.Spec.TargetNamespace = ""
	if _, err := buildLlamaCppResources(noNamespace); err == nil {
		t.Error("expected error for missing TargetNamespace")
	}

	noRepo := llamaCppDeployment()
	noRepo.Spec.GGUFRepo = ""
	if _, err := buildLlamaCppResources(noRepo); err == nil {
		t.Error("expected error for missing GGUFRepo")
	}
}
