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

// aif-operator/internal/api/modelaccessrule.go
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

const modelAccessRuleFieldOwner = "aif-operator-api"

// +kubebuilder:rbac:groups=ai-factory.suse.com,resources=modelaccessrules,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups=ai-factory.suse.com,resources=modelaccessrules/status,verbs=get;update;patch

// ModelAccessRuleHandler serves ModelAccessRule CRUD endpoints (Token Factory
// masterplan §6). Cluster-scoped, like Group.
type ModelAccessRuleHandler struct {
	client client.Client
}

// NewModelAccessRuleHandler constructs a ModelAccessRuleHandler.
func NewModelAccessRuleHandler(c client.Client) *ModelAccessRuleHandler {
	return &ModelAccessRuleHandler{client: c}
}

// Register wires the handler's routes onto the mux.
func (h *ModelAccessRuleHandler) Register(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/v1/model-access-rules", h.listModelAccessRules)
	mux.HandleFunc("POST /api/v1/model-access-rules", h.createModelAccessRule)
	mux.HandleFunc("GET /api/v1/model-access-rules/{name}", h.getModelAccessRule)
	mux.HandleFunc("PATCH /api/v1/model-access-rules/{name}", h.updateModelAccessRule)
	mux.HandleFunc("DELETE /api/v1/model-access-rules/{name}", h.deleteModelAccessRule)
}

func (h *ModelAccessRuleHandler) listModelAccessRules(w http.ResponseWriter, r *http.Request) {
	var list aiplatformv1alpha1.ModelAccessRuleList
	if err := h.client.List(r.Context(), &list); err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	for i := range list.Items {
		list.Items[i].ManagedFields = nil
	}
	writeJSON(w, http.StatusOK, &list)
}

type modelAccessRuleBody struct {
	Metadata struct {
		Name string `json:"name"`
	} `json:"metadata"`
	Spec aiplatformv1alpha1.ModelAccessRuleSpec `json:"spec"`
}

func decodeModelAccessRuleBody(r *http.Request, w http.ResponseWriter) (*modelAccessRuleBody, bool) {
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	if ct := r.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
		writeError(w, http.StatusUnsupportedMediaType, fmt.Errorf("%w: Content-Type must be application/json", ErrInvalidInput))
		return nil, false
	}
	var body modelAccessRuleBody
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, fmt.Errorf("%w: %v", ErrInvalidInput, err))
		return nil, false
	}
	return &body, true
}

func (h *ModelAccessRuleHandler) createModelAccessRule(w http.ResponseWriter, r *http.Request) {
	body, ok := decodeModelAccessRuleBody(r, w)
	if !ok {
		return
	}
	if body.Metadata.Name == "" {
		writeError(w, http.StatusBadRequest, fmt.Errorf("%w: metadata.name is required", ErrInvalidInput))
		return
	}

	mar := &aiplatformv1alpha1.ModelAccessRule{}
	mar.APIVersion = "ai-factory.suse.com/v1alpha1"
	mar.Kind = "ModelAccessRule"
	mar.Name = body.Metadata.Name
	mar.Spec = body.Spec

	if err := h.client.Create(r.Context(), mar); err != nil {
		if errors.IsAlreadyExists(err) {
			writeError(w, http.StatusConflict, fmt.Errorf("%w: model access rule %q already exists", ErrConflict, mar.Name))
			return
		}
		if errors.IsInvalid(err) {
			writeError(w, http.StatusUnprocessableEntity, fmt.Errorf("%w: %v", ErrInvalidInput, err))
			return
		}
		writeError(w, http.StatusInternalServerError, err)
		return
	}

	mar.ManagedFields = nil
	writeJSON(w, http.StatusCreated, mar)
}

func (h *ModelAccessRuleHandler) getModelAccessRule(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	var mar aiplatformv1alpha1.ModelAccessRule
	if err := h.client.Get(r.Context(), client.ObjectKey{Name: name}, &mar); err != nil {
		if errors.IsNotFound(err) {
			writeError(w, http.StatusNotFound, fmt.Errorf("%w: model access rule %q not found", ErrNotFound, name))
			return
		}
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	mar.ManagedFields = nil
	writeJSON(w, http.StatusOK, &mar)
}

func (h *ModelAccessRuleHandler) updateModelAccessRule(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	body, ok := decodeModelAccessRuleBody(r, w)
	if !ok {
		return
	}

	mar := &aiplatformv1alpha1.ModelAccessRule{}
	mar.APIVersion = "ai-factory.suse.com/v1alpha1"
	mar.Kind = "ModelAccessRule"
	mar.Name = name
	mar.Spec = body.Spec

	if err := h.client.Patch(r.Context(), mar, client.Apply, client.ForceOwnership, client.FieldOwner(modelAccessRuleFieldOwner)); err != nil {
		if errors.IsInvalid(err) {
			writeError(w, http.StatusUnprocessableEntity, fmt.Errorf("%w: %v", ErrInvalidInput, err))
			return
		}
		writeError(w, http.StatusInternalServerError, err)
		return
	}

	mar.ManagedFields = nil
	writeJSON(w, http.StatusOK, mar)
}

func (h *ModelAccessRuleHandler) deleteModelAccessRule(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	mar := &aiplatformv1alpha1.ModelAccessRule{}
	mar.Name = name
	if err := h.client.Delete(r.Context(), mar); err != nil {
		if errors.IsNotFound(err) {
			writeError(w, http.StatusNotFound, fmt.Errorf("%w: model access rule %q not found", ErrNotFound, name))
			return
		}
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// Compile-time guard.
var _ Handler = (*ModelAccessRuleHandler)(nil)
