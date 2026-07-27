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
	"hash/fnv"
	"strconv"
	"strings"
	"text/template"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
)

// aibrixGatewayNamespace/Name are where the AIBrix bootstrap (Phase 1) installs
// its Gateway API Gateway object — HTTPRoutes must live here (or be granted
// cross-namespace access) to attach to it as a parentRef.
const (
	aibrixGatewayNamespace = "aibrix-system"
	aibrixGatewayName      = "aibrix-eg"

	// aibrixRuntimeImage is the AIBrix sidecar every model pod runs alongside
	// vLLM (metric standardization, health endpoints for the gateway). Pinned
	// from the AIBrix multi-node-inference doc example; revisit alongside the
	// AIBrix core version pinned in aibrix_bootstrap.go if they drift apart.
	aibrixRuntimeImage = "aibrix/runtime:v0.3.0"

	// upstreamVLLMImageRepo is the public vLLM project image used for the
	// "upstream vLLM" engine choice (distinct from the AppCo image the
	// existing single-node Models deploy path uses).
	upstreamVLLMImageRepo = "vllm/vllm-openai"

	rayVersion = "2.10.0"
)

// resourceName derives the k8s object name shared by the RayClusterFleet,
// Service, ReferenceGrant, and HTTPRoute for one TokenFactoryDeployment on
// one cluster. Scoped by (namespace, name) — not name alone — because two
// TokenFactoryDeployments in different mgmt-cluster namespaces could share a
// display name and both target the same downstream cluster; an unscoped name
// would collide there. Capped to 63 chars (the tightest limit among Service
// names, label values, and DNS-1123 labels this name is used as).
func resourceName(namespace, name string) string {
	base := fmt.Sprintf("tfd-%s-%s", namespace, name)
	const max = 63
	if len(base) <= max {
		return base
	}
	h := fnv.New32a()
	_, _ = h.Write([]byte(base))
	suffix := strconv.FormatUint(uint64(h.Sum32()), 36)
	const hashLen = 6
	if len(suffix) > hashLen {
		suffix = suffix[:hashLen]
	}
	head := strings.TrimRight(base[:max-len(suffix)-1], "-")
	if head == "" {
		return suffix
	}
	return head + "-" + suffix
}

// normalizeVLLMTag ensures the user-supplied engine version has vLLM's
// conventional "v" tag prefix (e.g. "0.7.1" -> "v0.7.1"; "v0.7.1" unchanged).
func normalizeVLLMTag(version string) string {
	if strings.HasPrefix(version, "v") {
		return version
	}
	return "v" + version
}

// buildRayClusterFleetResources renders the multi-document YAML delivered to
// one target cluster for one TokenFactoryDeployment: Namespace, RayClusterFleet
// (AIBrix's multi-node vLLM-on-Ray CRD), Service, a ReferenceGrant (Gateway
// API requires this for the aibrix-system HTTPRoute below to reference a
// Service in a different namespace), and the HTTPRoute itself.
//
// Unlike AIBrix's own CRDs/controllers (see aibrix_bootstrap.go), this
// content is small (a handful of resources, no OpenAPI schemas) and fits
// comfortably within a Fleet Bundle's embedded-content model.
func buildRayClusterFleetResources(td *aiplatformv1alpha1.TokenFactoryDeployment) (string, error) {
	if td.Spec.TargetNamespace == "" {
		return "", fmt.Errorf("spec.targetNamespace is required")
	}
	name := resourceName(td.Namespace, td.Name)

	totalGPUs := int(td.Spec.NodesPerCluster) * int(td.Spec.GPUPerNode)
	if totalGPUs < 1 {
		totalGPUs = 1
	}
	workerReplicas := int(td.Spec.NodesPerCluster) - 1
	if workerReplicas < 0 {
		workerReplicas = 0
	}

	extraArgs := ""
	if td.Spec.Precision != "" {
		extraArgs += fmt.Sprintf(" --dtype %s", precisionToDtype(td.Spec.Precision))
	}
	if td.Spec.MaxModelLen > 0 {
		extraArgs += fmt.Sprintf(" --max-model-len %d", td.Spec.MaxModelLen)
	}
	if td.Spec.GPUMemoryUtilization != "" {
		extraArgs += fmt.Sprintf(" --gpu-memory-utilization %s", td.Spec.GPUMemoryUtilization)
	}

	data := rayClusterFleetData{
		Name:           name,
		Namespace:      td.Spec.TargetNamespace,
		ModelId:        td.Spec.ModelId,
		Image:          fmt.Sprintf("%s:%s", upstreamVLLMImageRepo, normalizeVLLMTag(td.Spec.EngineVersion)),
		RuntimeImage:   aibrixRuntimeImage,
		RayVersion:     rayVersion,
		GPUPerNode:     int(td.Spec.GPUPerNode),
		TensorParallel: totalGPUs,
		WorkerReplicas: workerReplicas,
		ExtraArgs:      extraArgs,
		GatewayNS:      aibrixGatewayNamespace,
		GatewayName:    aibrixGatewayName,
	}

	var buf bytes.Buffer
	if err := rayClusterFleetTemplate.Execute(&buf, data); err != nil {
		return "", fmt.Errorf("render RayClusterFleet resources: %w", err)
	}
	return buf.String(), nil
}

