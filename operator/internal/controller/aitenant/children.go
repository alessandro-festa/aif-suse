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
	"regexp"
	"strings"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
	"github.com/SUSE/aif-operator/internal/tokenfactory"
)

const (
	// nameSeparator joins a tenant name to the child it owns. It is the same
	// convention the UI used before AITenant existed, so a setup created by
	// the old wizard is adopted by name on the first reconcile.
	nameSeparator = "--"

	// tenantLabel marks the children a tenant owns outright, and is how they
	// are found again when the spec shrinks and they have to be pruned.
	tenantLabel = "ai-factory.suse.com/tenant"

	apiVersion = "ai-factory.suse.com/v1alpha1"
)

var nonAlphanumeric = regexp.MustCompile(`[^a-z0-9]+`)

// slugifyModelId turns a catalog model id into a name fragment, matching the
// UI's slugifyModelId so names round-trip.
func slugifyModelId(id string) string {
	return strings.Trim(nonAlphanumeric.ReplaceAllString(strings.ToLower(id), "-"), "-")
}

func deploymentName(tenant, modelID string) string {
	return tenant + nameSeparator + slugifyModelId(modelID)
}

func accessRuleName(tenant, group string) string {
	return tenant + nameSeparator + group + "-access"
}

// quotaName is deliberately not tenant-scoped: a quota is a property of the
// group, and the enforcement path (the ApiKey controller) blocks a key when
// any policy for its group is exhausted.
func quotaName(group string) string {
	return group + "-quota"
}

// targetNamespace is the tenant's isolation boundary on the target clusters.
func targetNamespace(t *aiplatformv1alpha1.AITenant) string {
	if t.Spec.TargetNamespace != "" {
		return t.Spec.TargetNamespace
	}
	return "tenant-" + t.Name
}

// children is everything a tenant's spec expands into.
//
// Owned holds the per-tenant resources: they carry a controller reference, so
// deleting the tenant garbage-collects them, and they are pruned when they
// fall out of the spec. Shared holds Groups and TokenQuotaPolicies, which are
// applied but never owned — a group is a set of people that outlives any one
// tenant and may be referenced by several, so cascading a tenant's deletion
// into it would revoke access for someone else.
type children struct {
	Deployments []*aiplatformv1alpha1.TokenFactoryDeployment
	Rules       []*aiplatformv1alpha1.ModelAccessRule
	Groups      []*aiplatformv1alpha1.Group
	Quotas      []*aiplatformv1alpha1.TokenQuotaPolicy
}

// build expands a tenant into the CRs that realise it.
func build(t *aiplatformv1alpha1.AITenant) children {
	ns := targetNamespace(t)
	labels := map[string]string{tenantLabel: t.Name}
	owner := ownerReference(t)

	var c children
	for i, m := range t.Spec.Models {
		d := &aiplatformv1alpha1.TokenFactoryDeployment{
			ObjectMeta: metav1.ObjectMeta{
				Name:            deploymentName(t.Name, m.ModelId),
				Namespace:       ns,
				Labels:          labels,
				OwnerReferences: []metav1.OwnerReference{owner},
			},
			Spec: aiplatformv1alpha1.TokenFactoryDeploymentSpec{
				ModelId:              m.ModelId,
				TargetNamespace:      ns,
				Engine:               tokenfactory.EngineOrDefault(m.Engine),
				EngineVersion:        m.EngineVersion,
				GGUFRepo:             m.GGUFRepo,
				TargetClusters:       modelClusters(t, m),
				NodesPerCluster:      t.Spec.Placement.NodesPerCluster,
				GPUPerNode:           t.Spec.Placement.GPUPerNode,
				Precision:            m.Precision,
				MaxModelLen:          m.MaxModelLen,
				GPUMemoryUtilization: m.GPUMemoryUtilization,
				// Spec order is the user's reply priority.
				Priority: int32(i), //nolint:gosec // bounded by the model list length
			},
		}
		d.APIVersion, d.Kind = apiVersion, "TokenFactoryDeployment"
		c.Deployments = append(c.Deployments, d)
	}

	for _, rule := range t.Spec.Rules {
		r := &aiplatformv1alpha1.ModelAccessRule{
			ObjectMeta: metav1.ObjectMeta{
				Name:            accessRuleName(t.Name, rule.GroupRef),
				Labels:          labels,
				OwnerReferences: []metav1.OwnerReference{owner},
			},
			Spec: aiplatformv1alpha1.ModelAccessRuleSpec{
				GroupRef:           rule.GroupRef,
				ModelIds:           rule.ModelIds,
				GuardrailPolicyRef: t.Spec.GuardrailPolicyRef,
			},
		}
		r.APIVersion, r.Kind = apiVersion, "ModelAccessRule"
		c.Rules = append(c.Rules, r)

		g := &aiplatformv1alpha1.Group{
			ObjectMeta: metav1.ObjectMeta{Name: rule.GroupRef},
			Spec: aiplatformv1alpha1.GroupSpec{
				DisplayName: rule.GroupRef,
				Members:     rule.Members,
			},
		}
		g.APIVersion, g.Kind = apiVersion, "Group"
		c.Groups = append(c.Groups, g)

		if rule.Quota == nil {
			continue
		}
		q := &aiplatformv1alpha1.TokenQuotaPolicy{
			ObjectMeta: metav1.ObjectMeta{Name: quotaName(rule.GroupRef)},
			Spec: aiplatformv1alpha1.TokenQuotaPolicySpec{
				GroupRef:    rule.GroupRef,
				LimitTokens: rule.Quota.LimitTokens,
				Window:      rule.Quota.Window,
				ResetDay:    rule.Quota.ResetDay,
			},
		}
		q.APIVersion, q.Kind = apiVersion, "TokenQuotaPolicy"
		c.Quotas = append(c.Quotas, q)
	}
	return c
}

// modelClusters is where one model runs: its own narrowing when it has one,
// the tenant's whole placement otherwise. Validation guarantees the narrowing
// is a subset of the placement, so this never widens it.
func modelClusters(t *aiplatformv1alpha1.AITenant, m aiplatformv1alpha1.AITenantModel) []string {
	if len(m.TargetClusters) > 0 {
		return m.TargetClusters
	}
	return t.Spec.Placement.TargetClusters
}

func ownerReference(t *aiplatformv1alpha1.AITenant) metav1.OwnerReference {
	controller := true
	return metav1.OwnerReference{
		APIVersion: apiVersion,
		Kind:       "AITenant",
		Name:       t.Name,
		UID:        t.UID,
		Controller: &controller,
	}
}
