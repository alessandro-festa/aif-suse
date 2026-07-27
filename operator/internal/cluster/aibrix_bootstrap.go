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

package cluster

import (
	"bytes"
	"context"
	"crypto/sha1" //nolint:gosec // content-addressed Job naming only, not security-sensitive.
	"encoding/hex"
	"fmt"
	"text/template"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"sigs.k8s.io/controller-runtime/pkg/client"
)

// AIBrixBundleOptions configures ApplyAIBrixBundle.
type AIBrixBundleOptions struct {
	// ClusterID is the Rancher management cluster ID to install AIBrix onto
	// (or "local" for the operator's own cluster). See BundleClientOptions
	// for why targeting uses this value, not Fleet's own generated cluster name.
	ClusterID string
	// FleetWorkspace is the Fleet workspace namespace the Bundle lives in
	// ("fleet-default" for downstream clusters, "fleet-local" for "local").
	FleetWorkspace string
	// Image is the helm+kubectl image the bootstrap Job runs. Defaults to
	// dtzar/helm-kubectl when empty; override for an air-gapped/mirrored
	// equivalent (see BundleClientOptions.SAMergeImage for the same idea).
	Image string
}

// aibrixBootstrapDefaultImage bundles both `helm` and `kubectl` on PATH,
// runs as non-root, and works with a read-only root filesystem (verified
// manually — see token-factory-masterplan Phase 1 notes) — the two binaries
// the bootstrap script needs.
const aibrixBootstrapDefaultImage = "dtzar/helm-kubectl:3.16.4"

// ApplyAIBrixBundle writes a single Fleet Bundle to the target cluster
// carrying the AIBrix bootstrap Job (see buildAIBrixBootstrapResources).
// One Bundle per cluster — not per owning TokenFactoryDeployment — because
// AIBrix is shared cluster infrastructure: multiple TokenFactoryDeployments
// targeting the same cluster must converge on the same install, not race
// separate ones. Idempotent: re-applying updates the Bundle in place, and
// the Job itself only changes name (forcing a fresh run) when its inputs
// change (see buildAIBrixBootstrapResources).
func ApplyAIBrixBundle(ctx context.Context, c client.Client, opts AIBrixBundleOptions) error {
	if opts.ClusterID == "" {
		return fmt.Errorf("ApplyAIBrixBundle: ClusterID required")
	}
	if opts.FleetWorkspace == "" {
		return fmt.Errorf("ApplyAIBrixBundle: FleetWorkspace required")
	}
	image := opts.Image
	if image == "" {
		image = aibrixBootstrapDefaultImage
	}

	content, err := buildAIBrixBootstrapResources(image)
	if err != nil {
		return fmt.Errorf("build AIBrix bootstrap resources: %w", err)
	}

	bundleName := aibrixBundleName(opts.ClusterID)
	bundle := &unstructured.Unstructured{}
	bundle.SetGroupVersionKind(bundleGVK)
	bundle.SetName(bundleName)
	bundle.SetNamespace(opts.FleetWorkspace)
	bundle.SetLabels(map[string]string{
		"ai-factory.suse.com/role": "aibrix-bootstrap",
	})

	spec := map[string]any{
		"resources": []any{
			map[string]any{
				"name":    "aibrix-bootstrap.yaml",
				"content": content,
			},
		},
		// Same targeting mechanism as ApplyPullSecretBundle: the Rancher
		// cluster ID lives on the Fleet Cluster's
		// management.cattle.io/cluster-name label, not its own generated
		// metadata.name (Fleet's clusterName).
		"targets": []any{
			map[string]any{
				"clusterSelector": map[string]any{
					"matchLabels": map[string]any{
						"management.cattle.io/cluster-name": opts.ClusterID,
					},
				},
			},
		},
		"helm": map[string]any{
			"releaseName":   bundleName,
			"takeOwnership": true,
		},
	}
	if err := unstructured.SetNestedField(bundle.Object, spec, "spec"); err != nil {
		return fmt.Errorf("set bundle spec: %w", err)
	}

	if err := c.Patch(ctx, bundle, client.Apply, client.ForceOwnership, client.FieldOwner("suse-ai-operator")); err != nil {
		return fmt.Errorf("apply bundle %s/%s: %w", bundle.GetNamespace(), bundle.GetName(), err)
	}
	return nil
}

// aibrixBundleName is short enough (well under the 63-char DNS-label limit
// even for real Rancher cluster IDs) that it needs no truncation/hashing
// scheme like pullSecretBundleName's.
func aibrixBundleName(clusterID string) string {
	return fmt.Sprintf("aibrix-bootstrap-%s", clusterID)
}

