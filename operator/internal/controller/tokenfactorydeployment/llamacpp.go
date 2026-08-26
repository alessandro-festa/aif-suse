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
	"bytes"
	"fmt"
	"text/template"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
)

const (
	// llamaCppImageRepo is upstream's prebuilt OpenAI-compatible server image.
	// Its entrypoint is /app/llama-server, so all engine flags go in args.
	llamaCppImageRepo = "ghcr.io/ggml-org/llama.cpp"
	// llamaCppDefaultTag is the rolling server tag used when the deployment
	// pins no EngineVersion.
	llamaCppDefaultTag = "server"

	// llamaCppCPULimit is the container CPU limit, and the value passed to
	// --threads. llama.cpp sizes its thread pool from hardware_concurrency()
	// — the node's core count, not the cgroup quota — so without an explicit
	// --threads it oversubscribes its own limit and thrashes.
	llamaCppCPULimit = 4
)

// buildLlamaCppResources renders the multi-document YAML delivered to one
// target cluster for a CPU (llama.cpp) TokenFactoryDeployment: the shared
// Namespace and routing documents from manifests.go around a plain Deployment.
//
// There is no RayClusterFleet here — tensor parallelism across nodes is
// meaningless without GPUs — and no aibrix-runtime sidecar: that sidecar
// standardises vLLM metrics, while AIBrix's routing needs only the two
// model.aibrix.ai pod labels, which the Deployment sets itself.
func buildLlamaCppResources(td *aiplatformv1alpha1.TokenFactoryDeployment) (string, error) {
	if td.Spec.TargetNamespace == "" {
		return "", fmt.Errorf("spec.targetNamespace is required")
	}
	if td.Spec.GGUFRepo == "" {
		return "", fmt.Errorf("spec.ggufRepo is required when engine is %s", aiplatformv1alpha1.TokenFactoryEngineLlamaCPP)
	}

	replicas := int(td.Spec.NodesPerCluster)
	if replicas < 1 {
		replicas = 1
	}

	tag := td.Spec.EngineVersion
	if tag == "" {
		tag = llamaCppDefaultTag
	}

	data := llamaCppData{
		Name:        resourceName(td.Namespace, td.Name),
		Namespace:   td.Spec.TargetNamespace,
		Image:       fmt.Sprintf("%s:%s", llamaCppImageRepo, tag),
		Replicas:    replicas,
		GGUFRepo:    td.Spec.GGUFRepo,
		Threads:     llamaCppCPULimit,
		CPULimit:    llamaCppCPULimit,
		MaxModelLen: int(td.Spec.MaxModelLen),
	}

	var workload bytes.Buffer
	if err := llamaCppTemplate.Execute(&workload, data); err != nil {
		return "", fmt.Errorf("render llama.cpp resources: %w", err)
	}
	// llama.cpp serves its own /metrics on the engine port; there is no sidecar.
	return renderModelManifests(sharedManifestDataFor(td, 8000), workload.String())
}

type llamaCppData struct {
	Name        string
	Namespace   string
	Image       string
	Replicas    int
	GGUFRepo    string
	Threads     int
	CPULimit    int
	MaxModelLen int
}

// llamaCppTemplate is the workload document only — the surrounding Namespace,
// Service, ReferenceGrant and HTTPRoute are shared with the vLLM/Ray path and
// live in manifests.go.
//
// The engine's model alias (-a) is the shared resource name, because that is
// the model name the meta-gateway sends (router_config.go builds
// "openai/<resourceName>") and the name AIBrix's HTTPRoute matches on.
//
// model.aibrix.ai/engine is deliberately unset: "llamacpp" is not one of the
// values AIBrix knows, and omitting the label selects its random-routing
// fallback — correct for a one-or-two replica CPU deployment.
var llamaCppTemplate = template.Must(template.New("llamacpp").Parse(`apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ .Name }}
  namespace: {{ .Namespace }}
  labels:
    model.aibrix.ai/name: {{ .Name }}
spec:
  replicas: {{ .Replicas }}
  selector:
    matchLabels:
      model.aibrix.ai/name: {{ .Name }}
  template:
    metadata:
      labels:
        model.aibrix.ai/name: {{ .Name }}
        model.aibrix.ai/port: "8000"
      annotations:
        prometheus.io/scrape: "true"
        prometheus.io/port: "8000"
        prometheus.io/path: /metrics
    spec:
      containers:
        - name: llama-server
          image: {{ .Image }}
          args:
            - -hf
            - {{ .GGUFRepo }}
            - -a
            - {{ .Name }}
            - --host
            - 0.0.0.0
            - --port
            - "8000"
            - --metrics
            - --threads
            - "{{ .Threads }}"{{ if .MaxModelLen }}
            - -c
            - "{{ .MaxModelLen }}"{{ end }}
          env:
            - name: LLAMA_CACHE
              value: /models
          ports:
            - containerPort: 8000
              name: service
          volumeMounts:
            - name: model-cache
              mountPath: /models
          startupProbe:
            httpGet:
              path: /health
              port: 8000
            periodSeconds: 10
            failureThreshold: 120
          readinessProbe:
            httpGet:
              path: /health
              port: 8000
            periodSeconds: 10
          resources:
            limits:
              cpu: "{{ .CPULimit }}"
              memory: 8Gi
            requests:
              cpu: "2"
              memory: 4Gi
      volumes:
        - name: model-cache
          emptyDir: {}
`))
