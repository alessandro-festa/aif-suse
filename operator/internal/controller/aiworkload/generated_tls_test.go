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

package aiworkload

import (
	"context"
	"crypto/x509"
	"encoding/pem"
	"testing"

	corev1 "k8s.io/api/core/v1"
	apixv1 "k8s.io/apiextensions-apiserver/pkg/apis/apiextensions/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
)

func gatewayTLSComponent() aiplatformv1alpha1.BlueprintComponent {
	return aiplatformv1alpha1.BlueprintComponent{
		ChartName:       "helm-chart",
		TargetNamespace: "openshell",
		Values:          &apixv1.JSON{Raw: []byte(`{"pkiInitJob":{"serverIpAddresses":["10.89.0.5"],"serverDnsNames":["*.ds1.openshell.localhost"]}}`)},
		GeneratedTLS: &aiplatformv1alpha1.GeneratedTLS{
			ServerSecretName:         "openshell-server-tls",
			ClientSecretName:         "openshell-client-tls",
			ExternalClientSecretName: "openshell-client",
			DNSNames:                 []string{"openshell", "openshell.openshell.svc.cluster.local"},
			IPAddresses:              []string{"127.0.0.1"},
			SANValuePaths:            []string{"pkiInitJob.serverIpAddresses", "pkiInitJob.serverDnsNames", "missing.path"},
		},
	}
}

func secretCert(t *testing.T, sec *corev1.Secret, key string) *x509.Certificate {
	t.Helper()
	b, _ := pem.Decode(sec.Data[key])
	if b == nil {
		t.Fatalf("%s/%s %s: no PEM", sec.Namespace, sec.Name, key)
	}
	c, err := x509.ParseCertificate(b.Bytes)
	if err != nil {
		t.Fatalf("parse %s/%s %s: %v", sec.Namespace, sec.Name, key, err)
	}
	return c
}

func getSecret(t *testing.T, r *AIWorkloadReconciler, ns, name string) *corev1.Secret {
	t.Helper()
	sec := &corev1.Secret{}
	if err := r.Get(context.Background(), types.NamespacedName{Namespace: ns, Name: name}, sec); err != nil {
		t.Fatalf("get secret %s/%s: %v", ns, name, err)
	}
	return sec
}

func TestGeneratedTLSSANs_SplitsIPsAndDNS(t *testing.T) {
	c := gatewayTLSComponent()
	vals, err := resolveComponentValues(genSecretsWorkload(), c)
	if err != nil {
		t.Fatal(err)
	}
	dns, ips := generatedTLSSANs(c.GeneratedTLS, vals)
	wantDNS := []string{"*.ds1.openshell.localhost", "openshell", "openshell.openshell.svc.cluster.local"}
	wantIPs := []string{"10.89.0.5", "127.0.0.1"}
	if len(dns) != len(wantDNS) || len(ips) != len(wantIPs) {
		t.Fatalf("dns=%v ips=%v", dns, ips)
	}
	for i := range wantDNS {
		if dns[i] != wantDNS[i] {
			t.Errorf("dns[%d]=%q want %q", i, dns[i], wantDNS[i])
		}
	}
	for i := range wantIPs {
		if ips[i] != wantIPs[i] {
			t.Errorf("ips[%d]=%q want %q", i, ips[i], wantIPs[i])
		}
	}
}

func TestEnsureGeneratedTLS_LocalIssuesVerifiableChain(t *testing.T) {
	r := newRepoFakeClient(t)
	w := genSecretsWorkload()
	ready, err := r.ensureGeneratedTLS(context.Background(), w, []aiplatformv1alpha1.BlueprintComponent{gatewayTLSComponent()})
	if err != nil || !ready {
		t.Fatalf("ensureGeneratedTLS: ready=%v err=%v", ready, err)
	}

	server := getSecret(t, r, "openshell", "openshell-server-tls")
	client := getSecret(t, r, "openshell", "openshell-client-tls")
	external := getSecret(t, r, "aif-operator", "wl-openshell-client")
	for _, s := range []*corev1.Secret{server, client, external} {
		if s.Type != corev1.SecretTypeTLS {
			t.Errorf("%s: type %q", s.Name, s.Type)
		}
	}
	if len(external.OwnerReferences) != 1 || external.OwnerReferences[0].UID != "uid-1" {
		t.Errorf("external client secret must be owned by the AIWorkload: %v", external.OwnerReferences)
	}

	ca := secretCert(t, server, "ca.crt")
	pool := x509.NewCertPool()
	pool.AddCert(ca)
	srv := secretCert(t, server, corev1.TLSCertKey)
	if len(srv.AuthorityKeyId) == 0 {
		t.Errorf("server certificate has no Authority Key Identifier")
	}
	for _, name := range []string{"10.89.0.5", "openshell.openshell.svc.cluster.local", "sbx--http.ds1.openshell.localhost"} {
		if _, err := srv.Verify(x509.VerifyOptions{DNSName: name, Roots: pool}); err != nil {
			t.Errorf("server cert does not verify for %s: %v", name, err)
		}
	}
	for _, s := range []*corev1.Secret{client, external} {
		c := secretCert(t, s, corev1.TLSCertKey)
		if _, err := c.Verify(x509.VerifyOptions{Roots: pool, KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}}); err != nil {
			t.Errorf("%s client cert does not verify: %v", s.Name, err)
		}
	}
	if string(client.Data[corev1.TLSCertKey]) == string(external.Data[corev1.TLSCertKey]) {
		t.Errorf("the external client must get its own certificate")
	}
}

