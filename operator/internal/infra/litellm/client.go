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

// Package litellm is a thin client for the LiteLLM proxy's admin API — the
// Token Factory meta-gateway's virtual keys and spend accounting.
//
// Deliberately not built on internal/infra/safehttp: that is an SSRF guard for
// user-supplied URLs and rejects private addresses, whereas this talks to a
// Service the operator itself deployed in its own namespace.
//
// The direction is strictly one-way. CRs are authoritative and are pushed into
// LiteLLM; nothing here ever writes back into a CR spec.
package litellm

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"
)

const defaultTimeout = 30 * time.Second

// Client talks to one LiteLLM proxy as its admin.
type Client struct {
	baseURL   string
	masterKey string
	http      *http.Client
}

// New builds a client for a proxy at baseURL (no trailing slash needed),
// authenticating with its master key.
func New(baseURL, masterKey string) *Client {
	return &Client{
		baseURL:   trimSlash(baseURL),
		masterKey: masterKey,
		http:      &http.Client{Timeout: defaultTimeout},
	}
}

func trimSlash(s string) string {
	for len(s) > 0 && s[len(s)-1] == '/' {
		s = s[:len(s)-1]
	}
	return s
}

// GenerateKeyRequest asks LiteLLM to mint a virtual key.
type GenerateKeyRequest struct {
	// KeyAlias is a human-readable handle, set to the ApiKey CR's name so a
	// key can be traced back to the resource that owns it.
	KeyAlias string `json:"key_alias,omitempty"`
	// Models restricts the key to these public model names. An empty list
	// means every model the router serves.
	Models []string `json:"models,omitempty"`
	// Metadata carries the owning group so spend can be grouped by it.
	Metadata map[string]string `json:"metadata,omitempty"`
}

// GenerateKeyResponse is what LiteLLM returns when a key is minted. Key is the
// only time the plaintext is ever available; Token is its stored hash, and is
// what every later call here identifies the key by.
type GenerateKeyResponse struct {
	Key   string `json:"key"`
	Token string `json:"token"`
}

// GenerateKey mints a virtual key.
func (c *Client) GenerateKey(ctx context.Context, req GenerateKeyRequest) (*GenerateKeyResponse, error) {
	var out GenerateKeyResponse
	if err := c.do(ctx, http.MethodPost, "/key/generate", req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// UpdateKey changes an existing key's allowed models. The key argument is the
// hashed token from GenerateKeyResponse.
func (c *Client) UpdateKey(ctx context.Context, key string, models []string) error {
	body := map[string]any{"key": key, "models": models}
	return c.do(ctx, http.MethodPost, "/key/update", body, nil)
}

// BlockKey stops a key authenticating. Used for both revocation and hitting a
// token quota — reversible in the quota case, which is why the key is blocked
// rather than deleted.
func (c *Client) BlockKey(ctx context.Context, key string) error {
	return c.do(ctx, http.MethodPost, "/key/block", map[string]any{"key": key}, nil)
}

// UnblockKey reverses BlockKey, e.g. when a quota window resets.
func (c *Client) UnblockKey(ctx context.Context, key string) error {
	return c.do(ctx, http.MethodPost, "/key/unblock", map[string]any{"key": key}, nil)
}

// DeleteKey removes a key permanently.
func (c *Client) DeleteKey(ctx context.Context, key string) error {
	return c.do(ctx, http.MethodPost, "/key/delete", map[string]any{"keys": []string{key}}, nil)
}

// KeyInfo is the usage LiteLLM tracks for one key.
type KeyInfo struct {
	// Spend is cumulative cost in USD.
	Spend float64 `json:"spend"`
	// Blocked reflects BlockKey/UnblockKey.
	Blocked bool `json:"blocked"`
}

// KeyInfo reads one key's current usage. Returns ErrNotFound when the key does
// not exist, which is how callers detect a key that must be re-minted.
func (c *Client) KeyInfo(ctx context.Context, key string) (*KeyInfo, error) {
	var out struct {
		Info KeyInfo `json:"info"`
	}
	if err := c.do(ctx, http.MethodGet, "/key/info?key="+url.QueryEscape(key), nil, &out); err != nil {
		return nil, err
	}
	return &out.Info, nil
}

// SpendLog is one request's accounting entry.
type SpendLog struct {
	APIKey      string `json:"api_key"`
	TotalTokens int64  `json:"total_tokens"`
	StartTime   string `json:"startTime"`
}

// SpendLogs returns the accounting entries for one key since start (RFC3339).
// Token quotas are counted from these: LiteLLM's own budgets are denominated
// in USD, whereas TokenQuotaPolicy is denominated in tokens.
func (c *Client) SpendLogs(ctx context.Context, key, startRFC3339 string) ([]SpendLog, error) {
	var out []SpendLog
	path := fmt.Sprintf("/spend/logs?api_key=%s&start_date=%s",
		url.QueryEscape(key), url.QueryEscape(startRFC3339))
	if err := c.do(ctx, http.MethodGet, path, nil, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ErrNotFound is returned for a 404 from the proxy.
var ErrNotFound = fmt.Errorf("litellm: not found")

func (c *Client) do(ctx context.Context, method, path string, in, out any) error {
	var body io.Reader
	if in != nil {
		buf, err := json.Marshal(in)
		if err != nil {
			return fmt.Errorf("litellm: marshal %s: %w", path, err)
		}
		body = bytes.NewReader(buf)
	}

	req, err := http.NewRequestWithContext(ctx, method, c.baseURL+path, body)
	if err != nil {
		return fmt.Errorf("litellm: build request %s: %w", path, err)
	}
	req.Header.Set("Authorization", "Bearer "+c.masterKey)
	if in != nil {
		req.Header.Set("Content-Type", "application/json")
	}

	resp, err := c.http.Do(req)
	if err != nil {
		return fmt.Errorf("litellm: %s %s: %w", method, path, err)
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode == http.StatusNotFound {
		return ErrNotFound
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		// Cap the echoed body: the proxy's errors are short, and an
		// unbounded read of an unexpected response is not worth logging.
		detail, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return fmt.Errorf("litellm: %s %s: status %d: %s", method, path, resp.StatusCode, detail)
	}
	if out == nil {
		return nil
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(out); err != nil {
		return fmt.Errorf("litellm: decode %s: %w", path, err)
	}
	return nil
}
