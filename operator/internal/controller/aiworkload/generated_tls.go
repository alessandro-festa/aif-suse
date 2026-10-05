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
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"fmt"
	"math/big"
	"net"
	"sort"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/types"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
	"github.com/SUSE/aif-operator/internal/cluster"
	"github.com/SUSE/aif-operator/internal/naming"
)

// generatedTLSValidity is the lifetime of every operator-issued certificate.
// Nothing rotates them, so it is long; reissuing means deleting the master.
const generatedTLSValidity = 10 * 365 * 24 * time.Hour

// generatedTLSMasterName is the Secret, in the AIWorkload's namespace, holding
// the CA and every certificate issued for the workload. It is owned by the
// AIWorkload, so the PKI lives exactly as long as the workload does.
func generatedTLSMasterName(workload string) string {
	return naming.TruncateDNS1123Label("aif-tls-"+workload, 63)
}

// externalClientSecretName is the management-cluster Secret holding the
// external client certificate: prefixed with the workload, so several
// workloads of one Blueprint can share a namespace.
func externalClientSecretName(workload string, t *aiplatformv1alpha1.GeneratedTLS) string {
	return naming.TruncateDNS1123Label(workload+"-"+t.ExternalClientSecretName, 253)
}

// tlsPair is a PEM certificate and its PEM PKCS#8 key.
type tlsPair struct{ cert, key []byte }

// ensureGeneratedTLS issues each enabled component's generatedTLS and delivers
// the Secrets: server and in-cluster client certificates to the component's
// namespace on every target cluster, the external client certificate to the
// AIWorkload's namespace on the management cluster. It reports false until
// every downstream delivery Bundle is ready, so the caller can hold back the
// charts that would otherwise start without (or mint over) their certificates.
func (r *AIWorkloadReconciler) ensureGeneratedTLS(ctx context.Context, w *aiplatformv1alpha1.AIWorkload, components []aiplatformv1alpha1.BlueprintComponent) (bool, error) {
	var tlsComponents []aiplatformv1alpha1.BlueprintComponent
	for _, c := range components {
		if c.GeneratedTLS != nil {
			tlsComponents = append(tlsComponents, c)
		}
	}
	if len(tlsComponents) == 0 {
		return true, nil
	}

	master, err := r.getOrNewTLSMaster(ctx, w)
	if err != nil {
		return false, err
	}
	changed := false
	byNS := map[string][]*corev1.Secret{}
	for _, c := range tlsComponents {
		vals, err := resolveComponentValues(w, c)
		if err != nil {
			return false, err
		}
		dns, ips := generatedTLSSANs(c.GeneratedTLS, vals)
		issued, didChange, err := issueComponentTLS(master, c.ChartName, c.GeneratedTLS, dns, ips)
		if err != nil {
			return false, fmt.Errorf("issue TLS for component %s: %w", c.ChartName, err)
		}
		changed = changed || didChange

		ns := componentNamespace(w, c)
		byNS[ns] = append(byNS[ns], tlsSecret(ns, c.GeneratedTLS.ServerSecretName, issued.ca, issued.server))
		if c.GeneratedTLS.ClientSecretName != "" {
			byNS[ns] = append(byNS[ns], tlsSecret(ns, c.GeneratedTLS.ClientSecretName, issued.ca, issued.client))
		}
		if c.GeneratedTLS.ExternalClientSecretName != "" {
			ext := tlsSecret(w.Namespace, externalClientSecretName(w.Name, c.GeneratedTLS), issued.ca, issued.external)
			if err := controllerutil.SetOwnerReference(w, ext, r.Scheme); err != nil {
				return false, fmt.Errorf("own external client secret: %w", err)
			}
			if err := r.applyTLSSecret(ctx, ext); err != nil {
				return false, err
			}
		}
	}
	if changed {
		if err := r.persistTLSMaster(ctx, master); err != nil {
			return false, err
		}
	}

	if targetsLocalCluster(w) {
		for _, secrets := range byNS {
			for _, sec := range secrets {
				if err := r.applyTLSSecret(ctx, sec); err != nil {
					return false, err
				}
			}
		}
	}

	namespaces := make([]string, 0, len(byNS))
	for ns := range byNS {
		namespaces = append(namespaces, ns)
	}
	sort.Strings(namespaces)
	ready := true
	for _, clusterID := range w.Spec.TargetClusters {
		if clusterID == "" || clusterID == "local" {
			continue
		}
		for _, ns := range namespaces {
			bc := cluster.NewBundleClient(r.Client, r.Scheme, cluster.BundleClientOptions{
				ClusterID:      clusterID,
				FleetWorkspace: "fleet-default",
				OwnerName:      w.Name,
				OwnerNamespace: w.Namespace,
				Namespace:      ns,
			})
			if err := bc.ApplyTLSSecretBundle(ctx, byNS[ns]); err != nil {
				return false, fmt.Errorf("apply TLS bundle to cluster %s ns %s: %w", clusterID, ns, err)
			}
			ok, err := r.bundleReady(ctx, "fleet-default", cluster.TLSSecretBundleName(w.Name, clusterID, ns))
			if err != nil {
				return false, err
			}
			ready = ready && ok
		}
	}
	return ready, nil
}