func TestEnsureGeneratedTLS_ReissuesServerOnlyWhenSANsChange(t *testing.T) {
	r := newRepoFakeClient(t)
	w := genSecretsWorkload()
	comps := []aiplatformv1alpha1.BlueprintComponent{gatewayTLSComponent()}
	if _, err := r.ensureGeneratedTLS(context.Background(), w, comps); err != nil {
		t.Fatal(err)
	}
	first := getSecret(t, r, "openshell", "openshell-server-tls")
	firstClient := getSecret(t, r, "openshell", "openshell-client-tls")

	if _, err := r.ensureGeneratedTLS(context.Background(), w, comps); err != nil {
		t.Fatal(err)
	}
	if got := getSecret(t, r, "openshell", "openshell-server-tls"); string(got.Data[corev1.TLSCertKey]) != string(first.Data[corev1.TLSCertKey]) {
		t.Errorf("server certificate reissued without a SAN change")
	}

	w.Spec.ComponentValues = []aiplatformv1alpha1.ComponentValueOverride{{
		ComponentName: "helm-chart",
		Values:        &apixv1.JSON{Raw: []byte(`{"pkiInitJob":{"serverIpAddresses":["10.89.0.9"]}}`)},
	}}
	if _, err := r.ensureGeneratedTLS(context.Background(), w, comps); err != nil {
		t.Fatal(err)
	}
	second := getSecret(t, r, "openshell", "openshell-server-tls")
	if string(second.Data[corev1.TLSCertKey]) == string(first.Data[corev1.TLSCertKey]) {
		t.Fatalf("server certificate not reissued after a SAN change")
	}
	if string(second.Data["ca.crt"]) != string(first.Data["ca.crt"]) {
		t.Errorf("CA must not change")
	}
	if got := getSecret(t, r, "openshell", "openshell-client-tls"); string(got.Data[corev1.TLSCertKey]) != string(firstClient.Data[corev1.TLSCertKey]) {
		t.Errorf("client certificate must not change")
	}
	if err := secretCert(t, second, corev1.TLSCertKey).VerifyHostname("10.89.0.9"); err != nil {
		t.Errorf("reissued certificate lacks the new SAN: %v", err)
	}
}

func TestEnsureGeneratedTLS_DownstreamWaitsForBundle(t *testing.T) {
	r := newRepoFakeClient(t)
	bundleGVK := schema.GroupVersionKind{Group: "fleet.cattle.io", Version: "v1alpha1", Kind: "Bundle"}
	r.Scheme.AddKnownTypeWithName(bundleGVK, &unstructured.Unstructured{})
	w := genSecretsWorkload("c-down")
	comps := []aiplatformv1alpha1.BlueprintComponent{gatewayTLSComponent()}

	ready, err := r.ensureGeneratedTLS(context.Background(), w, comps)
	if err != nil || ready {
		t.Fatalf("want not ready before the bundle reports ready; ready=%v err=%v", ready, err)
	}
	if err := r.Get(context.Background(), types.NamespacedName{Namespace: "openshell", Name: "openshell-server-tls"}, &corev1.Secret{}); err == nil {
		t.Errorf("downstream-only workload must not write a local server secret")
	}
	getSecret(t, r, "aif-operator", "wl-openshell-client")

	bundle := &unstructured.Unstructured{}
	bundle.SetGroupVersionKind(bundleGVK)
	key := types.NamespacedName{Namespace: "fleet-default", Name: "ai-gentls-wl-c-down-openshell"}
	if err := r.Get(context.Background(), key, bundle); err != nil {
		t.Fatalf("get TLS bundle: %v", err)
	}
	_ = unstructured.SetNestedField(bundle.Object, map[string]any{"desiredReady": int64(1), "ready": int64(1)}, "status", "summary")
	if err := r.Update(context.Background(), bundle); err != nil {
		t.Fatal(err)
	}
	if ready, err := r.ensureGeneratedTLS(context.Background(), w, comps); err != nil || !ready {
		t.Fatalf("want ready once the bundle is ready; ready=%v err=%v", ready, err)
	}
}

func TestEnsureGeneratedTLS_NoneIsReady(t *testing.T) {
	r := newRepoFakeClient(t)
	ready, err := r.ensureGeneratedTLS(context.Background(), genSecretsWorkload(), []aiplatformv1alpha1.BlueprintComponent{{ChartName: "x"}})
	if err != nil || !ready {
		t.Fatalf("ready=%v err=%v", ready, err)
	}
	if err := r.Get(context.Background(), types.NamespacedName{Namespace: "aif-operator", Name: "aif-tls-wl"}, &corev1.Secret{}); err == nil {
		t.Errorf("no generatedTLS must not create a master Secret")
	}
}
