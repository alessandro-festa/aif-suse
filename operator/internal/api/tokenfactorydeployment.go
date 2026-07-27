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

// aif-operator/internal/api/tokenfactorydeployment.go
package api

import (
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"strings"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/types"
	"sigs.k8s.io/controller-runtime/pkg/client"
)

const tokenFactoryDeploymentFieldOwner = "aif-operator-api"

// TokenFactoryDeploymentHandler serves TokenFactoryDeployment CRUD endpoints.
// Mirrors AIWorkloadHandler — see token-factory-masterplan §6.
type TokenFactoryDeploymentHandler struct {
	client client.Client
}

// NewTokenFactoryDeploymentHandler constructs a TokenFactoryDeploymentHandler.
func NewTokenFactoryDeploymentHandler(c client.Client) *TokenFactoryDeploymentHandler {
	return &TokenFactoryDeploymentHandler{client: c}
}

// Register wires the handler's routes onto the mux.
func (h *TokenFactoryDeploymentHandler) Register(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/v1/tokenfactory-deployments", h.listTokenFactoryDeployments)
	mux.HandleFunc("POST /api/v1/namespaces/{namespace}/tokenfactory-deployments", h.createTokenFactoryDeployment)
	mux.HandleFunc("PATCH /api/v1/namespaces/{namespace}/tokenfactory-deployments/{name}", h.updateTokenFactoryDeployment)
	mux.HandleFunc("DELETE /api/v1/namespaces/{namespace}/tokenfactory-deployments/{name}", h.deleteTokenFactoryDeployment)
}

func (h *TokenFactoryDeploymentHandler) listTokenFactoryDeployments(w http.ResponseWriter, r *http.Request) {
	var list aiplatformv1alpha1.TokenFactoryDeploymentList
	if err := h.client.List(r.Context(), &list); err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	for i := range list.Items {
		list.Items[i].ManagedFields = nil
	}
	writeJSON(w, http.StatusOK, &list)
}

type tokenFactoryDeploymentCreateBody struct {
	Metadata struct {
		Name string `json:"name"`
	} `json:"metadata"`
	Spec   aiplatformv1alpha1.TokenFactoryDeploymentSpec    `json:"spec"`
	Status *aiplatformv1alpha1.TokenFactoryDeploymentStatus `json:"status,omitempty"`
}

func (h *TokenFactoryDeploymentHandler) createTokenFactoryDeployment(w http.ResponseWriter, r *http.Request) {
	namespace := r.PathValue("namespace")
	if namespace == "" {
		writeError(w, http.StatusBadRequest, fmt.Errorf("%w: namespace is required", ErrInvalidInput))
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	if ct := r.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
		writeError(w, http.StatusUnsupportedMediaType, fmt.Errorf("%w: Content-Type must be application/json", ErrInvalidInput))
		return
	}

	var body tokenFactoryDeploymentCreateBody
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, fmt.Errorf("%w: %v", ErrInvalidInput, err))
		return
	}

	// Ensure the target namespace exists before creating the namespaced CR.
	ns := &corev1.Namespace{}
	ns.APIVersion = "v1"
	ns.Kind = "Namespace"
	ns.Name = namespace
	if err := h.client.Patch(
		r.Context(), ns, client.Apply,
		client.ForceOwnership,
		client.FieldOwner(tokenFactoryDeploymentFieldOwner),
	); err != nil {
		writeError(w, http.StatusInternalServerError, fmt.Errorf("failed to ensure namespace %q: %w", namespace, err))
		return
	}

	td := &aiplatformv1alpha1.TokenFactoryDeployment{}
	td.APIVersion = "ai-factory.suse.com/v1alpha1"
	td.Kind = "TokenFactoryDeployment"
	td.Name = body.Metadata.Name
	td.Namespace = namespace
	td.Spec = body.Spec

	if err := h.client.Create(r.Context(), td); err != nil {
		if errors.IsAlreadyExists(err) {
			writeError(w, http.StatusConflict, fmt.Errorf(
				"deployment %q already exists in namespace %q — choose a different instance name or use Manage to update it",
				td.Name, namespace,
			))
			return
		}
		if errors.IsInvalid(err) {
			writeError(w, http.StatusUnprocessableEntity, fmt.Errorf("%w: %v", ErrInvalidInput, err))
			return
		}
		writeError(w, http.StatusInternalServerError, err)
		return
	}

	if body.Status != nil {
		td.Status = *body.Status
		if err := h.client.Status().Update(r.Context(), td); err != nil {
			log.Printf("api: failed to set initial TokenFactoryDeployment status %s/%s: %v", namespace, body.Metadata.Name, err)
		}
	}

	td.ManagedFields = nil
	writeJSON(w, http.StatusCreated, td)
}

