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

package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	kruntime "k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
	"github.com/SUSE/aif-operator/internal/infra/litellm"
	"github.com/SUSE/aif-operator/internal/tokenfactory"
)

const apiKeyTestNS = "aif-operator"

type fakeIssuer struct {
	generated litellm.GenerateKeyRequest
	deleted   []string
	genErr    error
}

func (f *fakeIssuer) GenerateKey(_ context.Context, req litellm.GenerateKeyRequest) (*litellm.GenerateKeyResponse, error) {
	if f.genErr != nil {
		return nil, f.genErr
	}
	f.generated = req
	return &litellm.GenerateKeyResponse{Key: "sk-plaintext", Token: "hashed-abc"}, nil
}

func (f *fakeIssuer) DeleteKey(_ context.Context, key string) error {
	f.deleted = append(f.deleted, key)
	return nil
}

func newApiKeyScheme(t *testing.T) *kruntime.Scheme {
	t.Helper()
	s := newTokenFactoryScheme(t)
	if err := corev1.AddToScheme(s); err != nil {
		t.Fatal(err)
	}
	return s
}

func apiKeyMux(t *testing.T, gw keyIssuer, objs ...client.Object) (*http.ServeMux, client.Client) {
	t.Helper()
	c := fake.NewClientBuilder().WithScheme(newApiKeyScheme(t)).WithObjects(objs...).Build()
	h := NewApiKeyHandler(c, apiKeyTestNS)
	h.newGateway = func(context.Context) (keyIssuer, error) { return gw, nil }
	mux := http.NewServeMux()
	h.Register(mux)
	return mux, c
}

func modelRule(group string, models ...string) *aiplatformv1alpha1.ModelAccessRule {
	return &aiplatformv1alpha1.ModelAccessRule{
		ObjectMeta: metav1.ObjectMeta{Name: "rule-" + group},
		Spec:       aiplatformv1alpha1.ModelAccessRuleSpec{GroupRef: group, ModelIds: models},
	}
}

func issueBody(name, group string) map[string]any {
	return map[string]any{
		"metadata": map[string]any{"name": name},
		"spec":     map[string]any{"groupRef": group},
	}
}

// TestApiKeyHandler_IssueReturnsPlaintextOnceAndStoresOnlyTheHash is the whole
// point of doing issuance in the API: the caller gets the credential, the
// cluster keeps only the gateway's hash of it.
func TestApiKeyHandler_IssueReturnsPlaintextOnceAndStoresOnlyTheHash(t *testing.T) {
	gw := &fakeIssuer{}
	mux, c := apiKeyMux(t, gw, modelRule("team-a", "Qwen/Qwen3-8B"))

	w := doJSON(t, mux, "POST", "/api/v1/api-keys", issueBody("k1", "team-a"))
	if w.Code != http.StatusCreated {
		t.Fatalf("issue: expected 201, got %d: %s", w.Code, w.Body.String())
	}
	var out issuedApiKey
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if out.Key != "sk-plaintext" {
		t.Errorf("plaintext key: got %q", out.Key)
	}
	if gw.generated.KeyAlias != "k1" || len(gw.generated.Models) != 1 {
		t.Errorf("gateway request: got %+v", gw.generated)
	}

	ctx := context.Background()
	var secret corev1.Secret
	if err := c.Get(ctx, types.NamespacedName{Namespace: apiKeyTestNS, Name: "k1-token"}, &secret); err != nil {
		t.Fatalf("hash secret: %v", err)
	}
	if got := string(secret.Data[tokenSecretKey]); got != "hashed-abc" {
		t.Errorf("stored value: got %q want the hash", got)
	}
	for k, v := range secret.Data {
		if string(v) == "sk-plaintext" {
			t.Errorf("the plaintext was persisted under %q", k)
		}
	}

	var key aiplatformv1alpha1.ApiKey
	if err := c.Get(ctx, types.NamespacedName{Name: "k1"}, &key); err != nil {
		t.Fatalf("get ApiKey: %v", err)
	}
	if key.Spec.SecretRef.Name != "k1-token" || key.Spec.SecretRef.Key != tokenSecretKey {
		t.Errorf("secretRef: got %+v", key.Spec.SecretRef)
	}

	// Re-issuing the same name must not mint a second credential.
	if w := doJSON(t, mux, "POST", "/api/v1/api-keys", issueBody("k1", "team-a")); w.Code != http.StatusConflict {
		t.Fatalf("duplicate issue: expected 409, got %d", w.Code)
	}
}

