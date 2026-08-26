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
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"
)

func tenantBody(name string, models []any, rules []any) map[string]any {
	return map[string]any{
		"metadata": map[string]any{"name": name},
		"spec": map[string]any{
			"displayName": "Acme",
			"placement":   map[string]any{"targetClusters": []string{"local"}},
			"models":      models,
			"rules":       rules,
		},
	}
}

func TestAITenantHandler_CRUD(t *testing.T) {
	c := fake.NewClientBuilder().WithScheme(newTokenFactoryScheme(t)).Build()
	mux := http.NewServeMux()
	NewAITenantHandler(c).Register(mux)

	create := tenantBody("acme", []any{map[string]any{"modelId": "Qwen/Qwen3-8B", "engineVersion": "0.7.1"}}, nil)

	if w := doJSON(t, mux, "POST", "/api/v1/tenants", create); w.Code != http.StatusCreated {
		t.Fatalf("create: expected 201, got %d: %s", w.Code, w.Body.String())
	}
	if w := doJSON(t, mux, "POST", "/api/v1/tenants", create); w.Code != http.StatusConflict {
		t.Fatalf("duplicate create: expected 409, got %d: %s", w.Code, w.Body.String())
	}
	if w := doJSON(t, mux, "GET", "/api/v1/tenants", nil); w.Code != http.StatusOK {
		t.Fatalf("list: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	if w := doJSON(t, mux, "GET", "/api/v1/tenants/acme", nil); w.Code != http.StatusOK {
		t.Fatalf("get: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	if w := doJSON(t, mux, "GET", "/api/v1/tenants/nope", nil); w.Code != http.StatusNotFound {
		t.Fatalf("get missing: expected 404, got %d", w.Code)
	}

	update := tenantBody("acme", []any{
		map[string]any{"modelId": "Qwen/Qwen3-8B", "engineVersion": "0.7.1"},
		map[string]any{"modelId": "meta-llama/Llama-3.1-70B", "engineVersion": "0.7.1"},
	}, nil)
	w := doJSON(t, mux, "PATCH", "/api/v1/tenants/acme", update)
	if w.Code != http.StatusOK {
		t.Fatalf("update: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	var updated aiplatformv1alpha1.AITenant
	if err := json.Unmarshal(w.Body.Bytes(), &updated); err != nil {
		t.Fatal(err)
	}
	if len(updated.Spec.Models) != 2 {
		t.Errorf("update: got %d models want 2", len(updated.Spec.Models))
	}

	if w := doJSON(t, mux, "DELETE", "/api/v1/tenants/acme", nil); w.Code != http.StatusNoContent {
		t.Fatalf("delete: expected 204, got %d: %s", w.Code, w.Body.String())
	}
	if w := doJSON(t, mux, "DELETE", "/api/v1/tenants/acme", nil); w.Code != http.StatusNotFound {
		t.Fatalf("delete missing: expected 404, got %d", w.Code)
	}
}

// TestAITenantHandler_RejectsSpecTheControllerWouldRefuse: the caller hears
// about a malformed fan-out now, rather than finding an InvalidSpec condition
// on the CR later.
func TestAITenantHandler_RejectsSpecTheControllerWouldRefuse(t *testing.T) {
	c := fake.NewClientBuilder().WithScheme(newTokenFactoryScheme(t)).Build()
	mux := http.NewServeMux()
	NewAITenantHandler(c).Register(mux)

	cases := map[string]map[string]any{
		"a rule granting a model the tenant does not serve": tenantBody("acme",
			[]any{map[string]any{"modelId": "m1", "engineVersion": "0.7.1"}},
			[]any{map[string]any{"groupRef": "team-a", "modelIds": []string{"m2"}}}),
		"the same model twice": tenantBody("acme",
			[]any{map[string]any{"modelId": "m1", "engineVersion": "0.7.1"}, map[string]any{"modelId": "m1", "engineVersion": "0.7.1"}}, nil),
	}
	for name, body := range cases {
		t.Run(name, func(t *testing.T) {
			if w := doJSON(t, mux, "POST", "/api/v1/tenants", body); w.Code != http.StatusUnprocessableEntity {
				t.Fatalf("create: expected 422, got %d: %s", w.Code, w.Body.String())
			}
		})
	}

	// The same guard has to hold on update, or an existing tenant can be
	// edited into a state the controller refuses to apply.
	if w := doJSON(t, mux, "POST", "/api/v1/tenants",
		tenantBody("acme", []any{map[string]any{"modelId": "m1", "engineVersion": "0.7.1"}}, nil)); w.Code != http.StatusCreated {
		t.Fatalf("create: expected 201, got %d: %s", w.Code, w.Body.String())
	}
	bad := tenantBody("acme", []any{map[string]any{"modelId": "m1", "engineVersion": "0.7.1"}},
		[]any{map[string]any{"groupRef": "team-a", "modelIds": []string{"m2"}}})
	if w := doJSON(t, mux, "PATCH", "/api/v1/tenants/acme", bad); w.Code != http.StatusUnprocessableEntity {
		t.Fatalf("update: expected 422, got %d: %s", w.Code, w.Body.String())
	}
}

func TestAITenantHandler_BadRequests(t *testing.T) {
	c := fake.NewClientBuilder().WithScheme(newTokenFactoryScheme(t)).Build()
	mux := http.NewServeMux()
	NewAITenantHandler(c).Register(mux)

	if w := doJSON(t, mux, "POST", "/api/v1/tenants",
		map[string]any{"spec": map[string]any{}}); w.Code != http.StatusBadRequest {
		t.Errorf("nameless create: expected 400, got %d: %s", w.Code, w.Body.String())
	}

	req := httptest.NewRequest("POST", "/api/v1/tenants", strings.NewReader("name=acme"))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, req)
	if w.Code != http.StatusUnsupportedMediaType {
		t.Errorf("form-encoded create: expected 415, got %d", w.Code)
	}

	req = httptest.NewRequest("POST", "/api/v1/tenants", strings.NewReader("{"))
	req.Header.Set("Content-Type", "application/json")
	w = httptest.NewRecorder()
	mux.ServeHTTP(w, req)
	if w.Code != http.StatusBadRequest {
		t.Errorf("malformed JSON: expected 400, got %d", w.Code)
	}
}
