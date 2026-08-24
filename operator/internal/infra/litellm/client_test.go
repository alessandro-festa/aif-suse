package litellm

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// recorder captures what the client actually sent, so the tests assert on the
// wire format the proxy sees rather than on our own structs.
type recorder struct {
	method string
	path   string
	auth   string
	body   map[string]any
}

func serve(t *testing.T, status int, response string) (*Client, *recorder) {
	t.Helper()
	rec := &recorder{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rec.method = r.Method
		rec.path = r.URL.RequestURI()
		rec.auth = r.Header.Get("Authorization")
		_ = json.NewDecoder(r.Body).Decode(&rec.body)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(response))
	}))
	t.Cleanup(srv.Close)
	return New(srv.URL+"/", "sk-master"), rec
}

func TestGenerateKey(t *testing.T) {
	c, rec := serve(t, http.StatusOK, `{"key":"sk-plain","token":"hashed-abc"}`)

	out, err := c.GenerateKey(context.Background(), GenerateKeyRequest{
		KeyAlias: "team-a-key",
		Models:   []string{"Qwen/Qwen3-8B"},
		Metadata: map[string]string{"group": "team-a"},
	})
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	if out.Key != "sk-plain" || out.Token != "hashed-abc" {
		t.Errorf("response: got %+v", out)
	}
	if rec.path != "/key/generate" || rec.method != http.MethodPost {
		t.Errorf("request: got %s %s", rec.method, rec.path)
	}
	if rec.auth != "Bearer sk-master" {
		t.Errorf("auth: got %q", rec.auth)
	}
	if rec.body["key_alias"] != "team-a-key" {
		t.Errorf("body: got %+v", rec.body)
	}
}

// TestBlockKey_UsesHashedToken: every call after generation identifies the key
// by its hash, never by the plaintext.
func TestBlockKey_UsesHashedToken(t *testing.T) {
	c, rec := serve(t, http.StatusOK, `{}`)

	if err := c.BlockKey(context.Background(), "hashed-abc"); err != nil {
		t.Fatalf("BlockKey: %v", err)
	}
	if rec.path != "/key/block" {
		t.Errorf("path: got %q", rec.path)
	}
	if rec.body["key"] != "hashed-abc" {
		t.Errorf("body: got %+v", rec.body)
	}
}

// TestKeyInfo_EscapesKey guards against a key with URL-significant characters
// corrupting the query.
func TestKeyInfo_EscapesKey(t *testing.T) {
	c, rec := serve(t, http.StatusOK, `{"info":{"spend":1.5,"blocked":true}}`)

	info, err := c.KeyInfo(context.Background(), "a+b/c")
	if err != nil {
		t.Fatalf("KeyInfo: %v", err)
	}
	if info.Spend != 1.5 || !info.Blocked {
		t.Errorf("info: got %+v", info)
	}
	if rec.path != "/key/info?key=a%2Bb%2Fc" {
		t.Errorf("path: got %q want the key escaped", rec.path)
	}
}

// TestNotFoundIsDistinguishable: callers must be able to tell "this key is
// gone" from "the proxy is unhappy", to re-mint rather than retry forever.
func TestNotFoundIsDistinguishable(t *testing.T) {
	c, _ := serve(t, http.StatusNotFound, `{"detail":"no such key"}`)

	if _, err := c.KeyInfo(context.Background(), "hashed-abc"); !errors.Is(err, ErrNotFound) {
		t.Errorf("err: got %v want ErrNotFound", err)
	}
}

func TestErrorStatusIncludesDetail(t *testing.T) {
	c, _ := serve(t, http.StatusInternalServerError, `{"detail":"database down"}`)

	err := c.BlockKey(context.Background(), "hashed-abc")
	if err == nil {
		t.Fatal("expected an error")
	}
	if got := err.Error(); !strings.Contains(got, "500") || !strings.Contains(got, "database down") {
		t.Errorf("err: got %q want the status and the proxy's detail", got)
	}
}