// TestApiKeyHandler_IssueRequiresModelAccess: the gateway reads an empty model
// list as "every model", so a key is never issued without an explicit grant.
func TestApiKeyHandler_IssueRequiresModelAccess(t *testing.T) {
	gw := &fakeIssuer{}
	mux, _ := apiKeyMux(t, gw)

	w := doJSON(t, mux, "POST", "/api/v1/api-keys", issueBody("k1", "team-a"))

	if w.Code != http.StatusUnprocessableEntity {
		t.Fatalf("issue: expected 422, got %d: %s", w.Code, w.Body.String())
	}
	if gw.generated.KeyAlias != "" {
		t.Errorf("a key was minted anyway: %+v", gw.generated)
	}
}

// TestApiKeyHandler_IssueRollsBackAMintedKey: once the gateway holds a live
// credential, a later failure must withdraw it rather than orphan it.
func TestApiKeyHandler_IssueRollsBackAMintedKey(t *testing.T) {
	gw := &fakeIssuer{}
	// The Secret already exists, so storing the hash fails.
	existing := &corev1.Secret{ObjectMeta: metav1.ObjectMeta{Name: "k1-token", Namespace: apiKeyTestNS}}
	mux, c := apiKeyMux(t, gw, modelRule("team-a", "Qwen/Qwen3-8B"), existing)

	w := doJSON(t, mux, "POST", "/api/v1/api-keys", issueBody("k1", "team-a"))

	if w.Code != http.StatusInternalServerError {
		t.Fatalf("issue: expected 500, got %d: %s", w.Code, w.Body.String())
	}
	if len(gw.deleted) != 1 || gw.deleted[0] != "hashed-abc" {
		t.Errorf("minted key was not withdrawn: %v", gw.deleted)
	}
	var key aiplatformv1alpha1.ApiKey
	if err := c.Get(context.Background(), types.NamespacedName{Name: "k1"}, &key); err == nil {
		t.Error("ApiKey should not exist after a failed issuance")
	}
}

// TestApiKeyHandler_IssueWithoutARouter reports the router being unconfigured
// as unavailable rather than as a client error.
func TestApiKeyHandler_IssueWithoutARouter(t *testing.T) {
	c := fake.NewClientBuilder().WithScheme(newApiKeyScheme(t)).
		WithObjects(modelRule("team-a", "Qwen/Qwen3-8B")).Build()
	h := NewApiKeyHandler(c, apiKeyTestNS)
	h.newGateway = func(context.Context) (keyIssuer, error) { return nil, tokenfactory.ErrRouterNotConfigured }
	mux := http.NewServeMux()
	h.Register(mux)

	if w := doJSON(t, mux, "POST", "/api/v1/api-keys", issueBody("k1", "team-a")); w.Code != http.StatusServiceUnavailable {
		t.Fatalf("issue: expected 503, got %d: %s", w.Code, w.Body.String())
	}
}

func TestApiKeyHandler_IssueGatewayFailure(t *testing.T) {
	gw := &fakeIssuer{genErr: errors.New("proxy exploded")}
	mux, _ := apiKeyMux(t, gw, modelRule("team-a", "Qwen/Qwen3-8B"))

	if w := doJSON(t, mux, "POST", "/api/v1/api-keys", issueBody("k1", "team-a")); w.Code != http.StatusBadGateway {
		t.Fatalf("issue: expected 502, got %d: %s", w.Code, w.Body.String())
	}
}

