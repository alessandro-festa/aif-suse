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

// aif-operator/internal/api/apikey.go
package api

import (
	"context"
	"encoding/json"
	stderrors "errors"
	"fmt"
	"net/http"
	"strings"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/controller-runtime/pkg/client"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
	"github.com/SUSE/aif-operator/internal/infra/litellm"
	"github.com/SUSE/aif-operator/internal/tokenfactory"
)

// tokenSecretKey is the Secret key holding the gateway's hash of the key. Only
// the hash is ever persisted; the plaintext is returned once, by issueApiKey.
const tokenSecretKey = "hash"

// +kubebuilder:rbac:groups=ai-factory.suse.com,resources=apikeys,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups="",resources=secrets,verbs=get;list;watch;create;update;patch;delete

// ApiKeyHandler serves API key issuance and lifecycle for the Token Factory.
//
// Issuance lives here rather than in the ApiKey controller because a key's
// plaintext exists exactly once, in the gateway's response: only a request
// handler has a caller to hand it back to. Everything afterwards — allowed
// models, blocking, deletion at the gateway — is the controller's job, driven
// off the CR this creates.
type ApiKeyHandler struct {
	client            client.Client
	operatorNamespace string
	// newGateway is overridden in tests; nil resolves the router from Settings.
	newGateway func(ctx context.Context) (keyIssuer, error)
}

// keyIssuer is the slice of the gateway admin API issuance needs.
type keyIssuer interface {
	GenerateKey(ctx context.Context, req litellm.GenerateKeyRequest) (*litellm.GenerateKeyResponse, error)
	DeleteKey(ctx context.Context, key string) error
}

// NewApiKeyHandler constructs an ApiKeyHandler. Secrets holding key hashes are
// written into operatorNamespace, where the controller reads them.
func NewApiKeyHandler(c client.Client, operatorNamespace string) *ApiKeyHandler {
	return &ApiKeyHandler{client: c, operatorNamespace: operatorNamespace}
}

// Register wires the handler's routes onto the mux.
func (h *ApiKeyHandler) Register(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/v1/api-keys", h.listApiKeys)
	mux.HandleFunc("POST /api/v1/api-keys", h.issueApiKey)
	mux.HandleFunc("GET /api/v1/api-keys/{name}", h.getApiKey)
	mux.HandleFunc("PATCH /api/v1/api-keys/{name}", h.updateApiKey)
	mux.HandleFunc("DELETE /api/v1/api-keys/{name}", h.deleteApiKey)
}

func (h *ApiKeyHandler) gateway(ctx context.Context) (keyIssuer, error) {
	if h.newGateway != nil {
		return h.newGateway(ctx)
	}
	return tokenfactory.NewRouterClient(ctx, h.client, h.operatorNamespace)
}

func (h *ApiKeyHandler) listApiKeys(w http.ResponseWriter, r *http.Request) {
	var list aiplatformv1alpha1.ApiKeyList
	if err := h.client.List(r.Context(), &list); err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	for i := range list.Items {
		list.Items[i].ManagedFields = nil
	}
	writeJSON(w, http.StatusOK, &list)
}

type apiKeyBody struct {
	Metadata struct {
		Name string `json:"name"`
	} `json:"metadata"`
	Spec struct {
		GroupRef string `json:"groupRef"`
		Revoked  bool   `json:"revoked"`
	} `json:"spec"`
}

func decodeApiKeyBody(r *http.Request, w http.ResponseWriter) (*apiKeyBody, bool) {
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	if ct := r.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
		writeError(w, http.StatusUnsupportedMediaType, fmt.Errorf("%w: Content-Type must be application/json", ErrInvalidInput))
		return nil, false
	}
	var body apiKeyBody
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, fmt.Errorf("%w: %v", ErrInvalidInput, err))
		return nil, false
	}
	return &body, true
}

// issuedApiKey is the only response that ever carries a plaintext key.
type issuedApiKey struct {
	ApiKey *aiplatformv1alpha1.ApiKey `json:"apiKey"`
	// Key is the plaintext credential. It is not stored anywhere and cannot
	// be retrieved again — the caller must save it now.
	Key string `json:"key"`
}

