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
	"crypto/sha256"
	"encoding/hex"
	"fmt"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/intstr"
	"sigs.k8s.io/controller-runtime/pkg/client"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
	"github.com/SUSE/aif-operator/internal/tokenfactory"
)

const (
	// RouterName and RouterPort are defined in internal/tokenfactory, which the
	// REST API also depends on to reach the router.
	RouterName = tokenfactory.RouterName
	RouterPort = tokenfactory.RouterPort

	// defaultRouterImage is LiteLLM's stable release tag. Override through
	// Settings spec.tokenFactory.router.image for an air-gapped mirror.
	defaultRouterImage = "ghcr.io/berriai/litellm:main-stable"

	// configHashAnnotation rolls the pods when the model list changes:
	// LiteLLM reads its config file once, at startup.
	configHashAnnotation = "ai-factory.suse.com/config-hash"

	routerConfigMountPath = "/etc/litellm"
)

func routerLabels() map[string]string {
	return map[string]string{"app.kubernetes.io/name": RouterName}
}

// routerConfigured reports whether the admin has supplied the router's
// prerequisites. Both are required: see RouterSettings.
func routerConfigured(rs *aiplatformv1alpha1.RouterSettings) bool {
	return rs.DatabaseURLSecretRef != nil && rs.MasterKeySecretRef != nil
}

// routerServiceType is the Service type the admin asked for, defaulting to
// ClusterIP so the endpoint is not published unless that is a deliberate
// choice.
func routerServiceType(rs *aiplatformv1alpha1.RouterSettings) corev1.ServiceType {
	if rs.ServiceType == "" {
		return corev1.ServiceTypeClusterIP
	}
	return rs.ServiceType
}

// reconcileRouterWorkload applies (or, when the prerequisites are not
// configured, removes) the meta-gateway Deployment and Service.
func (r *RouterReconciler) reconcileRouterWorkload(ctx context.Context, rs *aiplatformv1alpha1.RouterSettings, config string) error {
	if !routerConfigured(rs) {
		return r.deleteRouterWorkload(ctx)
	}

	svc := &corev1.Service{
		TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "Service"},
		ObjectMeta: metav1.ObjectMeta{
			Name:      RouterName,
			Namespace: r.OperatorNamespace,
			Labels:    routerLabels(),
		},
		Spec: corev1.ServiceSpec{
			// ClusterIP unless the admin asked for the endpoint to be
			// published; an empty Type would let the API server default it,
			// which is the same thing but leaves SSA fighting over the field.
			Type:     routerServiceType(rs),
			Selector: routerLabels(),
			Ports: []corev1.ServicePort{{
				Name:       "http",
				Port:       RouterPort,
				TargetPort: intstr.FromInt32(RouterPort),
			}},
		},
	}
	if err := r.Patch(ctx, svc, client.Apply, client.ForceOwnership, client.FieldOwner(routerFieldOwner)); err != nil {
		return fmt.Errorf("apply router service: %w", err)
	}

	dep := routerDeployment(r.OperatorNamespace, rs, config)
	if err := r.Patch(ctx, dep, client.Apply, client.ForceOwnership, client.FieldOwner(routerFieldOwner)); err != nil {
		return fmt.Errorf("apply router deployment: %w", err)
	}
	return nil
}

func (r *RouterReconciler) deleteRouterWorkload(ctx context.Context) error {
	for _, obj := range []client.Object{
		&appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: RouterName, Namespace: r.OperatorNamespace}},
		&corev1.Service{ObjectMeta: metav1.ObjectMeta{Name: RouterName, Namespace: r.OperatorNamespace}},
	} {
		if err := r.Delete(ctx, obj); err != nil && !isNotFound(err) {
			return fmt.Errorf("delete router %T: %w", obj, err)
		}
	}
	return nil
}

func routerDeployment(namespace string, rs *aiplatformv1alpha1.RouterSettings, config string) *appsv1.Deployment {
	image := rs.Image
	if image == "" {
		image = defaultRouterImage
	}
	replicas := int32(1)

	return &appsv1.Deployment{
		TypeMeta: metav1.TypeMeta{APIVersion: "apps/v1", Kind: "Deployment"},
		ObjectMeta: metav1.ObjectMeta{
			Name:      RouterName,
			Namespace: namespace,
			Labels:    routerLabels(),
		},
		Spec: appsv1.DeploymentSpec{
			Replicas: &replicas,
			Selector: &metav1.LabelSelector{MatchLabels: routerLabels()},
			Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{
					Labels:      routerLabels(),
					Annotations: map[string]string{configHashAnnotation: configHash(config)},
				},
				Spec: corev1.PodSpec{
					Containers: []corev1.Container{{
						Name:  "litellm",
						Image: image,
						Args: []string{
							"--config", routerConfigMountPath + "/" + RouterConfigKey,
							"--port", fmt.Sprint(RouterPort),
						},
						Ports: []corev1.ContainerPort{{Name: "http", ContainerPort: RouterPort}},
						Env: []corev1.EnvVar{
							envFromSecret("DATABASE_URL", rs.DatabaseURLSecretRef),
							envFromSecret("LITELLM_MASTER_KEY", rs.MasterKeySecretRef),
						},
						VolumeMounts: []corev1.VolumeMount{{
							Name:      "config",
							MountPath: routerConfigMountPath,
							ReadOnly:  true,
						}},
						ReadinessProbe: httpProbe("/health/readiness"),
						LivenessProbe:  httpProbe("/health/liveliness"),
					}},
					Volumes: []corev1.Volume{{
						Name: "config",
						VolumeSource: corev1.VolumeSource{
							ConfigMap: &corev1.ConfigMapVolumeSource{
								LocalObjectReference: corev1.LocalObjectReference{Name: RouterConfigMapName},
							},
						},
					}},
				},
			},
		},
	}
}

func envFromSecret(name string, ref *aiplatformv1alpha1.SecretKeyRef) corev1.EnvVar {
	return corev1.EnvVar{
		Name: name,
		ValueFrom: &corev1.EnvVarSource{
			SecretKeyRef: &corev1.SecretKeySelector{
				LocalObjectReference: corev1.LocalObjectReference{Name: ref.Name},
				Key:                  ref.Key,
			},
		},
	}
}

func httpProbe(path string) *corev1.Probe {
	return &corev1.Probe{
		ProbeHandler: corev1.ProbeHandler{
			HTTPGet: &corev1.HTTPGetAction{Path: path, Port: intstr.FromInt32(RouterPort)},
		},
		InitialDelaySeconds: 30,
		PeriodSeconds:       10,
	}
}

func configHash(config string) string {
	sum := sha256.Sum256([]byte(config))
	return hex.EncodeToString(sum[:])[:16]
}
