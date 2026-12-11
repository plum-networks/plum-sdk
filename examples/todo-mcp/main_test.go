package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func call(t *testing.T, mux *http.ServeMux, path, body string) map[string]any {
	t.Helper()
	r := httptest.NewRequest("POST", path, strings.NewReader(body))
	r.Header.Set("X-Plum-Via", "mcp")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, r)
	var out map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("%s: %v (%s)", path, err, rec.Body)
	}
	return out
}

func TestAddListComplete(t *testing.T) {
	s, err := openStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	s.routes(mux)

	later := call(t, mux, "/mcp/add_task", `{"title":"Study for the exam","due":"2026-12-13T15:00:00+09:00"}`)
	call(t, mux, "/mcp/add_task", `{"title":"Buy milk","due":"2026-12-12T09:00:00+09:00"}`)
	call(t, mux, "/mcp/add_task", `{"title":"Someday"}`)
	if bad := call(t, mux, "/mcp/add_task", `{"name":"x"}`); bad["isError"] != true {
		t.Fatalf("an unknown argument should be an error the model reads: %v", bad)
	}

	list := call(t, mux, "/mcp/list_tasks", `{}`)["structuredContent"].(map[string]any)["tasks"].([]any)
	var titles []string
	for _, x := range list {
		titles = append(titles, x.(map[string]any)["title"].(string))
	}
	if strings.Join(titles, "|") != "Buy milk|Study for the exam|Someday" {
		t.Fatalf("soonest first, undated last: %v", titles)
	}

	id := later["structuredContent"].(map[string]any)["id"].(string)
	if done := call(t, mux, "/mcp/complete_task", `{"id":"`+id+`"}`); done["isError"] == true {
		t.Fatalf("complete: %v", done)
	}
	if n := len(call(t, mux, "/mcp/list_tasks", `{}`)["structuredContent"].(map[string]any)["tasks"].([]any)); n != 2 {
		t.Fatalf("a done task leaves the open list, got %d", n)
	}
	if n := len(call(t, mux, "/mcp/list_tasks", `{"include_done":true}`)["structuredContent"].(map[string]any)["tasks"].([]any)); n != 3 {
		t.Fatalf("include_done lists it, got %d", n)
	}
	if missing := call(t, mux, "/mcp/complete_task", `{"id":"nope"}`); missing["isError"] != true {
		t.Fatalf("an unknown id is an error: %v", missing)
	}

	again, err := openStore(s.path[:len(s.path)-len("/tasks.json")])
	if err != nil || len(again.tasks) != 3 {
		t.Fatalf("tasks survive a restart: %v %d", err, len(again.tasks))
	}
}
