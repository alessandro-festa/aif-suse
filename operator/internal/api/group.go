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

// aif-operator/internal/api/group.go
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

const groupFieldOwner = "aif-operator-api"

// +kubebuilder:rbac:groups=ai-factory.suse.com,resources=groups,verbs=get;list;watch;create;update;patch;delete

// GroupHandler serves Group CRUD endpoints (Token Factory masterplan §6).
// Cluster-scoped, like Blueprint — Group is admin/global config, not tied to
// a target namespace/cluster the way TokenFactoryDeployment is.
type GroupHandler struct {
	client client.Client
}

// NewGroupHandler constructs a GroupHandler.
func NewGroupHandler(c client.Client) *GroupHandler {
	return &GroupHandler{client: c}
}

// Register wires the handler's routes onto the mux.
func (h *GroupHandler) Register(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/v1/groups", h.listGroups)
	mux.HandleFunc("POST /api/v1/groups", h.createGroup)
	mux.HandleFunc("GET /api/v1/groups/{name}", h.getGroup)
	mux.HandleFunc("PATCH /api/v1/groups/{name}", h.updateGroup)
	mux.HandleFunc("DELETE /api/v1/groups/{name}", h.deleteGroup)
}

func (h *GroupHandler) listGroups(w http.ResponseWriter, r *http.Request) {
	var list aiplatformv1alpha1.GroupList
	if err := h.client.List(r.Context(), &list); err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	for i := range list.Items {
		list.Items[i].ManagedFields = nil
	}
	writeJSON(w, http.StatusOK, &list)
}

type groupBody struct {
	Metadata struct {
		Name string `json:"name"`
	} `json:"metadata"`
	Spec aiplatformv1alpha1.GroupSpec `json:"spec"`
}

func decodeGroupBody(r *http.Request, w http.ResponseWriter) (*groupBody, bool) {
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	if ct := r.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
		writeError(w, http.StatusUnsupportedMediaType, fmt.Errorf("%w: Content-Type must be application/json", ErrInvalidInput))
		return nil, false
	}
	var body groupBody
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, fmt.Errorf("%w: %v", ErrInvalidInput, err))
		return nil, false
	}
	return &body, true
}

func (h *GroupHandler) createGroup(w http.ResponseWriter, r *http.Request) {
	body, ok := decodeGroupBody(r, w)
	if !ok {
		return
	}
	if body.Metadata.Name == "" {
		writeError(w, http.StatusBadRequest, fmt.Errorf("%w: metadata.name is required", ErrInvalidInput))
		return
	}

	g := &aiplatformv1alpha1.Group{}
	g.APIVersion = "ai-factory.suse.com/v1alpha1"
	g.Kind = "Group"
	g.Name = body.Metadata.Name
	g.Spec = body.Spec

	if err := h.client.Create(r.Context(), g); err != nil {
		if errors.IsAlreadyExists(err) {
			writeError(w, http.StatusConflict, fmt.Errorf("%w: group %q already exists", ErrConflict, g.Name))
			return
		}
		if errors.IsInvalid(err) {
			writeError(w, http.StatusUnprocessableEntity, fmt.Errorf("%w: %v", ErrInvalidInput, err))
			return
		}
		writeError(w, http.StatusInternalServerError, err)
		return
	}

	g.ManagedFields = nil
	writeJSON(w, http.StatusCreated, g)
}

func (h *GroupHandler) getGroup(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	var g aiplatformv1alpha1.Group
	if err := h.client.Get(r.Context(), client.ObjectKey{Name: name}, &g); err != nil {
		if errors.IsNotFound(err) {
			writeError(w, http.StatusNotFound, fmt.Errorf("%w: group %q not found", ErrNotFound, name))
			return
		}
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	g.ManagedFields = nil
	writeJSON(w, http.StatusOK, &g)
}

func (h *GroupHandler) updateGroup(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	body, ok := decodeGroupBody(r, w)
	if !ok {
		return
	}

	g := &aiplatformv1alpha1.Group{}
	g.APIVersion = "ai-factory.suse.com/v1alpha1"
	g.Kind = "Group"
	g.Name = name
	g.Spec = body.Spec

	if err := h.client.Patch(r.Context(), g, client.Apply, client.ForceOwnership, client.FieldOwner(groupFieldOwner)); err != nil {
		if errors.IsInvalid(err) {
			writeError(w, http.StatusUnprocessableEntity, fmt.Errorf("%w: %v", ErrInvalidInput, err))
			return
		}
		writeError(w, http.StatusInternalServerError, err)
		return
	}

	g.ManagedFields = nil
	writeJSON(w, http.StatusOK, g)
}

func (h *GroupHandler) deleteGroup(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	g := &aiplatformv1alpha1.Group{}
	g.Name = name
	if err := h.client.Delete(r.Context(), g); err != nil {
		if errors.IsNotFound(err) {
			writeError(w, http.StatusNotFound, fmt.Errorf("%w: group %q not found", ErrNotFound, name))
			return
		}
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// Compile-time guard.
var _ Handler = (*GroupHandler)(nil)
