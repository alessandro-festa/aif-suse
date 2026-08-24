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

// aif-operator/internal/api/tokenquotapolicy.go
package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
	"k8s.io/apimachinery/pkg/api/errors"
	"sigs.k8s.io/controller-runtime/pkg/client"
)

const tokenQuotaPolicyFieldOwner = "aif-operator-api"

// +kubebuilder:rbac:groups=ai-factory.suse.com,resources=tokenquotapolicies,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups=ai-factory.suse.com,resources=tokenquotapolicies/status,verbs=get;update;patch

// TokenQuotaPolicyHandler serves TokenQuotaPolicy CRUD endpoints (Token
// Factory masterplan §6). Cluster-scoped, like Group. Status (usage/phase)
// is left untouched by this handler — it belongs to the quota reconciler
// (Phase 5), not yet built.
type TokenQuotaPolicyHandler struct {
	client client.Client
}

// NewTokenQuotaPolicyHandler constructs a TokenQuotaPolicyHandler.
func NewTokenQuotaPolicyHandler(c client.Client) *TokenQuotaPolicyHandler {
	return &TokenQuotaPolicyHandler{client: c}
}

// Register wires the handler's routes onto the mux.
func (h *TokenQuotaPolicyHandler) Register(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/v1/token-quota-policies", h.listTokenQuotaPolicies)
	mux.HandleFunc("POST /api/v1/token-quota-policies", h.createTokenQuotaPolicy)
	mux.HandleFunc("GET /api/v1/token-quota-policies/{name}", h.getTokenQuotaPolicy)
	mux.HandleFunc("PATCH /api/v1/token-quota-policies/{name}", h.updateTokenQuotaPolicy)
	mux.HandleFunc("DELETE /api/v1/token-quota-policies/{name}", h.deleteTokenQuotaPolicy)
}

func (h *TokenQuotaPolicyHandler) listTokenQuotaPolicies(w http.ResponseWriter, r *http.Request) {
	var list aiplatformv1alpha1.TokenQuotaPolicyList
	if err := h.client.List(r.Context(), &list); err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	for i := range list.Items {
		list.Items[i].ManagedFields = nil
	}
	writeJSON(w, http.StatusOK, &list)
}

type tokenQuotaPolicyBody struct {
	Metadata struct {
		Name string `json:"name"`
	} `json:"metadata"`
	Spec aiplatformv1alpha1.TokenQuotaPolicySpec `json:"spec"`
}

func decodeTokenQuotaPolicyBody(r *http.Request, w http.ResponseWriter) (*tokenQuotaPolicyBody, bool) {
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	if ct := r.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
		writeError(w, http.StatusUnsupportedMediaType, fmt.Errorf("%w: Content-Type must be application/json", ErrInvalidInput))
		return nil, false
	}
	var body tokenQuotaPolicyBody
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, fmt.Errorf("%w: %v", ErrInvalidInput, err))
		return nil, false
	}
	return &body, true
}

func (h *TokenQuotaPolicyHandler) createTokenQuotaPolicy(w http.ResponseWriter, r *http.Request) {
	body, ok := decodeTokenQuotaPolicyBody(r, w)
	if !ok {
		return
	}
	if body.Metadata.Name == "" {
		writeError(w, http.StatusBadRequest, fmt.Errorf("%w: metadata.name is required", ErrInvalidInput))
		return
	}

	tqp := &aiplatformv1alpha1.TokenQuotaPolicy{}
	tqp.APIVersion = "ai-factory.suse.com/v1alpha1"
	tqp.Kind = "TokenQuotaPolicy"
	tqp.Name = body.Metadata.Name
	tqp.Spec = body.Spec

	if err := h.client.Create(r.Context(), tqp); err != nil {
		if errors.IsAlreadyExists(err) {
			writeError(w, http.StatusConflict, fmt.Errorf("%w: token quota policy %q already exists", ErrConflict, tqp.Name))
			return
		}
		if errors.IsInvalid(err) {
			writeError(w, http.StatusUnprocessableEntity, fmt.Errorf("%w: %v", ErrInvalidInput, err))
			return
		}
		writeError(w, http.StatusInternalServerError, err)
		return
	}

	tqp.ManagedFields = nil
	writeJSON(w, http.StatusCreated, tqp)
}

func (h *TokenQuotaPolicyHandler) getTokenQuotaPolicy(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	var tqp aiplatformv1alpha1.TokenQuotaPolicy
	if err := h.client.Get(r.Context(), client.ObjectKey{Name: name}, &tqp); err != nil {
		if errors.IsNotFound(err) {
			writeError(w, http.StatusNotFound, fmt.Errorf("%w: token quota policy %q not found", ErrNotFound, name))
			return
		}
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	tqp.ManagedFields = nil
	writeJSON(w, http.StatusOK, &tqp)
}

func (h *TokenQuotaPolicyHandler) updateTokenQuotaPolicy(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	body, ok := decodeTokenQuotaPolicyBody(r, w)
	if !ok {
		return
	}

	tqp := &aiplatformv1alpha1.TokenQuotaPolicy{}
	tqp.APIVersion = "ai-factory.suse.com/v1alpha1"
	tqp.Kind = "TokenQuotaPolicy"
	tqp.Name = name
	tqp.Spec = body.Spec

	if err := h.client.Patch(r.Context(), tqp, client.Apply, client.ForceOwnership, client.FieldOwner(tokenQuotaPolicyFieldOwner)); err != nil {
		if errors.IsInvalid(err) {
			writeError(w, http.StatusUnprocessableEntity, fmt.Errorf("%w: %v", ErrInvalidInput, err))
			return
		}
		writeError(w, http.StatusInternalServerError, err)
		return
	}

	tqp.ManagedFields = nil
	writeJSON(w, http.StatusOK, tqp)
}

func (h *TokenQuotaPolicyHandler) deleteTokenQuotaPolicy(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	tqp := &aiplatformv1alpha1.TokenQuotaPolicy{}
	tqp.Name = name
	if err := h.client.Delete(r.Context(), tqp); err != nil {
		if errors.IsNotFound(err) {
			writeError(w, http.StatusNotFound, fmt.Errorf("%w: token quota policy %q not found", ErrNotFound, name))
			return
		}
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// Compile-time guard.
var _ Handler = (*TokenQuotaPolicyHandler)(nil)
