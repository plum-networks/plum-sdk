package plumsvc

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestToolCallOf(t *testing.T) {
	r := httptest.NewRequest("POST", "/mcp/add_task", nil)
	if _, ok := ToolCallOf(r); ok {
		t.Fatal("a request without X-Plum-Via is not a tool call")
	}
	r.Header.Set(HeaderVia, "mcp")
	r.Header.Set(HeaderTool, "add_task")
	if tool, ok := ToolCallOf(r); !ok || tool != "add_task" {
		t.Fatalf("got %q %v", tool, ok)
	}
}

func TestDecodeToolArgs(t *testing.T) {
	var in struct {
		Title string `json:"title"`
	}
	r := httptest.NewRequest("POST", "/", strings.NewReader(`{"title":"Buy milk"}`))
	if err := DecodeToolArgs(r, &in); err != nil || in.Title != "Buy milk" {
		t.Fatalf("decode: %v %q", err, in.Title)
	}
	r = httptest.NewRequest("POST", "/", strings.NewReader(`{"titel":"x"}`))
	if err := DecodeToolArgs(r, &in); err == nil || !strings.Contains(err.Error(), "titel") {
		t.Fatalf("an unknown field should name itself, got %v", err)
	}
	r = httptest.NewRequest("POST", "/", strings.NewReader(``))
	if err := DecodeToolArgs(r, &in); err == nil {
		t.Fatal("an empty body is an error")
	}
}

func decodeResult(t *testing.T, rec *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	if rec.Code != http.StatusOK || rec.Header().Get(HeaderToolResult) != "1" {
		t.Fatalf("status %d, %s=%q", rec.Code, HeaderToolResult, rec.Header().Get(HeaderToolResult))
	}
	var out map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestWriteToolHelpers(t *testing.T) {
	rec := httptest.NewRecorder()
	WriteToolText(rec, "Added.")
	out := decodeResult(t, rec)
	if out["content"].([]any)[0].(map[string]any)["text"] != "Added." || out["isError"] != nil {
		t.Fatalf("text: %v", out)
	}

	rec = httptest.NewRecorder()
	WriteToolError(rec, "No task with that id.")
	if out = decodeResult(t, rec); out["isError"] != true {
		t.Fatalf("error: %v", out)
	}

	rec = httptest.NewRecorder()
	WriteToolJSON(rec, map[string]any{"id": "t1", "done": false})
	out = decodeResult(t, rec)
	sc := out["structuredContent"].(map[string]any)
	if sc["id"] != "t1" || !strings.Contains(out["content"].([]any)[0].(map[string]any)["text"].(string), `"t1"`) {
		t.Fatalf("json: %v", out)
	}

	rec = httptest.NewRecorder()
	WriteToolResult(rec, ToolResult{})
	if out = decodeResult(t, rec); out["content"] == nil {
		t.Fatal("content must always be present, even empty")
	}
}
