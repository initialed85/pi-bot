package chatapi

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"google.golang.org/api/option"
)

const testUser = "initialed85@example.com"

// writeKeyFile generates a throwaway RSA key and writes it in the standard
// service account JSON shape, so the test exercises the same parse path the
// production code does.
func writeKeyFile(t *testing.T) string {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatalf("marshal key: %v", err)
	}
	pemBytes := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})
	keyJSON, err := json.Marshal(map[string]string{
		"client_email": "test-sa@example.iam.gserviceaccount.com",
		"private_key":  string(pemBytes),
	})
	if err != nil {
		t.Fatalf("marshal key json: %v", err)
	}
	path := filepath.Join(t.TempDir(), "key.json")
	if err := os.WriteFile(path, keyJSON, 0o600); err != nil {
		t.Fatalf("write key file: %v", err)
	}
	return path
}

type fakeServer struct {
	tokenAssertion string
	uploadHit      bool
	messageHit     bool
	messageBody    map[string]any
}

func (f *fakeServer) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseForm(); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		f.tokenAssertion = r.Form.Get("assertion")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"access_token":"fake-token","token_type":"Bearer","expires_in":3600}`))
	})
	mux.HandleFunc("/upload/v1/spaces/test/attachments:upload", func(w http.ResponseWriter, r *http.Request) {
		f.uploadHit = true
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"attachmentDataRef":{"attachmentUploadToken":"tok-123","resourceName":"spaces/test/attachments/a"}}`))
	})
	mux.HandleFunc("/v1/spaces/test/messages", func(w http.ResponseWriter, r *http.Request) {
		f.messageHit = true
		raw, err := io.ReadAll(r.Body)
		if err == nil {
			_ = json.Unmarshal(raw, &f.messageBody)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"name":"spaces/test/messages/m","text":"hello"}`))
	})
	return mux
}

func fakeClient(t *testing.T, fake *fakeServer, srv *httptest.Server) *Client {
	t.Helper()
	ctx := context.Background()
	client, err := newImpersonated(ctx, writeKeyFile(t), testUser, srv.URL+"/token",
		[]string{UploadScope}, []option.ClientOption{option.WithEndpoint(srv.URL)})
	if err != nil {
		t.Fatalf("newImpersonated: %v", err)
	}
	return client
}

func TestUploadImpersonatedClaims(t *testing.T) {
	fake := &fakeServer{}
	srv := httptest.NewServer(fake.handler())
	defer srv.Close()

	ctx := context.Background()
	client := fakeClient(t, fake, srv)

	ref, err := client.UploadAttachment(ctx, "spaces/test", "pic.svg", []byte("fake-image-bytes"), "image/svg+xml")
	if err != nil {
		t.Fatalf("upload: %v", err)
	}
	if ref == nil || ref.AttachmentUploadToken != "tok-123" {
		t.Fatalf("ref = %+v, want attachmentUploadToken tok-123", ref)
	}
	if !fake.uploadHit {
		t.Fatal("fake upload endpoint never got hit")
	}

	if fake.tokenAssertion == "" {
		t.Fatal("token endpoint received no assertion")
	}
	parts := strings.Split(fake.tokenAssertion, ".")
	if len(parts) != 3 {
		t.Fatalf("assertion is not a JWT: %q", fake.tokenAssertion)
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		t.Fatalf("decode assertion payload: %v", err)
	}
	var claims map[string]any
	if err := json.Unmarshal(payload, &claims); err != nil {
		t.Fatalf("parse assertion claims: %v", err)
	}
	if claims["iss"] != "test-sa@example.iam.gserviceaccount.com" {
		t.Errorf("iss = %v", claims["iss"])
	}
	if claims["sub"] != testUser {
		t.Errorf("sub = %v", claims["sub"])
	}
	if claims["aud"] != srv.URL+"/token" {
		t.Errorf("aud = %v", claims["aud"])
	}
	scope, _ := claims["scope"].(string)
	if !strings.Contains(scope, "chat.messages.create") {
		t.Errorf("scope = %q", scope)
	}
}

func TestPostWithAttachment(t *testing.T) {
	fake := &fakeServer{}
	srv := httptest.NewServer(fake.handler())
	defer srv.Close()

	ctx := context.Background()
	client := fakeClient(t, fake, srv)

	ref, err := client.UploadAttachment(ctx, "spaces/test", "pic.svg", []byte("data"), "image/svg+xml")
	if err != nil {
		t.Fatalf("upload: %v", err)
	}
	msg, err := client.PostWithAttachment(ctx, "look at this", PostOpts{Space: "spaces/test"}, ref)
	if err != nil {
		t.Fatalf("post: %v", err)
	}
	if msg == nil || msg.Name != "spaces/test/messages/m" {
		t.Fatalf("message = %+v", msg)
	}
	if !fake.messageHit {
		t.Fatal("fake message endpoint never got hit")
	}
	if fake.messageBody == nil {
		t.Fatal("fake message endpoint got an empty body")
	}
	if fake.messageBody["text"] != "look at this" {
		t.Errorf("body text = %v", fake.messageBody["text"])
	}
	attach, ok := fake.messageBody["attachment"].([]any)
	if !ok || len(attach) != 1 {
		t.Fatalf("attachment = %v", fake.messageBody["attachment"])
	}
	at, ok := attach[0].(map[string]any)
	if !ok {
		t.Fatalf("attachment[0] = %v", attach[0])
	}
	refData, ok := at["attachmentDataRef"].(map[string]any)
	if !ok {
		t.Fatalf("attachmentDataRef = %v", at["attachmentDataRef"])
	}
	if refData["attachmentUploadToken"] != "tok-123" {
		t.Errorf("token = %v", refData["attachmentUploadToken"])
	}
}
