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
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	aiplatformv1alpha1 "github.com/SUSE/aif-operator/api/v1alpha1"
	"github.com/SUSE/aif-operator/internal/infra/safehttp"
)

const (
	// maxHFBytes caps a HuggingFace response (defensive).
	maxHFBytes = 5 << 20 // 5 MiB
	// hfCacheTTL keeps per-keystroke traffic off HuggingFace's anonymous rate
	// limit without letting the list go stale within a wizard session.
	hfCacheTTL = 5 * time.Minute
	// hfMaxLimit caps how many results a caller may ask for.
	hfMaxLimit     = 50
	hfDefaultLimit = 20
	hfAPIBase      = "https://huggingface.co/api"
)

// hfHTTPClient refuses internal/private destinations (SSRF defense), the same
// treatment the remote app catalog gets.
var hfHTTPClient = safehttp.NewClient(15 * time.Second)

// fetchHFFn is a seam so tests can stub the outbound fetch.
var fetchHFFn = fetchHuggingFace

// HFModel is one search hit, trimmed to what the model picker shows.
type HFModel struct {
	ID          string `json:"id"`
	Downloads   int64  `json:"downloads"`
	Likes       int64  `json:"likes"`
	PipelineTag string `json:"pipelineTag,omitempty"`
}

// HuggingFaceHandler serves the model picker's live search against the
// HuggingFace Hub. The search is engine-aware: llama.cpp can only serve GGUF
// repositories, vLLM only safetensors ones, and the two are usually published
// by different owners — so a suffix convention on the catalog id cannot find
// them. Every failure degrades to a 502 and the UI falls back to the bundled
// catalog, which keeps an airgapped install usable.
type HuggingFaceHandler struct {
	mu     sync.Mutex
	cached map[hfCacheKey]hfCacheEntry
}

type hfCacheKey struct {
	query  string
	engine string
	limit  int
}

type hfCacheEntry struct {
	body      []byte
	fetchedAt time.Time
}

// NewHuggingFaceHandler constructs a handler with an empty response cache.
func NewHuggingFaceHandler() *HuggingFaceHandler {
	return &HuggingFaceHandler{cached: make(map[hfCacheKey]hfCacheEntry)}
}

// Register wires the handler's routes onto the mux.
func (h *HuggingFaceHandler) Register(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/v1/hf/models", h.searchModels)
	mux.HandleFunc("GET /api/v1/hf/models/{owner}/{repo}/quants", h.listQuants)
}

func (h *HuggingFaceHandler) searchModels(w http.ResponseWriter, r *http.Request) {
	query := strings.TrimSpace(r.URL.Query().Get("q"))
	if query == "" {
		writeError(w, http.StatusBadRequest, fmt.Errorf("%w: q is required", ErrInvalidInput))
		return
	}
	filter, err := engineFilter(r.URL.Query().Get("engine"))
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	limit := hfDefaultLimit
	if raw := r.URL.Query().Get("limit"); raw != "" {
		n, convErr := strconv.Atoi(raw)
		if convErr != nil || n < 1 || n > hfMaxLimit {
			writeError(w, http.StatusBadRequest, fmt.Errorf("%w: limit must be 1-%d", ErrInvalidInput, hfMaxLimit))
			return
		}
		limit = n
	}

	params := url.Values{
		"search":    {query},
		"filter":    {filter},
		"sort":      {"downloads"},
		"direction": {"-1"},
		"limit":     {strconv.Itoa(limit)},
	}
	key := hfCacheKey{query: query, engine: filter, limit: limit}
	body, err := h.fetchCached(r.Context(), key, hfAPIBase+"/models?"+params.Encode())
	if err != nil {
		writeError(w, http.StatusBadGateway, fmt.Errorf("huggingface search failed: %w", err))
		return
	}

	var raw []struct {
		ID          string `json:"id"`
		Downloads   int64  `json:"downloads"`
		Likes       int64  `json:"likes"`
		PipelineTag string `json:"pipeline_tag"`
	}
	if err := json.Unmarshal(body, &raw); err != nil {
		writeError(w, http.StatusBadGateway, fmt.Errorf("huggingface search returned unreadable JSON: %w", err))
		return
	}

	// A bare array, matching GET /api/v1/models.
	models := make([]HFModel, 0, len(raw))
	for _, m := range raw {
		models = append(models, HFModel{ID: m.ID, Downloads: m.Downloads, Likes: m.Likes, PipelineTag: m.PipelineTag})
	}
	writeJSON(w, http.StatusOK, models)
}

