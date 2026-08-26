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

// Every engine renders the same three routing documents around its workload:
// the target Namespace, a Service fronting the model pods, and the
// ReferenceGrant + HTTPRoute pair that registers the model with AIBrix's
// gateway. Only the workload document itself (RayClusterFleet for vLLM, a
// plain Deployment for llama.cpp) differs, so those documents live here and
// are shared rather than duplicated per engine.
//
// These are three separate templates glued by renderModelManifests rather than
// one template with {{define}}/{{template}} blocks: the YAML bodies could then
// be moved verbatim out of rayClusterFleetTemplate, making the split provably
// byte-neutral for the pre-existing vLLM path (see the golden test). With
// associated templates, output identity would instead hinge on getting {{- and
// -}} trimming exactly right at every block boundary.

// buildModelResources renders the manifests for one TokenFactoryDeployment,
// picking the renderer its engine implies: a GPU RayClusterFleet for the vLLM
// builds, a CPU Deployment for llama.cpp. An empty engine means upstream vLLM,
// matching the CRD default and tokenfactory.EngineOrDefault.
func buildModelResources(td *aiplatformv1alpha1.TokenFactoryDeployment) (string, error) {
	switch td.Spec.Engine {
	case aiplatformv1alpha1.TokenFactoryEngineLlamaCPP:
		return buildLlamaCppResources(td)
	case aiplatformv1alpha1.TokenFactoryEngineUpstreamVLLM, aiplatformv1alpha1.TokenFactoryEngineSUSEVLLM, "":
		return buildRayClusterFleetResources(td)
	default:
		return "", fmt.Errorf("unknown engine %q", td.Spec.Engine)
	}
}

// sharedManifestData is the subset of render inputs the routing documents need.
type sharedManifestData struct {
	// Name is resourceName(namespace, name) — the single object name shared by
	// the workload, Service, ReferenceGrant and HTTPRoute, and the model name
	// the engine must answer to (the LiteLLM router sends "openai/<Name>").
	Name string
	// Namespace is the target-cluster namespace the workload runs in.
	Namespace string
	// GatewayNS/GatewayName locate AIBrix's Gateway API Gateway, which the
	// HTTPRoute attaches to as a parentRef.
	GatewayNS   string
	GatewayName string
	// MetricsTargetPort is the pod port the Service's "http" (metrics) port
	// forwards to: 8080 on the vLLM path, where the aibrix-runtime sidecar
	// serves them, or 8000 on the llama.cpp path, where the engine serves its
	// own /metrics on the main port and there is no sidecar.
	MetricsTargetPort int
}

// sharedManifestDataFor derives the routing inputs from a deployment. Both
// engine renderers call it so the two paths cannot drift on naming or gateway
// placement.
func sharedManifestDataFor(td *aiplatformv1alpha1.TokenFactoryDeployment, metricsTargetPort int) sharedManifestData {
	return sharedManifestData{
		Name:              resourceName(td.Namespace, td.Name),
		Namespace:         td.Spec.TargetNamespace,
		GatewayNS:         aibrixGatewayNamespace,
		GatewayName:       aibrixGatewayName,
		MetricsTargetPort: metricsTargetPort,
	}
}

// renderModelManifests wraps an already-rendered workload document in the
// shared Namespace and routing documents, producing the multi-document YAML
// delivered to one target cluster. workload must be a single YAML document
// terminated by a newline and carrying no leading or trailing "---" separator.
func renderModelManifests(shared sharedManifestData, workload string) (string, error) {
	var buf bytes.Buffer
	if err := namespaceTemplate.Execute(&buf, shared); err != nil {
		return "", fmt.Errorf("render Namespace: %w", err)
	}
	buf.WriteString("---\n")
	buf.WriteString(workload)
	buf.WriteString("---\n")
	if err := routingTemplate.Execute(&buf, shared); err != nil {
		return "", fmt.Errorf("render routing resources: %w", err)
	}
	return buf.String(), nil
}

var namespaceTemplate = template.Must(template.New("namespace").Parse(`apiVersion: v1
kind: Namespace
metadata:
  name: {{ .Namespace }}
`))

// routingTemplate is the Service + ReferenceGrant + HTTPRoute tail. The
// ReferenceGrant is required because Gateway API refuses a cross-namespace
// backendRef without one, and AIBrix's convention puts the HTTPRoute in
// aibrix-system while the Service lives in the user's target namespace.
//
// The HTTPRoute matches on a "model" request header rather than the body:
// AIBrix's ext_proc gateway plugin parses the OpenAI request body and injects
// that header, so callers (including the LiteLLM router) only ever set
// {"model": "<Name>"} in the JSON payload.
var routingTemplate = template.Must(template.New("routing").Parse(`apiVersion: v1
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
      targetPort: {{ .MetricsTargetPort }}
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