// generatedTLSSANs collects the server certificate's SANs: the fixed ones plus
// every string found at SANValuePaths in the resolved values. Sorted and
// deduplicated, so an unchanged input never reissues the certificate.
func generatedTLSSANs(t *aiplatformv1alpha1.GeneratedTLS, vals map[string]any) (dns []string, ips []string) {
	seen := map[string]bool{}
	add := func(s string) {
		s = strings.TrimSpace(s)
		if s == "" || seen[s] {
			return
		}
		seen[s] = true
		if net.ParseIP(s) != nil {
			ips = append(ips, s)
		} else {
			dns = append(dns, s)
		}
	}
	for _, s := range t.DNSNames {
		add(s)
	}
	for _, s := range t.IPAddresses {
		add(s)
	}
	for _, path := range t.SANValuePaths {
		v, found, _ := unstructured.NestedFieldNoCopy(vals, strings.Split(path, ".")...)
		if !found {
			continue
		}
		switch x := v.(type) {
		case string:
			add(x)
		case []any:
			for _, e := range x {
				if s, ok := e.(string); ok {
					add(s)
				}
			}
		case []string:
			for _, s := range x {
				add(s)
			}
		}
	}
	sort.Strings(dns)
	sort.Strings(ips)
	return dns, ips
}

type componentTLS struct {
	ca                       []byte
	server, client, external tlsPair
}

// issueComponentTLS reads the component's PKI from the master, generating what
// is missing. The CA and the client certificates are issued once; the server
// certificate is reissued when its SANs change. The master is modified in
// place and the second result reports whether it changed.
func issueComponentTLS(master *corev1.Secret, component string, t *aiplatformv1alpha1.GeneratedTLS, dns, ips []string) (componentTLS, bool, error) {
	key := func(k string) string { return component + "." + k }
	changed := false

	caPair := tlsPair{master.Data[key("ca.crt")], master.Data[key("ca.key")]}
	if len(caPair.cert) == 0 || len(caPair.key) == 0 {
		p, err := newCertificate(certRequest{commonName: component + "-ca", isCA: true}, nil)
		if err != nil {
			return componentTLS{}, false, err
		}
		caPair = p
		master.Data[key("ca.crt")], master.Data[key("ca.key")] = p.cert, p.key
		changed = true
	}
	ca, err := parsePair(caPair)
	if err != nil {
		return componentTLS{}, false, fmt.Errorf("parse CA: %w", err)
	}

	sans := strings.Join(append(append([]string{}, dns...), ips...), ",")
	if string(master.Data[key("server.sans")]) != sans || len(master.Data[key("server.crt")]) == 0 {
		cn := t.CommonName
		if cn == "" && len(dns) > 0 {
			cn = dns[0]
		}
		if cn == "" {
			cn = component
		}
		p, err := newCertificate(certRequest{commonName: cn, dnsNames: dns, ipAddresses: ips, server: true}, ca)
		if err != nil {
			return componentTLS{}, false, err
		}
		master.Data[key("server.crt")], master.Data[key("server.key")] = p.cert, p.key
		master.Data[key("server.sans")] = []byte(sans)
		changed = true
	}

	for _, name := range []string{"client", "external"} {
		if len(master.Data[key(name+".crt")]) > 0 {
			continue
		}
		p, err := newCertificate(certRequest{commonName: component + "-" + name, client: true}, ca)
		if err != nil {
			return componentTLS{}, false, err
		}
		master.Data[key(name+".crt")], master.Data[key(name+".key")] = p.cert, p.key
		changed = true
	}

	pair := func(name string) tlsPair {
		return tlsPair{master.Data[key(name+".crt")], master.Data[key(name+".key")]}
	}
	return componentTLS{ca: caPair.cert, server: pair("server"), client: pair("client"), external: pair("external")}, changed, nil
}

