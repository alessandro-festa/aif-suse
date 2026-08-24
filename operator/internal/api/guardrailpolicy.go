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

// aif-operator/internal/api/guardrailpolicy.go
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

const guardrailPolicyFieldOwner = "aif-operator-api"

// +kubebuilder:rbac:groups=ai-factory.suse.com,resources=guardrailpolicies,verbs=get;list;watch;create;update;patch;delete

// GuardrailPolicyHandler serves GuardrailPolicy CRUD endpoints (Token
// Factory masterplan §6/D4). Cluster-scoped, like Group. Placeholder only —
// no enforcement engine exists; this is pure config CRUD.
type GuardrailPolicyHandler struct {
	client client.Client
}

// NewGuardrailPolicyHandler constructs a GuardrailPolicyHandler.
func NewGuardrailPolicyHandler(c client.Client) *GuardrailPolicyHandler {
	return &GuardrailPolicyHandler{client: c}
}

// Register wires the handler's routes onto the mux.
func (h *GuardrailPolicyHandler) Register(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/v1/guardrail-policies", h.listGuardrailPolicies)
	mux.HandleFunc("POST /api/v1/guardrail-policies", h.createGuardrailPolicy)
	mux.HandleFunc("GET /api/v1/guardrail-policies/{name}", h.getGuardrailPolicy)
	mux.HandleFunc("PATCH /api/v1/guardrail-policies/{name}", h.updateGuardrailPolicy)
	mux.HandleFunc("DELETE /api/v1/guardrail-policies/{name}", h.deleteGuardrailPolicy)
}

func (h *GuardrailPolicyHandler) listGuardrailPolicies(w http.ResponseWriter, r *http.Request) {
	var list aiplatformv1alpha1.GuardrailPolicyList
	if err := h.client.List(r.Context(), &list); err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	for i := range list.Items {
		list.Items[i].ManagedFields = nil
	}
	writeJSON(w, http.StatusOK, &list)
}

type guardrailPolicyBody struct {
	Metadata struct {
		Name string `json:"name"`
	} `json:"metadata"`
	Spec aiplatformv1alpha1.GuardrailPolicySpec `json:"spec"`
}

func decodeGuardrailPolicyBody(r *http.Request, w http.ResponseWriter) (*guardrailPolicyBody, bool) {
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	if ct := r.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
		writeError(w, http.StatusUnsupportedMediaType, fmt.Errorf("%w: Content-Type must be application/json", ErrInvalidInput))
		return nil, false
	}
	var body guardrailPolicyBody
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, fmt.Errorf("%w: %v", ErrInvalidInput, err))
		return nil, false
	}
	return &body, true
}

func (h *GuardrailPolicyHandler) createGuardrailPolicy(w http.ResponseWriter, r *http.Request) {
	body, ok := decodeGuardrailPolicyBody(r, w)
	if !ok {
		return
	}
	if body.Metadata.Name == "" {
		writeError(w, http.StatusBadRequest, fmt.Errorf("%w: metadata.name is required", ErrInvalidInput))
		return
	}

	gp := &aiplatformv1alpha1.GuardrailPolicy{}
	gp.APIVersion = "ai-factory.suse.com/v1alpha1"
	gp.Kind = "GuardrailPolicy"
	gp.Name = body.Metadata.Name
	gp.Spec = body.Spec

	if err := h.client.Create(r.Context(), gp); err != nil {
		if errors.IsAlreadyExists(err) {
			writeError(w, http.StatusConflict, fmt.Errorf("%w: guardrail policy %q already exists", ErrConflict, gp.Name))
			return
		}
		if errors.IsInvalid(err) {
			writeError(w, http.StatusUnprocessableEntity, fmt.Errorf("%w: %v", ErrInvalidInput, err))
			return
		}
		writeError(w, http.StatusInternalServerError, err)
		return
	}

	gp.ManagedFields = nil
	writeJSON(w, http.StatusCreated, gp)
}

func (h *GuardrailPolicyHandler) getGuardrailPolicy(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	var gp aiplatformv1alpha1.GuardrailPolicy
	if err := h.client.Get(r.Context(), client.ObjectKey{Name: name}, &gp); err != nil {
		if errors.IsNotFound(err) {
			writeError(w, http.StatusNotFound, fmt.Errorf("%w: guardrail policy %q not found", ErrNotFound, name))
			return
		}
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	gp.ManagedFields = nil
	writeJSON(w, http.StatusOK, &gp)
}

func (h *GuardrailPolicyHandler) updateGuardrailPolicy(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	body, ok := decodeGuardrailPolicyBody(r, w)
	if !ok {
		return
	}

	gp := &aiplatformv1alpha1.GuardrailPolicy{}
	gp.APIVersion = "ai-factory.suse.com/v1alpha1"
	gp.Kind = "GuardrailPolicy"
	gp.Name = name
	gp.Spec = body.Spec

	if err := h.client.Patch(r.Context(), gp, client.Apply, client.ForceOwnership, client.FieldOwner(guardrailPolicyFieldOwner)); err != nil {
		if errors.IsInvalid(err) {
			writeError(w, http.StatusUnprocessableEntity, fmt.Errorf("%w: %v", ErrInvalidInput, err))
			return
		}
		writeError(w, http.StatusInternalServerError, err)
		return
	}

	gp.ManagedFields = nil
	writeJSON(w, http.StatusOK, gp)
}

func (h *GuardrailPolicyHandler) deleteGuardrailPolicy(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	gp := &aiplatformv1alpha1.GuardrailPolicy{}
	gp.Name = name
	if err := h.client.Delete(r.Context(), gp); err != nil {
		if errors.IsNotFound(err) {
			writeError(w, http.StatusNotFound, fmt.Errorf("%w: guardrail policy %q not found", ErrNotFound, name))
			return
		}
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// Compile-time guard.
var _ Handler = (*GuardrailPolicyHandler)(nil)
