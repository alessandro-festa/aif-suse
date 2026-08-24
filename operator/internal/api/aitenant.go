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

// aif-operator/internal/api/aitenant.go
package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
	"github.com/SUSE/aif-operator/internal/tokenfactory"
	"k8s.io/apimachinery/pkg/api/errors"
	"sigs.k8s.io/controller-runtime/pkg/client"
)

const aiTenantFieldOwner = "aif-operator-api"

// +kubebuilder:rbac:groups=ai-factory.suse.com,resources=aitenants,verbs=get;list;watch;create;update;patch;delete

// AITenantHandler serves AITenant CRUD endpoints. A tenant is the single
// object the Tenants UI works with; its controller fans it out into the
// TokenFactoryDeployment / Group / ModelAccessRule / TokenQuotaPolicy CRs that
// the browser used to create one by one.
type AITenantHandler struct {
	client client.Client
}

// NewAITenantHandler constructs an AITenantHandler.
func NewAITenantHandler(c client.Client) *AITenantHandler {
	return &AITenantHandler{client: c}
}

// Register wires the handler's routes onto the mux.
func (h *AITenantHandler) Register(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/v1/tenants", h.listTenants)
	mux.HandleFunc("POST /api/v1/tenants", h.createTenant)
	mux.HandleFunc("GET /api/v1/tenants/{name}", h.getTenant)
	mux.HandleFunc("PATCH /api/v1/tenants/{name}", h.updateTenant)
	mux.HandleFunc("DELETE /api/v1/tenants/{name}", h.deleteTenant)
}

func (h *AITenantHandler) listTenants(w http.ResponseWriter, r *http.Request) {
	var list aiplatformv1alpha1.AITenantList
	if err := h.client.List(r.Context(), &list); err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	for i := range list.Items {
		list.Items[i].ManagedFields = nil
	}
	writeJSON(w, http.StatusOK, &list)
}

type aiTenantBody struct {
	Metadata struct {
		Name string `json:"name"`
	} `json:"metadata"`
	Spec aiplatformv1alpha1.AITenantSpec `json:"spec"`
}

func decodeAITenantBody(r *http.Request, w http.ResponseWriter) (*aiTenantBody, bool) {
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	if ct := r.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
		writeError(w, http.StatusUnsupportedMediaType, fmt.Errorf("%w: Content-Type must be application/json", ErrInvalidInput))
		return nil, false
	}
	var body aiTenantBody
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, fmt.Errorf("%w: %v", ErrInvalidInput, err))
		return nil, false
	}
	return &body, true
}

// newTenant assembles the CR and rejects a spec the controller would refuse to
// fan out, so the caller hears about it instead of finding an InvalidSpec
// condition later.
func newTenant(name string, spec aiplatformv1alpha1.AITenantSpec, w http.ResponseWriter) (*aiplatformv1alpha1.AITenant, bool) {
	t := &aiplatformv1alpha1.AITenant{}
	t.APIVersion = "ai-factory.suse.com/v1alpha1"
	t.Kind = "AITenant"
	t.Name = name
	t.Spec = spec
	if err := tokenfactory.ValidateTenant(t); err != nil {
		writeError(w, http.StatusUnprocessableEntity, fmt.Errorf("%w: %v", ErrInvalidInput, err))
		return nil, false
	}
	return t, true
}

func (h *AITenantHandler) createTenant(w http.ResponseWriter, r *http.Request) {
	body, ok := decodeAITenantBody(r, w)
	if !ok {
		return
	}
	if body.Metadata.Name == "" {
		writeError(w, http.StatusBadRequest, fmt.Errorf("%w: metadata.name is required", ErrInvalidInput))
		return
	}

	t, ok := newTenant(body.Metadata.Name, body.Spec, w)
	if !ok {
		return
	}

	if err := h.client.Create(r.Context(), t); err != nil {
		if errors.IsAlreadyExists(err) {
			writeError(w, http.StatusConflict, fmt.Errorf("%w: tenant %q already exists", ErrConflict, t.Name))
			return
		}
		if errors.IsInvalid(err) {
			writeError(w, http.StatusUnprocessableEntity, fmt.Errorf("%w: %v", ErrInvalidInput, err))
			return
		}
		writeError(w, http.StatusInternalServerError, err)
		return
	}

	t.ManagedFields = nil
	writeJSON(w, http.StatusCreated, t)
}

func (h *AITenantHandler) getTenant(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	var t aiplatformv1alpha1.AITenant
	if err := h.client.Get(r.Context(), client.ObjectKey{Name: name}, &t); err != nil {
		if errors.IsNotFound(err) {
			writeError(w, http.StatusNotFound, fmt.Errorf("%w: tenant %q not found", ErrNotFound, name))
			return
		}
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	t.ManagedFields = nil
	writeJSON(w, http.StatusOK, &t)
}

func (h *AITenantHandler) updateTenant(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	body, ok := decodeAITenantBody(r, w)
	if !ok {
		return
	}

	t, ok := newTenant(name, body.Spec, w)
	if !ok {
		return
	}

	if err := h.client.Patch(r.Context(), t, client.Apply, client.ForceOwnership, client.FieldOwner(aiTenantFieldOwner)); err != nil {
		if errors.IsInvalid(err) {
			writeError(w, http.StatusUnprocessableEntity, fmt.Errorf("%w: %v", ErrInvalidInput, err))
			return
		}
		writeError(w, http.StatusInternalServerError, err)
		return
	}

	t.ManagedFields = nil
	writeJSON(w, http.StatusOK, t)
}

// deleteTenant removes the tenant only. Its deployments and access rules carry
// owner references and are garbage-collected; the Groups and TokenQuotaPolicies
// it shares with other tenants are deliberately left behind.
func (h *AITenantHandler) deleteTenant(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	t := &aiplatformv1alpha1.AITenant{}
	t.Name = name
	if err := h.client.Delete(r.Context(), t); err != nil {
		if errors.IsNotFound(err) {
			writeError(w, http.StatusNotFound, fmt.Errorf("%w: tenant %q not found", ErrNotFound, name))
			return
		}
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// Compile-time guard.
var _ Handler = (*AITenantHandler)(nil)