// precisionToDtype mirrors services/recipe-to-vllm.ts's precisionToDtype so
// the two engines describe precision consistently to the caller, even though
// they render it into different chart/CLI shapes.
func precisionToDtype(precision string) string {
	switch strings.ToLower(precision) {
	case "bf16":
		return "bfloat16"
	case "fp16":
		return "float16"
	default:
		return "auto"
	}
}

type rayClusterFleetData struct {
	Name           string
	Namespace      string
	ModelId        string
	Image          string
	RuntimeImage   string
	RayVersion     string
	GPUPerNode     int
	TensorParallel int
	WorkerReplicas int
	ExtraArgs      string
	GatewayNS      string
	GatewayName    string
}

// rayClusterFleetTemplate follows the shape AIBrix documents for multi-node
// vLLM-on-Ray serving (see token-factory-masterplan §3 for the source doc):
// a RayClusterFleet (head + worker group, each pod pairing a vLLM/Ray
// container with the aibrix-runtime sidecar), a Service exposing the vLLM
// port, and a ReferenceGrant + HTTPRoute registering the model with AIBrix's
// gateway. The two mandatory AIBrix routing labels
// (model.aibrix.ai/name, model.aibrix.ai/port) are set on every pod template
// per the AIBrix production-deployment guidance.
var rayClusterFleetTemplate = template.Must(template.New("rayclusterfleet").Parse(`apiVersion: v1
kind: Namespace
metadata:
  name: {{ .Namespace }}
---
apiVersion: orchestration.aibrix.ai/v1alpha1
kind: RayClusterFleet
metadata:
  name: {{ .Name }}
  namespace: {{ .Namespace }}
  labels:
    model.aibrix.ai/name: {{ .Name }}
spec:
  replicas: 1
  selector:
    matchLabels:
      model.aibrix.ai/name: {{ .Name }}
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 25%
      maxUnavailable: 25%
  template:
    metadata:
      labels:
        model.aibrix.ai/name: {{ .Name }}
      annotations:
        ray.io/overwrite-container-cmd: "true"
    spec:
      rayVersion: "{{ .RayVersion }}"
      headGroupSpec:
        rayStartParams:
          dashboard-host: "0.0.0.0"
        template:
          metadata:
            labels:
              model.aibrix.ai/name: {{ .Name }}
              model.aibrix.ai/port: "8000"
          spec:
            containers:
              - name: ray-head
                image: {{ .Image }}
                command: ["/bin/bash", "-c"]
                args:
                  - >
                    ulimit -n 65536 &&
                    eval "$KUBERAY_GEN_RAY_START_CMD" &
                    until curl --max-time 5 --fail http://127.0.0.1:8265 > /dev/null 2>&1; do sleep 2; done &&
                    vllm serve {{ .ModelId }}
                    --served-model-name {{ .Name }}
                    --tensor-parallel-size {{ .TensorParallel }}
                    --distributed-executor-backend ray
                    --host 0.0.0.0
                    --port 8000{{ .ExtraArgs }}
                ports:
                  - containerPort: 6379
                    name: gcs-server
                  - containerPort: 8265
                    name: dashboard
                  - containerPort: 10001
                    name: client
                  - containerPort: 8000
                    name: service
                resources:
                  limits:
                    cpu: "4"
                    nvidia.com/gpu: {{ .GPUPerNode }}
                  requests:
                    cpu: "4"
                    nvidia.com/gpu: {{ .GPUPerNode }}
              - name: aibrix-runtime
                image: {{ .RuntimeImage }}
                command: ["aibrix_runtime", "--port", "8080"]
                env:
                  - name: INFERENCE_ENGINE
                    value: vllm
                  - name: INFERENCE_ENGINE_ENDPOINT
                    value: http://localhost:8000
                ports:
                  - containerPort: 8080
                    protocol: TCP
                readinessProbe:
                  httpGet:
                    path: /ready
                    port: 8080
                  initialDelaySeconds: 5
                  periodSeconds: 10
                resources:
                  limits:
                    cpu: "1"
                  requests:
                    cpu: "1"
      workerGroupSpecs:
        - groupName: worker
          replicas: {{ .WorkerReplicas }}
          minReplicas: {{ .WorkerReplicas }}
          maxReplicas: {{ .WorkerReplicas }}
          rayStartParams: {}
          template:
            metadata:
              labels:
                model.aibrix.ai/name: {{ .Name }}
            spec:
              containers:
                - name: ray-worker
                  image: {{ .Image }}
                  env:
                    - name: MY_POD_IP
                      valueFrom:
                        fieldRef:
                          fieldPath: status.podIP
                  command: ["/bin/bash", "-c"]
                  args:
                    - >
                      ulimit -n 65536 &&
                      eval "$KUBERAY_GEN_RAY_START_CMD --node-ip-address=$MY_POD_IP" &&
                      tail -f /dev/null
                  lifecycle:
                    preStop:
                      exec:
                        command: ["/bin/sh", "-c", "ray stop"]
                  resources:
                    limits:
                      cpu: "4"
                      nvidia.com/gpu: {{ .GPUPerNode }}
                    requests:
                      cpu: "4"
                      nvidia.com/gpu: {{ .GPUPerNode }}
---
apiVersion: v1
kind: Service
metadata:
  name: {{ .Name }}
  namespace: {{ .Namespace }}
  labels:
    model.aibrix.ai/name: {{ .Name }}
    prometheus-discovery: "true"
  annotations:
    prometheus.io/scrape: "true"
    prometheus.io/port: "8080"
spec:
  selector:
    model.aibrix.ai/name: {{ .Name }}
  ports:
    - name: serve
      port: 8000
      protocol: TCP
      targetPort: 8000
    - name: http
      port: 8080
      protocol: TCP
      targetPort: 8080
---
apiVersion: gateway.networking.k8s.io/v1beta1
kind: ReferenceGrant
metadata:
  name: {{ .Name }}-aibrix-gateway
  namespace: {{ .Namespace }}
spec:
  from:
    - group: gateway.networking.k8s.io
      kind: HTTPRoute
      namespace: {{ .GatewayNS }}
  to:
    - group: ""
      kind: Service
      name: {{ .Name }}
---
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: {{ .Name }}
  namespace: {{ .GatewayNS }}
spec:
  parentRefs:
    - group: gateway.networking.k8s.io
      kind: Gateway
      name: {{ .GatewayName }}
      namespace: {{ .GatewayNS }}
  rules:
    - backendRefs:
        - group: ""
          kind: Service
          name: {{ .Name }}
          namespace: {{ .Namespace }}
          port: 8000
      matches:
        - headers:
            - name: model
              type: Exact
              value: {{ .Name }}
          path:
            type: PathPrefix
            value: /v1/completions
        - headers:
            - name: model
              type: Exact
              value: {{ .Name }}
          path:
            type: PathPrefix
            value: /v1/chat/completions
      timeouts:
        request: 120s
`))
