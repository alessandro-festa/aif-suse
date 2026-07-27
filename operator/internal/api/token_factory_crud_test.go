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
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
	kruntime "k8s.io/apimachinery/pkg/runtime"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"
)

func newTokenFactoryScheme(t *testing.T) *kruntime.Scheme {
	t.Helper()
	s := kruntime.NewScheme()
	if err := aiplatformv1alpha1.AddToScheme(s); err != nil {
		t.Fatal(err)
	}
	return s
}

func doJSON(t *testing.T, h http.Handler, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var reader *bytes.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		reader = bytes.NewReader(b)
	} else {
		reader = bytes.NewReader(nil)
	}
	req := httptest.NewRequest(method, path, reader)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	return w
}

// TestGroupHandler_CRUD covers create/list/get/update/delete and the two
// error paths (conflict on duplicate create, not-found on missing get).
func TestGroupHandler_CRUD(t *testing.T) {
	c := fake.NewClientBuilder().WithScheme(newTokenFactoryScheme(t)).Build()
	mux := http.NewServeMux()
	NewGroupHandler(c).Register(mux)

	create := map[string]any{
		"metadata": map[string]any{"name": "ml-team"},
		"spec":     map[string]any{"displayName": "ML Team", "members": []string{"alice@example.com"}},
	}
	if w := doJSON(t, mux, "POST", "/api/v1/groups", create); w.Code != http.StatusCreated {
		t.Fatalf("create: expected 201, got %d: %s", w.Code, w.Body.String())
	}
	if w := doJSON(t, mux, "POST", "/api/v1/groups", create); w.Code != http.StatusConflict {
		t.Fatalf("duplicate create: expected 409, got %d: %s", w.Code, w.Body.String())
	}
	if w := doJSON(t, mux, "GET", "/api/v1/groups", nil); w.Code != http.StatusOK {
		t.Fatalf("list: expected 200, got %d", w.Code)
	}
	if w := doJSON(t, mux, "GET", "/api/v1/groups/ml-team", nil); w.Code != http.StatusOK {
		t.Fatalf("get: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	if w := doJSON(t, mux, "GET", "/api/v1/groups/nope", nil); w.Code != http.StatusNotFound {
		t.Fatalf("get missing: expected 404, got %d", w.Code)
	}

	update := map[string]any{
		"metadata": map[string]any{"name": "ml-team"},
		"spec":     map[string]any{"displayName": "ML Team", "members": []string{"alice@example.com", "bob@example.com"}},
	}
	w := doJSON(t, mux, "PATCH", "/api/v1/groups/ml-team", update)
	if w.Code != http.StatusOK {
		t.Fatalf("update: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	var got aiplatformv1alpha1.Group
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if len(got.Spec.Members) != 2 {
		t.Errorf("expected 2 members after update, got %d", len(got.Spec.Members))
	}

	if w := doJSON(t, mux, "DELETE", "/api/v1/groups/ml-team", nil); w.Code != http.StatusNoContent {
		t.Fatalf("delete: expected 204, got %d", w.Code)
	}
	if w := doJSON(t, mux, "GET", "/api/v1/groups/ml-team", nil); w.Code != http.StatusNotFound {
		t.Fatalf("get after delete: expected 404, got %d", w.Code)
	}
}

func TestModelAccessRuleHandler_CRUD(t *testing.T) {
	c := fake.NewClientBuilder().WithScheme(newTokenFactoryScheme(t)).Build()
	mux := http.NewServeMux()
	NewModelAccessRuleHandler(c).Register(mux)

	create := map[string]any{
		"metadata": map[string]any{"name": "ml-team-qwen"},
		"spec":     map[string]any{"groupRef": "ml-team", "modelIds": []string{"Qwen/Qwen3-4B"}},
	}
	if w := doJSON(t, mux, "POST", "/api/v1/model-access-rules", create); w.Code != http.StatusCreated {
		t.Fatalf("create: expected 201, got %d: %s", w.Code, w.Body.String())
	}
	if w := doJSON(t, mux, "GET", "/api/v1/model-access-rules/ml-team-qwen", nil); w.Code != http.StatusOK {
		t.Fatalf("get: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	if w := doJSON(t, mux, "DELETE", "/api/v1/model-access-rules/ml-team-qwen", nil); w.Code != http.StatusNoContent {
		t.Fatalf("delete: expected 204, got %d", w.Code)
	}
}

func TestTokenQuotaPolicyHandler_CRUD(t *testing.T) {
	c := fake.NewClientBuilder().WithScheme(newTokenFactoryScheme(t)).Build()
	mux := http.NewServeMux()
	NewTokenQuotaPolicyHandler(c).Register(mux)

	create := map[string]any{
		"metadata": map[string]any{"name": "ml-team-quota"},
		"spec":     map[string]any{"groupRef": "ml-team", "limitTokens": 3000000, "window": "weekly"},
	}
	if w := doJSON(t, mux, "POST", "/api/v1/token-quota-policies", create); w.Code != http.StatusCreated {
		t.Fatalf("create: expected 201, got %d: %s", w.Code, w.Body.String())
	}
	w := doJSON(t, mux, "GET", "/api/v1/token-quota-policies/ml-team-quota", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("get: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	var got aiplatformv1alpha1.TokenQuotaPolicy
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Spec.LimitTokens != 3000000 {
		t.Errorf("expected limitTokens 3000000, got %d", got.Spec.LimitTokens)
	}
}

func TestGuardrailPolicyHandler_CRUD(t *testing.T) {
	c := fake.NewClientBuilder().WithScheme(newTokenFactoryScheme(t)).Build()
	mux := http.NewServeMux()
	NewGuardrailPolicyHandler(c).Register(mux)

	create := map[string]any{
		"metadata": map[string]any{"name": "default-guardrail"},
		"spec":     map[string]any{"displayName": "Default", "enabled": true},
	}
	if w := doJSON(t, mux, "POST", "/api/v1/guardrail-policies", create); w.Code != http.StatusCreated {
		t.Fatalf("create: expected 201, got %d: %s", w.Code, w.Body.String())
	}
	if w := doJSON(t, mux, "GET", "/api/v1/guardrail-policies", nil); w.Code != http.StatusOK {
		t.Fatalf("list: expected 200, got %d", w.Code)
	}
	if w := doJSON(t, mux, "DELETE", "/api/v1/guardrail-policies/default-guardrail", nil); w.Code != http.StatusNoContent {
		t.Fatalf("delete: expected 204, got %d", w.Code)
	}
}