type certRequest struct {
	commonName           string
	dnsNames             []string
	ipAddresses          []string
	isCA, server, client bool
}

type parsedPair struct {
	cert *x509.Certificate
	key  *ecdsa.PrivateKey
}

// newCertificate issues an ECDSA P-256 certificate, self-signed when parent is
// nil. Go sets the Authority Key Identifier from the parent's Subject Key
// Identifier, which strict verifiers (Python 3.13) require.
func newCertificate(req certRequest, parent *parsedPair) (tlsPair, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tlsPair{}, fmt.Errorf("generate key: %w", err)
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 127))
	if err != nil {
		return tlsPair{}, fmt.Errorf("generate serial: %w", err)
	}
	now := time.Now()
	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject:      pkix.Name{CommonName: req.commonName, Organization: []string{"SUSE AI Factory"}},
		NotBefore:    now.Add(-time.Hour),
		NotAfter:     now.Add(generatedTLSValidity),
		DNSNames:     req.dnsNames,
	}
	for _, ip := range req.ipAddresses {
		tmpl.IPAddresses = append(tmpl.IPAddresses, net.ParseIP(ip))
	}
	switch {
	case req.isCA:
		tmpl.IsCA = true
		tmpl.BasicConstraintsValid = true
		// Go derives the CA's Subject Key Identifier from its public key.
		tmpl.KeyUsage = x509.KeyUsageCertSign | x509.KeyUsageCRLSign
	case req.server:
		tmpl.KeyUsage = x509.KeyUsageDigitalSignature
		tmpl.ExtKeyUsage = []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}
	case req.client:
		tmpl.KeyUsage = x509.KeyUsageDigitalSignature
		tmpl.ExtKeyUsage = []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}
	}
	signer, signerKey := tmpl, key
	if parent != nil {
		signer, signerKey = parent.cert, parent.key
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, signer, &key.PublicKey, signerKey)
	if err != nil {
		return tlsPair{}, fmt.Errorf("create certificate %s: %w", req.commonName, err)
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return tlsPair{}, fmt.Errorf("marshal key: %w", err)
	}
	return tlsPair{
		cert: pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}),
		key:  pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER}),
	}, nil
}

func parsePair(p tlsPair) (*parsedPair, error) {
	cb, _ := pem.Decode(p.cert)
	kb, _ := pem.Decode(p.key)
	if cb == nil || kb == nil {
		return nil, fmt.Errorf("invalid PEM")
	}
	cert, err := x509.ParseCertificate(cb.Bytes)
	if err != nil {
		return nil, err
	}
	k, err := x509.ParsePKCS8PrivateKey(kb.Bytes)
	if err != nil {
		return nil, err
	}
	ec, ok := k.(*ecdsa.PrivateKey)
	if !ok {
		return nil, fmt.Errorf("CA key is not ECDSA")
	}
	return &parsedPair{cert: cert, key: ec}, nil
}

func tlsSecret(namespace, name string, ca []byte, p tlsPair) *corev1.Secret {
	sec := &corev1.Secret{}
	sec.Namespace = namespace
	sec.Name = name
	sec.Type = corev1.SecretTypeTLS
	sec.Labels = map[string]string{"app.kubernetes.io/managed-by": "aif-operator"}
	sec.Data = map[string][]byte{corev1.TLSCertKey: p.cert, corev1.TLSPrivateKeyKey: p.key, "ca.crt": ca}
	return sec
}

