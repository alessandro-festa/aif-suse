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

package aitenant

import (
	"sort"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
)

// derivePhase rolls per-cluster phases up into a single one. It matches what
// the UI computed client-side before AITenant existed, so the tenant list
// keeps showing the same thing.
func derivePhase(phases []aiplatformv1alpha1.TokenFactoryClusterPhase) aiplatformv1alpha1.AITenantPhase {
	if len(phases) == 0 {
		return aiplatformv1alpha1.AITenantPhasePending
	}
	var running, failed int
	for _, p := range phases {
		switch p {
		case aiplatformv1alpha1.TokenFactoryClusterPhaseRunning:
			running++
		case aiplatformv1alpha1.TokenFactoryClusterPhaseFailed:
			failed++
		}
	}
	pending := len(phases) - running - failed
	switch {
	case failed == 0 && pending == 0:
		return aiplatformv1alpha1.AITenantPhaseRunning
	case running == 0 && failed == 0:
		return aiplatformv1alpha1.AITenantPhasePending
	case running == 0 && pending == 0:
		return aiplatformv1alpha1.AITenantPhaseFailed
	default:
		return aiplatformv1alpha1.AITenantPhaseDegraded
	}
}

// rollup summarises the tenant's children on its own status, so the list view
// needs one read instead of five.
func rollup(
	t *aiplatformv1alpha1.AITenant,
	deployments []aiplatformv1alpha1.TokenFactoryDeployment,
	quotas []aiplatformv1alpha1.TokenQuotaPolicy,
	apiKeys []aiplatformv1alpha1.ApiKey,
	endpointURL string,
	externalEndpointURL string,
) aiplatformv1alpha1.AITenantStatus {
	byName := make(map[string]*aiplatformv1alpha1.TokenFactoryDeployment, len(deployments))
	for i := range deployments {
		byName[deployments[i].Name] = &deployments[i]
	}

	status := aiplatformv1alpha1.AITenantStatus{
		EndpointURL:         endpointURL,
		ExternalEndpointURL: externalEndpointURL,
	}

	var allPhases []aiplatformv1alpha1.TokenFactoryClusterPhase
	perCluster := map[string][]aiplatformv1alpha1.TokenFactoryClusterPhase{}
	endpoints := map[string]string{}

	for _, m := range t.Spec.Models {
		name := deploymentName(t.Name, m.ModelId)
		entry := aiplatformv1alpha1.AITenantModelStatus{ModelId: m.ModelId, DeploymentName: name}
		d, ok := byName[name]
		if !ok {
			// Applied but not observed yet, or deleted behind our back.
			entry.Phase = aiplatformv1alpha1.AITenantPhasePending
			status.Models = append(status.Models, entry)
			allPhases = append(allPhases, aiplatformv1alpha1.TokenFactoryClusterPhasePending)
			continue
		}
		var phases []aiplatformv1alpha1.TokenFactoryClusterPhase
		for _, cs := range d.Status.ClusterStatuses {
			phases = append(phases, cs.Phase)
			perCluster[cs.ClusterID] = append(perCluster[cs.ClusterID], cs.Phase)
			if cs.AIBrixGatewayEndpoint != "" {
				endpoints[cs.ClusterID] = cs.AIBrixGatewayEndpoint
			}
		}
		entry.Phase = derivePhase(phases)
		status.Models = append(status.Models, entry)
		allPhases = append(allPhases, phases...)
	}
	status.Phase = derivePhase(allPhases)

	for _, id := range sortedKeys(perCluster) {
		status.ClusterStatuses = append(status.ClusterStatuses, aiplatformv1alpha1.TokenFactoryClusterStatus{
			ClusterID:             id,
			Phase:                 clusterPhase(perCluster[id]),
			AIBrixGatewayEndpoint: endpoints[id],
		})
	}

	groups := map[string]bool{}
	for _, rule := range t.Spec.Rules {
		groups[rule.GroupRef] = true
	}
	for _, q := range quotas {
		if !groups[q.Spec.GroupRef] {
			continue
		}
		status.Usage = append(status.Usage, aiplatformv1alpha1.AITenantGroupUsage{
			GroupRef:     q.Spec.GroupRef,
			UsedTokens:   q.Status.UsedTokens,
			LimitTokens:  q.Spec.LimitTokens,
			UsagePercent: q.Status.UsagePercent,
			Phase:        q.Status.Phase,
		})
	}
	sort.Slice(status.Usage, func(i, j int) bool { return status.Usage[i].GroupRef < status.Usage[j].GroupRef })

	for _, k := range apiKeys {
		if groups[k.Spec.GroupRef] {
			status.ApiKeyNames = append(status.ApiKeyNames, k.Name)
		}
	}
	sort.Strings(status.ApiKeyNames)

	return status
}

// clusterPhase collapses one cluster's per-model phases. Unlike a tenant or a
// model, a cluster status has no Degraded: a cluster with one model down is
// reported Pending, and the failure shows on the model that failed.
func clusterPhase(phases []aiplatformv1alpha1.TokenFactoryClusterPhase) aiplatformv1alpha1.TokenFactoryClusterPhase {
	running := 0
	for _, p := range phases {
		switch p {
		case aiplatformv1alpha1.TokenFactoryClusterPhaseFailed:
			return aiplatformv1alpha1.TokenFactoryClusterPhaseFailed
		case aiplatformv1alpha1.TokenFactoryClusterPhaseRunning:
			running++
		}
	}
	if running == len(phases) {
		return aiplatformv1alpha1.TokenFactoryClusterPhaseRunning
	}
	return aiplatformv1alpha1.TokenFactoryClusterPhasePending
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