func (h *HuggingFaceHandler) listQuants(w http.ResponseWriter, r *http.Request) {
	owner, repo := r.PathValue("owner"), r.PathValue("repo")
	if owner == "" || repo == "" {
		writeError(w, http.StatusBadRequest, fmt.Errorf("%w: owner and repo are required", ErrInvalidInput))
		return
	}
	// Path segments go into a URL path, so anything that could climb out of it
	// or graft on a query is refused rather than escaped.
	for _, seg := range []string{owner, repo} {
		if strings.ContainsAny(seg, "/?#") || seg == "." || seg == ".." {
			writeError(w, http.StatusBadRequest, fmt.Errorf("%w: invalid repository path", ErrInvalidInput))
			return
		}
	}

	id := owner + "/" + repo
	key := hfCacheKey{query: id, engine: "quants"}
	body, err := h.fetchCached(r.Context(), key, hfAPIBase+"/models/"+url.PathEscape(owner)+"/"+url.PathEscape(repo))
	if err != nil {
		writeError(w, http.StatusBadGateway, fmt.Errorf("huggingface repository lookup failed: %w", err))
		return
	}

	var info struct {
		Siblings []struct {
			RFilename string `json:"rfilename"`
		} `json:"siblings"`
	}
	if err := json.Unmarshal(body, &info); err != nil {
		writeError(w, http.StatusBadGateway, fmt.Errorf("huggingface repository returned unreadable JSON: %w", err))
		return
	}

	names := make([]string, 0, len(info.Siblings))
	for _, s := range info.Siblings {
		names = append(names, s.RFilename)
	}
	writeJSON(w, http.StatusOK, extractQuants(names))
}

// fetchCached returns the cached body for key, fetching it when absent or
// expired. Lazy eviction on read, like helm.IndexCache.
func (h *HuggingFaceHandler) fetchCached(ctx context.Context, key hfCacheKey, rawURL string) ([]byte, error) {
	h.mu.Lock()
	entry, ok := h.cached[key]
	if ok && time.Since(entry.fetchedAt) > hfCacheTTL {
		delete(h.cached, key)
		ok = false
	}
	h.mu.Unlock()
	if ok {
		return entry.body, nil
	}

	body, err := fetchHFFn(ctx, rawURL)
	if err != nil {
		return nil, err
	}

	h.mu.Lock()
	h.cached[key] = hfCacheEntry{body: body, fetchedAt: time.Now()}
	h.mu.Unlock()
	return body, nil
}

// engineFilter maps an engine to the HuggingFace library filter that finds the
// weights that engine can actually load.
func engineFilter(engine string) (string, error) {
	switch aiplatformv1alpha1.TokenFactoryEngine(engine) {
	case aiplatformv1alpha1.TokenFactoryEngineLlamaCPP:
		return "gguf", nil
	case aiplatformv1alpha1.TokenFactoryEngineUpstreamVLLM, aiplatformv1alpha1.TokenFactoryEngineSUSEVLLM, "":
		return "safetensors", nil
	default:
		return "", fmt.Errorf("%w: unknown engine %q", ErrInvalidInput, engine)
	}
}

// quantPattern matches the quantisation token in a GGUF filename, e.g. the
// "Q4_K_M" in "qwen2.5-0.5b-instruct-q4_k_m.gguf".
var quantPattern = regexp.MustCompile(`(?i)\b(IQ|Q)\d+(_[A-Za-z0-9]+)*\b`)

// multiPartPattern matches the shard suffix on a split GGUF, e.g. the
// "-00001-of-00002" in "model-Q8_0-00001-of-00002.gguf". llama.cpp's -hf
// handles these transparently given the base quant, so the shard index must be
// stripped before the quant is read or every shard becomes its own entry.
var multiPartPattern = regexp.MustCompile(`-\d{5}-of-\d{5}$`)

// extractQuants reduces a repository's file list to the distinct quantisations
// on offer, sorted, ready for a select. Files whose name carries no recognisable
// quant token are skipped rather than guessed at.
func extractQuants(filenames []string) []string {
	seen := make(map[string]bool)
	var quants []string
	for _, name := range filenames {
		if !strings.HasSuffix(strings.ToLower(name), ".gguf") {
			continue
		}
		base := path.Base(name)
		base = multiPartPattern.ReplaceAllString(strings.TrimSuffix(base, path.Ext(base)), "")
		match := quantPattern.FindString(base)
		if match == "" {
			continue
		}
		quant := strings.ToUpper(match)
		if seen[quant] {
			continue
		}
		seen[quant] = true
		quants = append(quants, quant)
	}
	sort.Strings(quants)
	return quants
}

// fetchHuggingFace GETs rawURL through the SSRF-filtered client and returns its
// (size-capped) body.
func fetchHuggingFace(ctx context.Context, rawURL string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")

	resp, err := hfHTTPClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("unexpected status %s", resp.Status)
	}
	return io.ReadAll(io.LimitReader(resp.Body, maxHFBytes))
}

var _ Handler = (*HuggingFaceHandler)(nil)