// buildAIBrixBootstrapResources returns a multi-document YAML installing
// AIBrix (Token Factory's multi-node serving substrate, see
// token-factory-masterplan) onto a downstream cluster via a one-shot Job,
// rather than embedding AIBrix's manifests as Bundle content directly.
//
// Why a Job and not raw Bundle resources (the pull-secret/sa-merge pattern in
// bundle_client.go / sa_merge.go): AIBrix's own release manifests are huge —
// the v0.7.0 "dependency" manifest (Gateway API + Envoy Gateway + KubeRay
// CRDs) is ~5.4MB and "core-crds" (AIBrix's own 8 CRDs) is ~2.5MB, both far
// past etcd's ~1.5MB single-object limit. A Fleet Bundle embeds its resources
// verbatim in the Bundle CR's spec, so those manifests cannot be shipped that
// way at all. Instead this ships a small Job (a few KB) that fetches the
// pinned release manifests itself, on the downstream cluster, at apply time
// — mirroring the CronJob-in-a-Bundle technique in sa_merge.go, but doing the
// heavy lifting via `helm`/`kubectl` against the canonical upstream URLs
// instead of embedding content.
//
// Trade-off (deliberate, flagged for air-gap follow-up): the downstream
// cluster needs egress to github.com and docker.io at apply time. There is
// no bundled/offline fallback yet (see token-factory-masterplan backlog).
//
// One-shot only (no CronJob): unlike the pull-secret SA merge, there is no
// "created after the fact" convergence gap to close here — installing AIBrix
// is a point-in-time bootstrap, not an ongoing reconciliation. Re-running
// with the same inputs is a no-op (helm upgrade --install / kubectl apply are
// both idempotent), so the Job can simply be re-applied by hash like the
// pull-secret merge Job.
func buildAIBrixBootstrapResources(image string) (string, error) {
	if image == "" {
		return "", fmt.Errorf("image required")
	}

	var scriptBuf bytes.Buffer
	if err := aibrixBootstrapScriptTemplate.Execute(&scriptBuf, struct {
		EnvoyGatewayChart   string
		EnvoyGatewayVersion string
		EnvoyGatewayNS      string
		AIBrixNS            string
		DependencyURL       string
		CoreCRDsURL         string
		CoreURL             string
	}{
		EnvoyGatewayChart:   envoyGatewayChart,
		EnvoyGatewayVersion: envoyGatewayVersion,
		EnvoyGatewayNS:      envoyGatewayNamespace,
		AIBrixNS:            aibrixNamespace,
		DependencyURL:       aibrixReleaseURL("aibrix-dependency"),
		CoreCRDsURL:         aibrixReleaseURL("aibrix-core-crds"),
		CoreURL:             aibrixReleaseURL("aibrix-core"),
	}); err != nil {
		return "", fmt.Errorf("render AIBrix bootstrap script: %w", err)
	}
	script := scriptBuf.String()

	// Job name carries a hash of (image, script) so an operator upgrade that
	// changes the pinned AIBrix/Envoy Gateway versions or the script produces
	// a new Job (Job.spec is immutable after create) instead of failing with
	// "field is immutable"; unchanged inputs keep a stable name so steady-state
	// Fleet re-applies are no-ops and a completed Job stays completed.
	h := sha1.New() //nolint:gosec // see above
	h.Write([]byte(image))
	h.Write([]byte{0})
	h.Write([]byte(script))
	hashHex := hex.EncodeToString(h.Sum(nil))[:10]
	jobName := fmt.Sprintf("%s-%s", aibrixBootstrapJobNamePrefix, hashHex)

	data := struct {
		Namespace      string
		JobName        string
		ServiceAccount string
		Image          string
		Script         string
	}{
		Namespace:      aibrixBootstrapNamespace,
		JobName:        jobName,
		ServiceAccount: aibrixBootstrapServiceAccount,
		Image:          image,
		Script:         script,
	}

	var buf bytes.Buffer
	if err := aibrixBootstrapTemplate.Execute(&buf, data); err != nil {
		return "", fmt.Errorf("render AIBrix bootstrap template: %w", err)
	}
	return buf.String(), nil
}

const (
	// aibrixBootstrapNamespace hosts the installer Job's ServiceAccount. Kept
	// separate from envoy-gateway-system/aibrix-system (created by the
	// manifests the Job applies) so the bootstrap RBAC survives independently
	// of whatever the release manifests do to their own namespaces.
	aibrixBootstrapNamespace      = "aibrix-bootstrap"
	aibrixBootstrapServiceAccount = "aibrix-bootstrap"
	aibrixBootstrapJobNamePrefix  = "aibrix-bootstrap"

	envoyGatewayChart      = "oci://docker.io/envoyproxy/gateway-helm"
	envoyGatewayVersion    = "v1.2.8"
	envoyGatewayNamespace  = "envoy-gateway-system"
	aibrixNamespace        = "aibrix-system"
	aibrixReleaseVersion   = "v0.7.0"
	aibrixReleaseURLFormat = "https://github.com/vllm-project/aibrix/releases/download/%[2]s/%[1]s-%[2]s.yaml"
)

