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

package tokenfactory

import (
	"context"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
)

const testNS = "aif-operator"

func routerScheme(t *testing.T) *runtime.Scheme {
	t.Helper()
	s := runtime.NewScheme()
	if err := aiplatformv1alpha1.AddToScheme(s); err != nil {
		t.Fatalf("add aiplatform scheme: %v", err)
	}
	if err := corev1.AddToScheme(s); err != nil {
		t.Fatalf("add corev1 scheme: %v", err)
	}
	return s
}

func settingsWith(rs aiplatformv1alpha1.RouterSettings) *aiplatformv1alpha1.Settings {
	return &aiplatformv1alpha1.Settings{
		ObjectMeta: metav1.ObjectMeta{Name: SettingsName, Namespace: testNS},
		Spec: aiplatformv1alpha1.SettingsSpec{
			TokenFactory: aiplatformv1alpha1.TokenFactorySettings{Router: rs},
		},
	}
}

func routerSvc(typ corev1.ServiceType, hostname, ip string, nodePort int32) *corev1.Service {
	svc := &corev1.Service{
		ObjectMeta: metav1.ObjectMeta{Name: RouterName, Namespace: testNS},
		Spec: corev1.ServiceSpec{
			Type:  typ,
			Ports: []corev1.ServicePort{{Name: "http", Port: RouterPort, NodePort: nodePort}},
		},
	}
	if hostname != "" || ip != "" {
		svc.Status.LoadBalancer.Ingress = []corev1.LoadBalancerIngress{{Hostname: hostname, IP: ip}}
	}
	return svc
}

func TestExternalRouterURL(t *testing.T) {
	lb := aiplatformv1alpha1.RouterSettings{ServiceType: corev1.ServiceTypeLoadBalancer}

	tests := []struct {
		name     string
		settings *aiplatformv1alpha1.Settings
		svc      *corev1.Service
		want     string
	}{{
		// The default has to stay "nothing is published".
		name:     "no settings at all",
		settings: nil,
		want:     "",
	}, {
		name:     "clusterIP publishes nothing",
		settings: settingsWith(aiplatformv1alpha1.RouterSettings{}),
		svc:      routerSvc(corev1.ServiceTypeClusterIP, "", "", 0),
		want:     "",
	}, {
		// The whole point of the override: something the operator cannot see
		// is the real front door, so it wins even though the LB has an address.
		name:     "publicUrl beats the load balancer address",
		settings: settingsWith(aiplatformv1alpha1.RouterSettings{ServiceType: corev1.ServiceTypeLoadBalancer, PublicURL: "https://ai.example.com"}),
		svc:      routerSvc(corev1.ServiceTypeLoadBalancer, "lb.internal", "", 0),
		want:     "https://ai.example.com",
	}, {
		name:     "publicUrl works while staying ClusterIP",
		settings: settingsWith(aiplatformv1alpha1.RouterSettings{PublicURL: "https://ai.example.com/"}),
		svc:      routerSvc(corev1.ServiceTypeClusterIP, "", "", 0),
		want:     "https://ai.example.com", // trailing slash trimmed
	}, {
		name:     "loadBalancer hostname",
		settings: settingsWith(lb),
		svc:      routerSvc(corev1.ServiceTypeLoadBalancer, "lb.example.com", "", 0),
		want:     "http://lb.example.com:4000",
	}, {
		name:     "loadBalancer ip",
		settings: settingsWith(lb),
		svc:      routerSvc(corev1.ServiceTypeLoadBalancer, "", "10.0.0.9", 0),
		want:     "http://10.0.0.9:4000",
	}, {
		// Pending provisioning is not an address; guessing one would send
		// callers somewhere that does not answer.
		name:     "loadBalancer with no address yet",
		settings: settingsWith(lb),
		svc:      routerSvc(corev1.ServiceTypeLoadBalancer, "", "", 0),
		want:     "",
	}, {
		// Every node answers and the operator cannot list them, so the admin
		// has to name the front door with PublicURL.
		name:     "nodePort alone reports nothing",
		settings: settingsWith(aiplatformv1alpha1.RouterSettings{ServiceType: corev1.ServiceTypeNodePort}),
		svc:      routerSvc(corev1.ServiceTypeNodePort, "", "", 31234),
		want:     "",
	}, {
		name:     "loadBalancer requested but no service yet",
		settings: settingsWith(lb),
		svc:      nil,
		want:     "",
	}}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			b := fake.NewClientBuilder().WithScheme(routerScheme(t))
			if tc.settings != nil {
				b = b.WithObjects(tc.settings)
			}
			if tc.svc != nil {
				b = b.WithObjects(tc.svc)
			}
			got, err := ExternalRouterURL(context.Background(), b.Build(), testNS)
			if err != nil {
				t.Fatalf("ExternalRouterURL: %v", err)
			}
			if got != tc.want {
				t.Errorf("got %q, want %q", got, tc.want)
			}
		})
	}
}