func (r *AIWorkloadReconciler) getOrNewTLSMaster(ctx context.Context, w *aiplatformv1alpha1.AIWorkload) (*corev1.Secret, error) {
	name := generatedTLSMasterName(w.Name)
	master := &corev1.Secret{}
	err := r.controllerReader().Get(ctx, types.NamespacedName{Namespace: w.Namespace, Name: name}, master)
	if err == nil {
		if master.Data == nil {
			master.Data = map[string][]byte{}
		}
		return master, nil
	}
	if !apierrors.IsNotFound(err) {
		return nil, fmt.Errorf("get TLS master %s/%s: %w", w.Namespace, name, err)
	}
	master = &corev1.Secret{}
	master.Namespace = w.Namespace
	master.Name = name
	master.Type = corev1.SecretTypeOpaque
	master.Labels = map[string]string{"app.kubernetes.io/managed-by": "aif-operator"}
	master.Data = map[string][]byte{}
	if err := controllerutil.SetOwnerReference(w, master, r.Scheme); err != nil {
		return nil, fmt.Errorf("own TLS master: %w", err)
	}
	return master, nil
}

// persistTLSMaster creates or updates the master. Create/Update (not SSA) fail
// on a concurrent write instead of replacing a CA another reconcile handed out.
func (r *AIWorkloadReconciler) persistTLSMaster(ctx context.Context, master *corev1.Secret) error {
	var err error
	if master.ResourceVersion == "" {
		err = r.Create(ctx, master)
	} else {
		err = r.Update(ctx, master)
	}
	if err != nil {
		return fmt.Errorf("persist TLS master %s/%s: %w", master.Namespace, master.Name, err)
	}
	return nil
}

// applyTLSSecret creates sec, or updates it when its data differs (a reissued
// server certificate must reach the chart).
func (r *AIWorkloadReconciler) applyTLSSecret(ctx context.Context, sec *corev1.Secret) error {
	if err := r.ensureNamespace(ctx, sec.Namespace); err != nil {
		return err
	}
	existing := &corev1.Secret{}
	err := r.controllerReader().Get(ctx, types.NamespacedName{Namespace: sec.Namespace, Name: sec.Name}, existing)
	if apierrors.IsNotFound(err) {
		if err := r.Create(ctx, sec.DeepCopy()); err != nil && !apierrors.IsAlreadyExists(err) {
			return fmt.Errorf("create TLS secret %s/%s: %w", sec.Namespace, sec.Name, err)
		}
		return nil
	}
	if err != nil {
		return fmt.Errorf("get TLS secret %s/%s: %w", sec.Namespace, sec.Name, err)
	}
	same := len(existing.Data) == len(sec.Data)
	for k, v := range sec.Data {
		same = same && bytes.Equal(existing.Data[k], v)
	}
	if same {
		return nil
	}
	existing.Data = sec.Data
	if err := r.Update(ctx, existing); err != nil {
		return fmt.Errorf("update TLS secret %s/%s: %w", sec.Namespace, sec.Name, err)
	}
	return nil
}

// bundleReady reports whether a Fleet Bundle has been deployed and is ready on
// every cluster it targets.
func (r *AIWorkloadReconciler) bundleReady(ctx context.Context, namespace, name string) (bool, error) {
	b := &unstructured.Unstructured{}
	b.SetAPIVersion("fleet.cattle.io/v1alpha1")
	b.SetKind("Bundle")
	if err := r.Get(ctx, types.NamespacedName{Namespace: namespace, Name: name}, b); err != nil {
		if apierrors.IsNotFound(err) {
			return false, nil
		}
		return false, fmt.Errorf("get bundle %s/%s: %w", namespace, name, err)
	}
	desired, _, _ := unstructured.NestedInt64(b.Object, "status", "summary", "desiredReady")
	ready, _, _ := unstructured.NestedInt64(b.Object, "status", "summary", "ready")
	return desired > 0 && ready >= desired, nil
}