func aibrixReleaseURL(manifestBaseName string) string {
	return fmt.Sprintf(aibrixReleaseURLFormat, manifestBaseName, aibrixReleaseVersion)
}

// aibrixBootstrapScriptTemplate installs Envoy Gateway (via Helm, with the
// EnvoyPatchPolicy extension API enabled through chart values — the chart's
// config.envoyGateway values key covers the same config the AIBrix docs'
// manual walkthrough applies via a separate ConfigMap-patch-and-restart, so
// this does it atomically at install time) and then the three pinned AIBrix
// release manifests, in that order (AIBrix's core components rely on the
// Gateway API CRDs the dependency manifest — and Envoy Gateway's own
// controller — provide). Uses `--server-side` for the two CRD-heavy applies,
// matching the AIBrix docs' `kubectl apply --server-side` for the same files;
// the small `core` manifest applies client-side.
var aibrixBootstrapScriptTemplate = template.Must(template.New("aibrix-bootstrap-script").Parse(`set -eu
export HOME=/tmp

# --set (not a values file) deliberately: a heredoc/values-file body is
# multi-line content nested inside this script, which is itself spliced into
# a YAML block scalar and indented as a block (see aibrixBootstrapTemplate) —
# indenting would shift a heredoc terminator off column 0 and break the
# match (the same pitfall sa_merge.go's DESIRED-as-single-line comment
# documents). --set keeps every line of this script independently valid
# after indentation.
helm upgrade --install eg {{ .EnvoyGatewayChart }} --version {{ .EnvoyGatewayVersion }} \
  -n {{ .EnvoyGatewayNS }} --create-namespace --wait --timeout 5m \
  --set config.envoyGateway.gateway.controllerName=gateway.envoyproxy.io/gatewayclass-controller \
  --set config.envoyGateway.provider.type=Kubernetes \
  --set config.envoyGateway.extensionApis.enableEnvoyPatchPolicy=true

kubectl apply --server-side --force-conflicts -f {{ .DependencyURL }}
kubectl apply --server-side --force-conflicts -f {{ .CoreCRDsURL }}
kubectl apply -f {{ .CoreURL }}

kubectl -n {{ .EnvoyGatewayNS }} rollout status deploy/envoy-gateway --timeout=180s
kubectl -n {{ .AIBrixNS }} rollout status deploy/aibrix-controller-manager --timeout=180s
kubectl -n {{ .AIBrixNS }} rollout status deploy/aibrix-gateway-plugins --timeout=180s
kubectl -n {{ .AIBrixNS }} rollout status deploy/aibrix-redis-master --timeout=180s
kubectl -n {{ .AIBrixNS }} rollout status deploy/aibrix-metadata-service --timeout=180s
`))

// aibrixBootstrapTemplate renders the ServiceAccount/ClusterRole(Binding)/Job
// Fleet applies on the downstream cluster. The installer needs
// near-cluster-admin scope (it creates CRDs, namespaces, ClusterRoles,
// MutatingWebhookConfigurations, and more, spanning API groups it doesn't
// control) — binding the built-in cluster-admin ClusterRole to a dedicated,
// single-purpose ServiceAccount (rather than granting broad rights on a
// shared/default identity) keeps the blast radius to "what this one Job's
// image does".
var aibrixBootstrapTemplate = template.Must(template.New("aibrix-bootstrap").Funcs(saMergeIndentFuncs).Parse(`apiVersion: v1
kind: Namespace
metadata:
  name: {{ .Namespace }}
---
apiVersion: v1
kind: ServiceAccount
metadata:
  name: {{ .ServiceAccount }}
  namespace: {{ .Namespace }}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: {{ .ServiceAccount }}
subjects:
  - kind: ServiceAccount
    name: {{ .ServiceAccount }}
    namespace: {{ .Namespace }}
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: cluster-admin
---
apiVersion: batch/v1
kind: Job
metadata:
  name: {{ .JobName }}
  namespace: {{ .Namespace }}
  labels:
    ai-factory.suse.com/role: aibrix-bootstrap
spec:
  backoffLimit: 2
  template:
    metadata:
      labels:
        ai-factory.suse.com/role: aibrix-bootstrap
    spec:
      serviceAccountName: {{ .ServiceAccount }}
      restartPolicy: OnFailure
      securityContext:
        runAsNonRoot: true
        runAsUser: 65534
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: bootstrap
          image: {{ .Image }}
          imagePullPolicy: IfNotPresent
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
          volumeMounts:
            - name: tmp
              mountPath: /tmp
          command: ["/bin/sh", "-c"]
          args:
            - |
{{ indent 14 .Script }}
      volumes:
        - name: tmp
          emptyDir: {}
`))
