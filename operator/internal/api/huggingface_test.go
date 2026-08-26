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
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// stubHF replaces the outbound fetch for one test, recording the URLs asked
// for. No test in this file touches the network.
func stubHF(t *testing.T, body string, err error) *[]string {
	t.Helper()
	var urls []string
	original := fetchHFFn
	fetchHFFn = func(_ context.Context, rawURL string) ([]byte, error) {
		urls = append(urls, rawURL)
		if err != nil {
			return nil, err
		}
		return []byte(body), nil
	}
	t.Cleanup(func() { fetchHFFn = original })
	return &urls
}

func hfRequest(h *HuggingFaceHandler, target string) *httptest.ResponseRecorder {
	mux := http.NewServeMux()
	h.Register(mux)
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, httptest.NewRequest(http.MethodGet, target, nil))
	return w
}

// TestSearchModels_EngineChoosesTheFilter is the point of the endpoint:
// llama.cpp can only load GGUF, vLLM only safetensors.
func TestSearchModels_EngineChoosesTheFilter(t *testing.T) {
	cases := map[string]string{
		"llamacpp":      "filter=gguf",
		"upstream-vllm": "filter=safetensors",
		"suse-vllm":     "filter=safetensors",
		"":              "filter=safetensors",
	}
	for engine, want := range cases {
		urls := stubHF(t, `[{"id":"Qwen/Qwen2.5-0.5B-Instruct-GGUF","downloads":42,"likes":7,"pipeline_tag":"text-generation"}]`, nil)
		w := hfRequest(NewHuggingFaceHandler(), "/api/v1/hf/models?q=qwen&engine="+engine)
		if w.Code != http.StatusOK {
			t.Fatalf("engine %q: expected 200, got %d: %s", engine, w.Code, w.Body)
		}
		if len(*urls) != 1 || !strings.Contains((*urls)[0], want) {
			t.Errorf("engine %q: expected %q in the outbound URL, got %v", engine, want, *urls)
		}

		var models []HFModel
		if err := json.Unmarshal(w.Body.Bytes(), &models); err != nil {
			t.Fatalf("engine %q: response is not a bare array: %v", engine, err)
		}
		if len(models) != 1 || models[0].ID != "Qwen/Qwen2.5-0.5B-Instruct-GGUF" || models[0].Downloads != 42 {
			t.Errorf("engine %q: unexpected models %+v", engine, models)
		}
	}
}

func TestSearchModels_Rejects(t *testing.T) {
	stubHF(t, `[]`, nil)
	for _, target := range []string{
		"/api/v1/hf/models",                         // no query
		"/api/v1/hf/models?q=qwen&engine=nonesuch",  // unknown engine
		"/api/v1/hf/models?q=qwen&limit=0",          // out of range
		"/api/v1/hf/models?q=qwen&limit=1000",       // out of range
		"/api/v1/hf/models?q=qwen&limit=notanumber", // unparseable
	} {
		if w := hfRequest(NewHuggingFaceHandler(), target); w.Code != http.StatusBadRequest {
			t.Errorf("%s: expected 400, got %d: %s", target, w.Code, w.Body)
		}
	}
}

// TestSearchModels_UpstreamFailureIsA502: HuggingFace being unreachable must
// degrade the picker to the bundled catalog, not break the wizard.
func TestSearchModels_UpstreamFailureIsA502(t *testing.T) {
	stubHF(t, "", fmt.Errorf("dial tcp: no route to host"))
	w := hfRequest(NewHuggingFaceHandler(), "/api/v1/hf/models?q=qwen&engine=llamacpp")
	if w.Code != http.StatusBadGateway {
		t.Fatalf("expected 502, got %d: %s", w.Code, w.Body)
	}
	var apiErr APIError
	if err := json.Unmarshal(w.Body.Bytes(), &apiErr); err != nil || apiErr.Code == "" {
		t.Errorf("expected an APIError envelope, got %s (%v)", w.Body, err)
	}
}

func TestSearchModels_UnreadableUpstreamJSONIsA502(t *testing.T) {
	stubHF(t, `{"not":"an array"}`, nil)
	if w := hfRequest(NewHuggingFaceHandler(), "/api/v1/hf/models?q=qwen"); w.Code != http.StatusBadGateway {
		t.Errorf("expected 502, got %d: %s", w.Code, w.Body)
	}
}

// TestSearchModels_CachesByQueryAndEngine: a wizard's keystrokes must not each
// cost a HuggingFace request, but a different engine is a different result set.
func TestSearchModels_CachesByQueryAndEngine(t *testing.T) {
	urls := stubHF(t, `[]`, nil)
	h := NewHuggingFaceHandler()
	hfRequest(h, "/api/v1/hf/models?q=qwen&engine=llamacpp")
	hfRequest(h, "/api/v1/hf/models?q=qwen&engine=llamacpp")
	if len(*urls) != 1 {
		t.Errorf("expected the second identical search to be served from cache, got %d fetches", len(*urls))
	}
	hfRequest(h, "/api/v1/hf/models?q=qwen&engine=upstream-vllm")
	if len(*urls) != 2 {
		t.Errorf("a different engine must refetch, got %d fetches", len(*urls))
	}
}

func TestListQuants(t *testing.T) {
	body := `{"siblings":[
		{"rfilename":"README.md"},
		{"rfilename":"qwen2.5-0.5b-instruct-q4_k_m.gguf"},
		{"rfilename":"qwen2.5-0.5b-instruct-q8_0.gguf"},
		{"rfilename":"qwen2.5-0.5b-instruct-q4_k_m.gguf"},
		{"rfilename":"nested/qwen2.5-0.5b-instruct-iq3_xxs.gguf"},
		{"rfilename":"qwen2.5-0.5b-instruct-f16-00001-of-00002.gguf"},
		{"rfilename":"qwen2.5-0.5b-instruct-q6_k-00001-of-00002.gguf"},
		{"rfilename":"qwen2.5-0.5b-instruct-q6_k-00002-of-00002.gguf"}
	]}`
	stubHF(t, body, nil)
	w := hfRequest(NewHuggingFaceHandler(), "/api/v1/hf/models/Qwen/Qwen2.5-0.5B-Instruct-GGUF/quants")
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", w.Code, w.Body)
	}
	var quants []string
	if err := json.Unmarshal(w.Body.Bytes(), &quants); err != nil {
		t.Fatalf("decode: %v", err)
	}
	// Deduplicated, sorted, uppercased; the two shards of the split Q6_K
	// collapse to one entry and F16 carries no quant token so it is skipped.
	want := []string{"IQ3_XXS", "Q4_K_M", "Q6_K", "Q8_0"}
	if strings.Join(quants, ",") != strings.Join(want, ",") {
		t.Errorf("got %v, want %v", quants, want)
	}
}

func TestListQuants_UpstreamFailureIsA502(t *testing.T) {
	stubHF(t, "", fmt.Errorf("unexpected status 404 Not Found"))
	w := hfRequest(NewHuggingFaceHandler(), "/api/v1/hf/models/Qwen/nope/quants")
	if w.Code != http.StatusBadGateway {
		t.Errorf("expected 502, got %d: %s", w.Code, w.Body)
	}
}
