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

func TestNormalizeVLLMTag(t *testing.T) {
	cases := map[string]string{
		"0.7.1":  "v0.7.1",
		"v0.7.1": "v0.7.1",
		"v1.0.0": "v1.0.0",
	}
	for in, want := range cases {
		if got := normalizeVLLMTag(in); got != want {
			t.Errorf("normalizeVLLMTag(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestResourceName(t *testing.T) {
	short := resourceName("default", "qwen-coder")
	if short != "tfd-default-qwen-coder" {
		t.Errorf("short name: got %q", short)
	}
	if len(short) > 63 {
		t.Errorf("short name exceeds 63 chars: %q", short)
	}

	long := resourceName(strings.Repeat("a", 40), strings.Repeat("b", 40))
	if len(long) > 63 {
		t.Errorf("long name not capped: got %d chars: %q", len(long), long)
	}

	// Two different (namespace, name) pairs must not collide even when both
	// are long enough to require truncation — the whole point of hashing.
	longA := resourceName(strings.Repeat("a", 40), "x")
	longB := resourceName(strings.Repeat("a", 40), "y")
	if longA == longB {
		t.Errorf("distinct long names collided at %q", longA)
	}
}

func TestBuildRayClusterFleetResources(t *testing.T) {
	td := &aiplatformv1alpha1.TokenFactoryDeployment{
		ObjectMeta: metav1.ObjectMeta{Name: "qwen-coder", Namespace: "default"},
		Spec: aiplatformv1alpha1.TokenFactoryDeploymentSpec{
			ModelId:         "Qwen/Qwen2.5-Coder-7B-Instruct",
			TargetNamespace: "models",
			Engine:          aiplatformv1alpha1.TokenFactoryEngineUpstreamVLLM,
			EngineVersion:   "0.7.1",
			TargetClusters:  []string{"local"},
			NodesPerCluster: 2,
			GPUPerNode:      1,
		},
	}

	content, err := buildRayClusterFleetResources(td)
	if err != nil {
		t.Fatalf("buildRayClusterFleetResources: %v", err)
	}

	name := resourceName("default", "qwen-coder")
	for _, needle := range []string{
		"kind: Namespace",
		"name: models",
		"kind: RayClusterFleet",
		"name: " + name,
		"vllm serve Qwen/Qwen2.5-Coder-7B-Instruct",
		"--served-model-name " + name,
		"--tensor-parallel-size 2", // NodesPerCluster(2) * GPUPerNode(1)
		"--distributed-executor-backend ray",
		"image: vllm/vllm-openai:v0.7.1",
		"replicas: 1", // worker replicas = NodesPerCluster(2) - 1
		"model.aibrix.ai/name: " + name,
		`model.aibrix.ai/port: "8000"`,
		"kind: Service",
		"kind: ReferenceGrant",
		"kind: HTTPRoute",
		"namespace: aibrix-system",
		"name: aibrix-eg",
	} {
		if !strings.Contains(content, needle) {
			t.Errorf("rendered manifest missing %q, got:\n%s", needle, content)
		}
	}

	// Whole-document YAML sanity: every document must parse.
	for i, doc := range strings.Split(content, "\n---\n") {
		var out map[string]any
		if err := yaml.Unmarshal([]byte(doc), &out); err != nil {
			t.Errorf("document %d failed to parse: %v\n--- doc ---\n%s", i, err, doc)
		}
	}
}

func TestBuildRayClusterFleetResources_SingleNode(t *testing.T) {
	td := &aiplatformv1alpha1.TokenFactoryDeployment{
		ObjectMeta: metav1.ObjectMeta{Name: "solo", Namespace: "default"},
		Spec: aiplatformv1alpha1.TokenFactoryDeploymentSpec{
			ModelId:         "Qwen/Qwen3-4B",
			TargetNamespace: "models",
			Engine:          aiplatformv1alpha1.TokenFactoryEngineUpstreamVLLM,
			EngineVersion:   "v0.7.1",
			TargetClusters:  []string{"local"},
			NodesPerCluster: 1,
			GPUPerNode:      1,
		},
	}
	content, err := buildRayClusterFleetResources(td)
	if err != nil {
		t.Fatalf("buildRayClusterFleetResources: %v", err)
	}
	// A single-node deployment must not request negative worker replicas.
	if strings.Contains(content, "replicas: -1") {
		t.Errorf("negative worker replicas rendered:\n%s", content)
	}
	if !strings.Contains(content, "--tensor-parallel-size 1") {
		t.Errorf("expected tensor-parallel-size 1 for single node/GPU, got:\n%s", content)
	}
}

func TestBuildRayClusterFleetResources_RequiresTargetNamespace(t *testing.T) {
	td := &aiplatformv1alpha1.TokenFactoryDeployment{
		ObjectMeta: metav1.ObjectMeta{Name: "x", Namespace: "default"},
		Spec:       aiplatformv1alpha1.TokenFactoryDeploymentSpec{ModelId: "org/model"},
	}
	if _, err := buildRayClusterFleetResources(td); err == nil {
		t.Fatal("expected error for missing TargetNamespace")
	}
}
