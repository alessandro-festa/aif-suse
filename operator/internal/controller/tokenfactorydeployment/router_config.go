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
	"context"
	"fmt"
	"sort"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	log "sigs.k8s.io/controller-runtime/pkg/log"
	"sigs.k8s.io/yaml"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
)

const (
	// RouterConfigMapName is the ConfigMap the Token Factory meta-gateway
	// (a LiteLLM Router — masterplan D1) mounts as its config file.
	RouterConfigMapName = "token-factory-router-config"
	// RouterConfigKey is the ConfigMap key holding the LiteLLM config.
	RouterConfigKey = "config.yaml"

	// routerFieldOwner scopes the server-side-apply of the ConfigMap.
	routerFieldOwner = "aif-operator-token-factory-router"

	// AIBrix's gateway does not itself authenticate callers — the meta-gateway
	// in front of it does. LiteLLM nonetheless requires an api_key for every
	// OpenAI-compatible backend, so send a placeholder.
	routerBackendAPIKey = "aibrix-no-auth"
)

// routerConfig is the subset of LiteLLM's config file the operator owns.
// Everything else the router needs (master key, database URL) is supplied by
// environment so that no secret value is ever rendered into this ConfigMap.
type routerConfig struct {
	ModelList []routerModel `json:"model_list"`
}

type routerModel struct {
	// ModelName is the public name callers put in the request body. Several
	// entries may share it — that is how LiteLLM load-balances one model
	// across clusters.
	ModelName string            `json:"model_name"`
	Params    routerModelParams `json:"litellm_params"`
	Info      routerModelInfo   `json:"model_info"`
}

type routerModelParams struct {
	// Model is "openai/<served name>": the openai/ prefix selects LiteLLM's
	// OpenAI-compatible client, and the rest is the name vLLM was started
	// with (--served-model-name) and that AIBrix's HTTPRoute matches on.
	Model   string `json:"model"`
	APIBase string `json:"api_base"`
	APIKey  string `json:"api_key"`
}

type routerModelInfo struct {
	// ID is stable across reconciles so LiteLLM's per-deployment health and
	// spend tracking survives a config reload.
	ID string `json:"id"`
}

// buildRouterConfig renders the LiteLLM config covering every Running cluster
// of every TokenFactoryDeployment. A deployment with no resolved gateway
// endpoint contributes nothing — it is not reachable, so routing to it would
// only produce errors.
func buildRouterConfig(tds []aiplatformv1alpha1.TokenFactoryDeployment) (string, error) {
	models := make([]routerModel, 0, len(tds))
	for i := range tds {
		td := &tds[i]
		served := resourceName(td.Namespace, td.Name)
		for _, cs := range td.Status.ClusterStatuses {
			if cs.AIBrixGatewayEndpoint == "" {
				continue
			}
			models = append(models, routerModel{
				ModelName: td.Spec.ModelId,
				Params: routerModelParams{
					Model:   "openai/" + served,
					APIBase: cs.AIBrixGatewayEndpoint + "/v1",
					APIKey:  routerBackendAPIKey,
				},
				Info: routerModelInfo{ID: served + "@" + cs.ClusterID},
			})
		}
	}
	// Stable order: the ConfigMap must not churn just because the API server
	// returned the deployments in a different sequence.
	sort.Slice(models, func(i, j int) bool { return models[i].Info.ID < models[j].Info.ID })

	out, err := yaml.Marshal(routerConfig{ModelList: models})
	if err != nil {
		return "", fmt.Errorf("marshal router config: %w", err)
	}
	return string(out), nil
}

// RouterConfigReconciler keeps the meta-gateway's model list in step with the
// TokenFactoryDeployments. It is a second reconciler over the same resource as
// TokenFactoryDeploymentReconciler rather than part of it, because the config
// is a single cluster-wide document: any one deployment changing means
// re-rendering all of them.
type RouterConfigReconciler struct {
	client.Client
	Scheme *runtime.Scheme
	// OperatorNamespace is where the router ConfigMap is written.
	OperatorNamespace string
}

// +kubebuilder:rbac:groups="",resources=configmaps,verbs=get;list;watch;create;update;patch

func (r *RouterConfigReconciler) Reconcile(ctx context.Context, _ ctrl.Request) (ctrl.Result, error) {
	l := log.FromContext(ctx)

	var list aiplatformv1alpha1.TokenFactoryDeploymentList
	if err := r.List(ctx, &list); err != nil {
		return ctrl.Result{}, err
	}
	cfg, err := buildRouterConfig(list.Items)
	if err != nil {
		return ctrl.Result{}, err
	}

	cm := &corev1.ConfigMap{
		TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "ConfigMap"},
		ObjectMeta: metav1.ObjectMeta{
			Name:      RouterConfigMapName,
			Namespace: r.OperatorNamespace,
		},
		Data: map[string]string{RouterConfigKey: cfg},
	}
	if err := r.Patch(ctx, cm, client.Apply, client.ForceOwnership, client.FieldOwner(routerFieldOwner)); err != nil {
		return ctrl.Result{}, fmt.Errorf("apply router config: %w", err)
	}

	l.Info("rendered Token Factory router config", "deployments", len(list.Items))
	return ctrl.Result{}, nil
}

func (r *RouterConfigReconciler) SetupWithManager(mgr ctrl.Manager) error {
	return ctrl.NewControllerManagedBy(mgr).
		For(&aiplatformv1alpha1.TokenFactoryDeployment{}).
		Named("tokenfactoryrouterconfig").
		Complete(r)
}