func (h *ApiKeyHandler) issueApiKey(w http.ResponseWriter, r *http.Request) {
	body, ok := decodeApiKeyBody(r, w)
	if !ok {
		return
	}
	if body.Metadata.Name == "" {
		writeError(w, http.StatusBadRequest, fmt.Errorf("%w: metadata.name is required", ErrInvalidInput))
		return
	}
	if body.Spec.GroupRef == "" {
		writeError(w, http.StatusBadRequest, fmt.Errorf("%w: spec.groupRef is required", ErrInvalidInput))
		return
	}
	ctx := r.Context()

	// Cheap pre-check so the common conflict does not mint a key first.
	var existing aiplatformv1alpha1.ApiKey
	if err := h.client.Get(ctx, client.ObjectKey{Name: body.Metadata.Name}, &existing); err == nil {
		writeError(w, http.StatusConflict, fmt.Errorf("%w: api key %q already exists", ErrConflict, body.Metadata.Name))
		return
	} else if !errors.IsNotFound(err) {
		writeError(w, http.StatusInternalServerError, err)
		return
	}

	// An empty model list means "no restriction" to the gateway, the opposite
	// of what no rule means here, so a key is never issued without access.
	models, err := tokenfactory.ModelsForGroup(ctx, h.client, body.Spec.GroupRef)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	if len(models) == 0 {
		writeError(w, http.StatusUnprocessableEntity, fmt.Errorf(
			"%w: no ModelAccessRule grants group %q any model; create one before issuing a key",
			ErrInvalidInput, body.Spec.GroupRef))
		return
	}

	gw, err := h.gateway(ctx)
	if err != nil {
		if stderrors.Is(err, tokenfactory.ErrRouterNotConfigured) {
			writeError(w, http.StatusServiceUnavailable, err)
			return
		}
		writeError(w, http.StatusInternalServerError, err)
		return
	}

	minted, err := gw.GenerateKey(ctx, litellm.GenerateKeyRequest{
		KeyAlias: body.Metadata.Name,
		Models:   models,
		Metadata: map[string]string{"group": body.Spec.GroupRef},
	})
	if err != nil {
		writeError(w, http.StatusBadGateway, fmt.Errorf("mint key at the gateway: %w", err))
		return
	}

	// From here on a live credential exists at the gateway, so any failure
	// must take it back down rather than leak an unreferenced key.
	secretName := body.Metadata.Name + "-token"
	secret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: secretName, Namespace: h.operatorNamespace},
		Data:       map[string][]byte{tokenSecretKey: []byte(minted.Token)},
	}
	if err := h.client.Create(ctx, secret); err != nil {
		h.rollbackMintedKey(ctx, gw, minted.Token, nil)
		writeError(w, http.StatusInternalServerError, fmt.Errorf("store key hash: %w", err))
		return
	}

	key := &aiplatformv1alpha1.ApiKey{}
	key.APIVersion = "ai-factory.suse.com/v1alpha1"
	key.Kind = "ApiKey"
	key.Name = body.Metadata.Name
	key.Spec = aiplatformv1alpha1.ApiKeySpec{
		GroupRef:  body.Spec.GroupRef,
		SecretRef: aiplatformv1alpha1.SecretKeyRef{Name: secretName, Key: tokenSecretKey},
	}
	if err := h.client.Create(ctx, key); err != nil {
		h.rollbackMintedKey(ctx, gw, minted.Token, secret)
		if errors.IsInvalid(err) {
			writeError(w, http.StatusUnprocessableEntity, fmt.Errorf("%w: %v", ErrInvalidInput, err))
			return
		}
		writeError(w, http.StatusInternalServerError, err)
		return
	}

	key.ManagedFields = nil
	writeJSON(w, http.StatusCreated, &issuedApiKey{ApiKey: key, Key: minted.Key})
}

// rollbackMintedKey undoes a partial issuance on a best-effort basis. Failures
// are not surfaced: the caller is already reporting the original error, and the
// gateway key is orphaned either way — but unblocked, so the attempt matters.
func (h *ApiKeyHandler) rollbackMintedKey(ctx context.Context, gw keyIssuer, token string, secret *corev1.Secret) {
	_ = gw.DeleteKey(ctx, token)
	if secret != nil {
		_ = h.client.Delete(ctx, secret)
	}
}

func (h *ApiKeyHandler) getApiKey(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	var key aiplatformv1alpha1.ApiKey
	if err := h.client.Get(r.Context(), client.ObjectKey{Name: name}, &key); err != nil {
		if errors.IsNotFound(err) {
			writeError(w, http.StatusNotFound, fmt.Errorf("%w: api key %q not found", ErrNotFound, name))
			return
		}
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	key.ManagedFields = nil
	writeJSON(w, http.StatusOK, &key)
}

// updateApiKey only toggles spec.revoked. Retargeting a key's group or secret
// would strand the credential the gateway already holds, so those are fixed at
// issuance; reissue instead.
func (h *ApiKeyHandler) updateApiKey(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	body, ok := decodeApiKeyBody(r, w)
	if !ok {
		return
	}

	var key aiplatformv1alpha1.ApiKey
	if err := h.client.Get(r.Context(), client.ObjectKey{Name: name}, &key); err != nil {
		if errors.IsNotFound(err) {
			writeError(w, http.StatusNotFound, fmt.Errorf("%w: api key %q not found", ErrNotFound, name))
			return
		}
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	if body.Spec.GroupRef != "" && body.Spec.GroupRef != key.Spec.GroupRef {
		writeError(w, http.StatusUnprocessableEntity, fmt.Errorf(
			"%w: spec.groupRef is fixed at issuance; issue a new key instead", ErrInvalidInput))
		return
	}

	key.Spec.Revoked = body.Spec.Revoked
	if err := h.client.Update(r.Context(), &key); err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	key.ManagedFields = nil
	writeJSON(w, http.StatusOK, &key)
}

// deleteApiKey removes the CR. Its finalizer withdraws the credential from the
// gateway and only then drops the hash Secret — deleting the Secret from here
// would strand a live key, since the controller identifies it by that hash.
func (h *ApiKeyHandler) deleteApiKey(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	key := &aiplatformv1alpha1.ApiKey{}
	key.Name = name
	if err := h.client.Delete(r.Context(), key); err != nil {
		if errors.IsNotFound(err) {
			writeError(w, http.StatusNotFound, fmt.Errorf("%w: api key %q not found", ErrNotFound, name))
			return
		}
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// Compile-time guard.
var _ Handler = (*ApiKeyHandler)(nil)