// TestApiKeyHandler_RevokeAndRegroup: revoking is the supported mutation;
// moving a key to another group is not, because the credential is already
// bound to the group at the gateway.
func TestApiKeyHandler_RevokeAndRegroup(t *testing.T) {
	gw := &fakeIssuer{}
	mux, c := apiKeyMux(t, gw, modelRule("team-a", "Qwen/Qwen3-8B"))
	if w := doJSON(t, mux, "POST", "/api/v1/api-keys", issueBody("k1", "team-a")); w.Code != http.StatusCreated {
		t.Fatalf("issue: got %d: %s", w.Code, w.Body.String())
	}

	revoke := map[string]any{"spec": map[string]any{"revoked": true}}
	if w := doJSON(t, mux, "PATCH", "/api/v1/api-keys/k1", revoke); w.Code != http.StatusOK {
		t.Fatalf("revoke: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	var key aiplatformv1alpha1.ApiKey
	if err := c.Get(context.Background(), types.NamespacedName{Name: "k1"}, &key); err != nil {
		t.Fatal(err)
	}
	if !key.Spec.Revoked {
		t.Error("spec.revoked: got false want true")
	}

	regroup := map[string]any{"spec": map[string]any{"groupRef": "team-b"}}
	if w := doJSON(t, mux, "PATCH", "/api/v1/api-keys/k1", regroup); w.Code != http.StatusUnprocessableEntity {
		t.Fatalf("regroup: expected 422, got %d: %s", w.Code, w.Body.String())
	}
}

// TestApiKeyHandler_DeleteLeavesTheSecretToTheController: the hash is how the
// controller finds the credential to withdraw, so deleting it here would
// strand a live key at the gateway.
func TestApiKeyHandler_DeleteLeavesTheSecretToTheController(t *testing.T) {
	gw := &fakeIssuer{}
	mux, c := apiKeyMux(t, gw, modelRule("team-a", "Qwen/Qwen3-8B"))
	if w := doJSON(t, mux, "POST", "/api/v1/api-keys", issueBody("k1", "team-a")); w.Code != http.StatusCreated {
		t.Fatalf("issue: got %d: %s", w.Code, w.Body.String())
	}

	if w := doJSON(t, mux, "DELETE", "/api/v1/api-keys/k1", nil); w.Code != http.StatusNoContent {
		t.Fatalf("delete: expected 204, got %d: %s", w.Code, w.Body.String())
	}
	var secret corev1.Secret
	if err := c.Get(context.Background(), types.NamespacedName{Namespace: apiKeyTestNS, Name: "k1-token"}, &secret); err != nil {
		t.Fatalf("hash secret should survive until the controller finalizes: %v", err)
	}
	if w := doJSON(t, mux, "DELETE", "/api/v1/api-keys/missing", nil); w.Code != http.StatusNotFound {
		t.Fatalf("delete missing: expected 404, got %d", w.Code)
	}
}

func TestApiKeyHandler_ListAndGet(t *testing.T) {
	gw := &fakeIssuer{}
	mux, _ := apiKeyMux(t, gw, modelRule("team-a", "Qwen/Qwen3-8B"))
	if w := doJSON(t, mux, "POST", "/api/v1/api-keys", issueBody("k1", "team-a")); w.Code != http.StatusCreated {
		t.Fatalf("issue: got %d: %s", w.Code, w.Body.String())
	}

	if w := doJSON(t, mux, "GET", "/api/v1/api-keys", nil); w.Code != http.StatusOK {
		t.Fatalf("list: expected 200, got %d", w.Code)
	}
	if w := doJSON(t, mux, "GET", "/api/v1/api-keys/k1", nil); w.Code != http.StatusOK {
		t.Fatalf("get: expected 200, got %d", w.Code)
	}
	if w := doJSON(t, mux, "GET", "/api/v1/api-keys/missing", nil); w.Code != http.StatusNotFound {
		t.Fatalf("get missing: expected 404, got %d", w.Code)
	}
}