func (h *TokenFactoryDeploymentHandler) updateTokenFactoryDeployment(w http.ResponseWriter, r *http.Request) {
	namespace := r.PathValue("namespace")
	name := r.PathValue("name")
	if namespace == "" || name == "" {
		writeError(w, http.StatusBadRequest, fmt.Errorf("%w: namespace and name are required", ErrInvalidInput))
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	if ct := r.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
		writeError(w, http.StatusUnsupportedMediaType, fmt.Errorf("%w: Content-Type must be application/json", ErrInvalidInput))
		return
	}

	var body tokenFactoryDeploymentCreateBody
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, fmt.Errorf("%w: %v", ErrInvalidInput, err))
		return
	}

	existing := &aiplatformv1alpha1.TokenFactoryDeployment{}
	if err := h.client.Get(r.Context(), types.NamespacedName{Namespace: namespace, Name: name}, existing); err != nil {
		if errors.IsNotFound(err) {
			writeError(w, http.StatusNotFound, fmt.Errorf("deployment %q not found in namespace %q", name, namespace))
			return
		}
		writeError(w, http.StatusInternalServerError, err)
		return
	}

	td := &aiplatformv1alpha1.TokenFactoryDeployment{}
	td.APIVersion = "ai-factory.suse.com/v1alpha1"
	td.Kind = "TokenFactoryDeployment"
	td.Name = name
	td.Namespace = namespace
	td.Spec = body.Spec

	if err := h.client.Patch(
		r.Context(), td, client.Apply,
		client.ForceOwnership,
		client.FieldOwner(tokenFactoryDeploymentFieldOwner),
	); err != nil {
		if errors.IsInvalid(err) {
			writeError(w, http.StatusUnprocessableEntity, fmt.Errorf("%w: %v", ErrInvalidInput, err))
			return
		}
		writeError(w, http.StatusInternalServerError, err)
		return
	}

	if body.Status != nil {
		td.Status = *body.Status
		if err := h.client.Status().Update(r.Context(), td); err != nil {
			log.Printf("api: failed to update TokenFactoryDeployment status %s/%s: %v", namespace, name, err)
		}
	}

	td.ManagedFields = nil
	writeJSON(w, http.StatusOK, td)
}

func (h *TokenFactoryDeploymentHandler) deleteTokenFactoryDeployment(w http.ResponseWriter, r *http.Request) {
	namespace := r.PathValue("namespace")
	name := r.PathValue("name")
	if namespace == "" || name == "" {
		writeError(w, http.StatusBadRequest, fmt.Errorf("%w: namespace and name are required", ErrInvalidInput))
		return
	}

	td := &aiplatformv1alpha1.TokenFactoryDeployment{}
	td.Name = name
	td.Namespace = namespace

	if err := h.client.Delete(r.Context(), td); err != nil {
		if errors.IsNotFound(err) {
			writeError(w, http.StatusNotFound, fmt.Errorf("deployment %q not found in namespace %q", name, namespace))
			return
		}
		writeError(w, http.StatusInternalServerError, err)
		return
	}

	w.WriteHeader(http.StatusNoContent)
}

// Compile-time guard.
var _ Handler = (*TokenFactoryDeploymentHandler)(nil)
