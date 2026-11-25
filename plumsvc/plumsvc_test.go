package plumsvc

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

// fakeCore serves a control socket the way core does, recording requests.
func fakeCore(t *testing.T) (*Client, *http.ServeMux) {
	t.Helper()
	sock := filepath.Join(t.TempDir(), "ctl.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	return NewWithSocket(sock), mux
}

func TestClientCalls(t *testing.T) {
	c, mux := fakeCore(t)
	var published map[string]string
	mux.HandleFunc("/files/publish", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&published)
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	})
	mux.HandleFunc("/files/list", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("root") != "files" || r.URL.Query().Get("path") != "docs" {
			w.WriteHeader(400)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"entries": []Entry{{Name: "a.txt", Path: "docs/a.txt", Size: 5}}})
	})
	mux.HandleFunc("/files/read", func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte("hello")) })
	mux.HandleFunc("/user", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(Profile{ID: "u1", Username: "alice", Locale: "ko"})
	})
	mux.HandleFunc("/notify", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusForbidden)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": "app lacks files:write permission"})
	})
	mux.HandleFunc("/entitlement", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNotImplemented) })

	ctx := context.Background()
	if err := c.PublishContext(ctx, Downloads, "done.bin", "sub/done.bin"); err != nil {
		t.Fatal(err)
	}
	if published["root"] != "downloads" || published["src"] != "done.bin" || published["dest"] != "sub/done.bin" {
		t.Fatalf("publish body %v", published)
	}
	entries, err := c.Files(ctx, Files, "docs")
	if err != nil || len(entries) != 1 || entries[0].Path != "docs/a.txt" {
		t.Fatalf("files: %v %v", entries, err)
	}
	rc, err := c.Read(ctx, Files, "docs/a.txt")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(rc)
	rc.Close()
	if string(b) != "hello" {
		t.Fatalf("read %q", b)
	}
	p, err := c.User(ctx)
	if err != nil || p.Username != "alice" {
		t.Fatalf("user: %v %v", p, err)
	}
	var e *Error
	if err := c.Notify(ctx, "done", "t", ""); !errors.As(err, &e) || e.Status != 403 {
		t.Fatalf("notify error mapping: %v", err)
	}
	if _, err := c.Entitlements(ctx); !errors.Is(err, ErrNotImplemented) {
		t.Fatalf("entitlement 501 mapping: %v", err)
	}
}

func TestCallerOf(t *testing.T) {
	r := httptest.NewRequest("GET", "/", nil)
	r.Header.Set(HeaderUserID, "u1")
	r.Header.Set(HeaderUsername, "alice")
	r.Header.Set(HeaderAppID, "dev.a.x")
	r.Header.Set(HeaderPerms, `["files:read","service:call"]`)
	c := CallerOf(r)
	if c.UserID != "u1" || c.AppID != "dev.a.x" || !c.Has("files:read") || c.Has("files:write") {
		t.Fatalf("caller %+v", c)
	}
}

func TestNewRequiresSupervisor(t *testing.T) {
	t.Setenv("PLUM_CTL_SOCKET", "")
	if _, err := New(); err == nil {
		t.Fatal("New without PLUM_CTL_SOCKET should fail")
	}
}

// PS-01 (SDK side): a symbolic link, or a folder holding one, is never sent
// to core for publishing; ordinary files and folders still are.
func TestPublishRefusesSymlinks(t *testing.T) {
	c, mux := fakeCore(t)
	calls := 0
	mux.HandleFunc("/files/publish", func(w http.ResponseWriter, r *http.Request) {
		calls++
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	})
	data := t.TempDir()
	t.Setenv("PLUM_APP_DATA_DIR", data)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.Symlink("/etc", filepath.Join(data, "x")))
	must(os.MkdirAll(filepath.Join(data, "dir", "sub"), 0o755))
	must(os.WriteFile(filepath.Join(data, "dir", "sub", "a.txt"), []byte("a"), 0o644))
	must(os.Symlink("/etc/passwd", filepath.Join(data, "dir", "sub", "link")))
	must(os.MkdirAll(filepath.Join(data, "ok", "sub"), 0o755))
	must(os.WriteFile(filepath.Join(data, "ok", "sub", "a.txt"), []byte("a"), 0o644))
	must(os.WriteFile(filepath.Join(data, "file.bin"), []byte("b"), 0o644))

	ctx := context.Background()
	for _, src := range []string{"x", "dir"} {
		if err := c.PublishContext(ctx, Downloads, src, src); !errors.Is(err, ErrNotPublishable) {
			t.Fatalf("publish %s = %v, want ErrNotPublishable", src, err)
		}
	}
	if calls != 0 {
		t.Fatalf("core was asked %d times", calls)
	}
	for _, src := range []string{"ok", "file.bin"} {
		if err := c.PublishContext(ctx, Downloads, src, src); err != nil {
			t.Fatalf("publish %s = %v", src, err)
		}
	}
	if calls != 2 {
		t.Fatalf("calls = %d, want 2", calls)
	}
}
