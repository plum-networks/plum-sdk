// todo-mcp: the smallest service whose tasks an AI client can use through
// the box's /mcp endpoint (manifest.mcp). Build for the box with
//
//	GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -o todo-svc .
//
// The box starts one copy per user, so the task file in the app's data
// directory belongs to that user alone.
package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"sync"
	"time"

	"github.com/plum-networks/plum-sdk/plumsvc"
)

type Task struct {
	ID      string     `json:"id"`
	Title   string     `json:"title"`
	Due     *time.Time `json:"due,omitempty"`
	Done    bool       `json:"done"`
	Created time.Time  `json:"created"`
}

type store struct {
	mu    sync.Mutex
	path  string
	tasks []Task
}

func openStore(dir string) (*store, error) {
	s := &store{path: filepath.Join(dir, "tasks.json")}
	b, err := os.ReadFile(s.path)
	if errors.Is(err, os.ErrNotExist) {
		return s, nil
	}
	if err != nil {
		return nil, err
	}
	return s, json.Unmarshal(b, &s.tasks)
}

func (s *store) save() error {
	b, err := json.Marshal(s.tasks)
	if err != nil {
		return err
	}
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.path)
}

func (s *store) routes(mux *http.ServeMux) {
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })

	mux.HandleFunc("POST /mcp/add_task", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Title string     `json:"title"`
			Due   *time.Time `json:"due"`
		}
		if err := plumsvc.DecodeToolArgs(r, &in); err != nil {
			plumsvc.WriteToolError(w, err.Error())
			return
		}
		if in.Title == "" {
			plumsvc.WriteToolError(w, "A task needs a title.")
			return
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		t := Task{ID: strconv.FormatInt(time.Now().UnixNano(), 36), Title: in.Title, Due: in.Due, Created: time.Now().UTC()}
		s.tasks = append(s.tasks, t)
		if err := s.save(); err != nil {
			plumsvc.WriteToolError(w, "The task could not be saved.")
			return
		}
		plumsvc.WriteToolJSON(w, t)
	})

	mux.HandleFunc("POST /mcp/list_tasks", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			IncludeDone bool `json:"include_done"`
		}
		if err := plumsvc.DecodeToolArgs(r, &in); err != nil {
			plumsvc.WriteToolError(w, err.Error())
			return
		}
		s.mu.Lock()
		out := []Task{}
		for _, t := range s.tasks {
			if in.IncludeDone || !t.Done {
				out = append(out, t)
			}
		}
		s.mu.Unlock()
		sort.SliceStable(out, func(i, j int) bool {
			if (out[i].Due == nil) != (out[j].Due == nil) {
				return out[i].Due != nil
			}
			return out[i].Due != nil && out[i].Due.Before(*out[j].Due)
		})
		plumsvc.WriteToolJSON(w, map[string]any{"tasks": out})
	})

	mux.HandleFunc("POST /mcp/complete_task", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			ID string `json:"id"`
		}
		if err := plumsvc.DecodeToolArgs(r, &in); err != nil {
			plumsvc.WriteToolError(w, err.Error())
			return
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		for i := range s.tasks {
			if s.tasks[i].ID == in.ID {
				s.tasks[i].Done = true
				if err := s.save(); err != nil {
					plumsvc.WriteToolError(w, "The task could not be saved.")
					return
				}
				plumsvc.WriteToolText(w, fmt.Sprintf("Done: %s", s.tasks[i].Title))
				return
			}
		}
		plumsvc.WriteToolError(w, "No task with that id. Call list_tasks for the ids.")
	})
}

func main() {
	s, err := openStore(plumsvc.AppDataDir())
	if err != nil {
		log.Fatal(err)
	}
	mux := http.NewServeMux()
	s.routes(mux)
	ln, err := net.Listen("unix", plumsvc.ServeSocket())
	if err != nil {
		log.Fatal(err)
	}
	log.Fatal(http.Serve(ln, mux))
}
