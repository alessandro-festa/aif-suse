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
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"sort"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/validation"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
	"github.com/SUSE/aif-operator/internal/cluster"
	"github.com/SUSE/aif-operator/internal/naming"
)

// defaultGeneratedSecretBytes matches the GeneratedSecret.Bytes CRD default,
// for Blueprints built in code (tests) that bypass admission defaulting.
const defaultGeneratedSecretBytes = 32

// generatedSecretsMasterName is the Secret, in the AIWorkload's namespace, that
// holds every value generated for the workload. It is owned by the AIWorkload,
// so the values live exactly as long as the workload does, and each target
// cluster receives the same value.
func generatedSecretsMasterName(workload string) string {
	return naming.TruncateDNS1123Label("aif-gen-"+workload, 63)
}

// generatedSecretsMasterKey scopes a value by Secret name and key. Keys are not
// scoped by namespace: a Secret generated under the same name in two namespaces
// is the same logical secret and gets the same value.
func generatedSecretsMasterKey(gs aiplatformv1alpha1.GeneratedSecret) (string, error) {
	k := gs.Name + "." + gs.Key
	if errs := validation.IsConfigMapKey(k); len(errs) > 0 {
		return "", fmt.Errorf("generated secret %s/%s: %v", gs.Name, gs.Key, errs)
	}
	return k, nil
}

// ensureGeneratedSecrets creates each enabled component's generatedSecrets in
// the component's namespace on every target cluster. Values are generated once
// into the master Secret and then copied; existing copies are never
// overwritten, so a chart keeps its key across upgrades and operator restarts.
//
// Locally the copies are created directly and outlive the workload, like the
// pull secrets: an encryption key must survive a reinstall that reuses the old
// data volumes. Downstream they ship in one Fleet Bundle per (cluster,
// namespace), owned by the workload labels, so cleanupPullSecretBundles removes
// them with the workload.
func (r *AIWorkloadReconciler) ensureGeneratedSecrets(ctx context.Context, w *aiplatformv1alpha1.AIWorkload, components []aiplatformv1alpha1.BlueprintComponent) error {
	var all []generatedSecretRef
	for _, c := range components {
		for _, gs := range c.GeneratedSecrets {
			all = append(all, generatedSecretRef{ns: componentNamespace(w, c), gs: gs})
		}
	}
	if len(all) == 0 {
		return nil
	}

	master, err := r.ensureGeneratedSecretsMaster(ctx, w, func(ns, name, key string) []byte {
		// Seed from a local copy left by an earlier install of this workload,
		// so a reinstall keeps the key its retained data was encrypted with.
		if !targetsLocalCluster(w) {
			return nil
		}
		existing := &corev1.Secret{}
		if err := r.controllerReader().Get(ctx, types.NamespacedName{Namespace: ns, Name: name}, existing); err != nil {
			return nil
		}
		return existing.Data[key]
	}, all)
	if err != nil {
		return err
	}

	// Build the copies, grouped by namespace for the downstream bundles.
	byNS := map[string][]*corev1.Secret{}
	secretIdx := map[string]*corev1.Secret{}
	for _, x := range all {
		mk, _ := generatedSecretsMasterKey(x.gs)
		id := x.ns + "/" + x.gs.Name
		sec, ok := secretIdx[id]
		if !ok {
			sec = &corev1.Secret{}
			sec.Namespace = x.ns
			sec.Name = x.gs.Name
			sec.Type = corev1.SecretTypeOpaque
			sec.Labels = map[string]string{"app.kubernetes.io/managed-by": "aif-operator"}
			sec.Data = map[string][]byte{}
			secretIdx[id] = sec
			byNS[x.ns] = append(byNS[x.ns], sec)
		}
		sec.Data[x.gs.Key] = master.Data[mk]
	}

	if targetsLocalCluster(w) {
		for _, sec := range secretIdx {
			if err := r.createSecretIfAbsent(ctx, sec); err != nil {
				return err
			}
		}
	}

	namespaces := make([]string, 0, len(byNS))
	for ns := range byNS {
		namespaces = append(namespaces, ns)
	}
	sort.Strings(namespaces)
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
			if err := bc.ApplySecretBundle(ctx, byNS[ns]); err != nil {
				return fmt.Errorf("apply generated-secret bundle to cluster %s ns %s: %w", clusterID, ns, err)
			}
		}
	}
	return nil
}

type generatedSecretRef struct {
	ns string
	gs aiplatformv1alpha1.GeneratedSecret
}

// ensureGeneratedSecretsMaster returns the workload's master Secret with a
// value for every ref, generating (or seeding) and persisting missing ones.
func (r *AIWorkloadReconciler) ensureGeneratedSecretsMaster(
	ctx context.Context,
	w *aiplatformv1alpha1.AIWorkload,
	seed func(ns, name, key string) []byte,
	refs []generatedSecretRef,
) (*corev1.Secret, error) {
	name := generatedSecretsMasterName(w.Name)
	master := &corev1.Secret{}
	err := r.controllerReader().Get(ctx, types.NamespacedName{Namespace: w.Namespace, Name: name}, master)
	exists := err == nil
	if err != nil && !apierrors.IsNotFound(err) {
		return nil, fmt.Errorf("get generated-secrets master %s/%s: %w", w.Namespace, name, err)
	}
	if !exists {
		master = &corev1.Secret{}
		master.Namespace = w.Namespace
		master.Name = name
		master.Type = corev1.SecretTypeOpaque
		master.Labels = map[string]string{"app.kubernetes.io/managed-by": "aif-operator"}
		if err := controllerutil.SetOwnerReference(w, master, r.Scheme); err != nil {
			return nil, fmt.Errorf("own generated-secrets master: %w", err)
		}
	}
	if master.Data == nil {
		master.Data = map[string][]byte{}
	}

	changed := false
	for _, ref := range refs {
		mk, err := generatedSecretsMasterKey(ref.gs)
		if err != nil {
			return nil, err
		}
		if len(master.Data[mk]) > 0 {
			continue
		}
		v := seed(ref.ns, ref.gs.Name, ref.gs.Key)
		if len(v) == 0 {
			n := ref.gs.Bytes
			if n <= 0 {
				n = defaultGeneratedSecretBytes
			}
			buf := make([]byte, n)
			if _, err := rand.Read(buf); err != nil {
				return nil, fmt.Errorf("generate secret value: %w", err)
			}
			v = []byte(base64.StdEncoding.EncodeToString(buf))
		}
		master.Data[mk] = v
		changed = true
	}
	if !changed {
		return master, nil
	}

	// Create or Update (not SSA): both fail on a concurrent write instead of
	// silently replacing a value another reconcile already handed out.
	if exists {
		err = r.Update(ctx, master)
	} else {
		err = r.Create(ctx, master)
	}
	if err != nil {
		return nil, fmt.Errorf("persist generated-secrets master %s/%s: %w", w.Namespace, name, err)
	}
	return master, nil
}

// createSecretIfAbsent creates sec unless a Secret of that name already exists,
// in which case it is left untouched (never overwrite a key in use).
func (r *AIWorkloadReconciler) createSecretIfAbsent(ctx context.Context, sec *corev1.Secret) error {
	if err := r.ensureNamespace(ctx, sec.Namespace); err != nil {
		return err
	}
	if err := r.Create(ctx, sec.DeepCopy()); err != nil && !apierrors.IsAlreadyExists(err) {
		return fmt.Errorf("create generated secret %s/%s: %w", sec.Namespace, sec.Name, err)
	}
	return nil
}
