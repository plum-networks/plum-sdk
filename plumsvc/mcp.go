package plumsvc

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
)

// AI tools (manifest.mcp).
//
// An app lists its tools in manifest.mcp. The box publishes them on its /mcp
// endpoint as "<manifest.id>.<name>" for AI clients the owner connected (for
// example Claude), and turns each call into a POST to the tool's path on this
// service: the arguments are the JSON body, and the usual identity headers
// arrive with HeaderVia set to "mcp" and HeaderTool to the tool's own name.
// Core strips every inbound X-Plum-* header first, so neither can be forged
// by the app's own web UI.
//
//	mux.HandleFunc("POST /mcp/add_task", func(w http.ResponseWriter, r *http.Request) {
//	    var in struct{ Title string `json:"title"` }
//	    if err := plumsvc.DecodeToolArgs(r, &in); err != nil {
//	        plumsvc.WriteToolError(w, err.Error())
//	        return
//	    }
//	    task := store.Add(plumsvc.CallerOf(r).UserID, in.Title)
//	    plumsvc.WriteToolJSON(w, task)
//	})
//
// A plain 2xx JSON answer also works without these helpers: the box passes it
// on as the tool's structured result. A non-2xx answer becomes an error the AI
// can read (its body, at most 4 KB). Answer within 30 s and 1 MB.

// Headers core sets on an AI tool call.
const (
	HeaderVia  = "X-Plum-Via"      // "mcp" on an AI tool call
	HeaderTool = "X-Plum-Mcp-Tool" // the tool's own name (manifest.mcp.tools[].name)
	// HeaderToolResult on the answer says its body is a whole ToolResult.
	HeaderToolResult = "X-Plum-Mcp-Result"
)

// MaxToolArgs is the most DecodeToolArgs reads.
const MaxToolArgs = 1 << 20

// ToolCallOf reports the tool an AI client is calling, ok=false when the
// request did not come from the box's /mcp endpoint.
func ToolCallOf(r *http.Request) (tool string, ok bool) {
	if r.Header.Get(HeaderVia) != "mcp" {
		return "", false
	}
	return r.Header.Get(HeaderTool), true
}

// DecodeToolArgs reads a tool call's arguments into v. Unknown fields are an
// error, so a model that guessed a parameter name learns it at once.
func DecodeToolArgs(r *http.Request, v any) error {
	dec := json.NewDecoder(io.LimitReader(r.Body, MaxToolArgs))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		if errors.Is(err, io.EOF) {
			return errors.New("the tool needs its arguments as a JSON object")
		}
		return fmt.Errorf("bad arguments: %v", err)
	}
	return nil
}

// ToolContent is one MCP content block. Only text is built here; other
// kinds (image, resource_link) can be set field by field.
type ToolContent struct {
	Type     string `json:"type"`
	Text     string `json:"text,omitempty"`
	Data     string `json:"data,omitempty"`
	MimeType string `json:"mimeType,omitempty"`
	URI      string `json:"uri,omitempty"`
	Name     string `json:"name,omitempty"`
}

// Text is a text content block.
func Text(s string) ToolContent { return ToolContent{Type: "text", Text: s} }

// ToolResult is a whole MCP tool result.
type ToolResult struct {
	Content           []ToolContent `json:"content"`
	StructuredContent any           `json:"structuredContent,omitempty"`
	IsError           bool          `json:"isError,omitempty"`
}

// WriteToolResult answers a tool call with res as it stands.
func WriteToolResult(w http.ResponseWriter, res ToolResult) {
	if res.Content == nil {
		res.Content = []ToolContent{}
	}
	body, err := json.Marshal(res)
	if err != nil {
		http.Error(w, "plumsvc: could not encode the tool result", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set(HeaderToolResult, "1")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(body)
}

// WriteToolText answers with one text block.
func WriteToolText(w http.ResponseWriter, text string) {
	WriteToolResult(w, ToolResult{Content: []ToolContent{Text(text)}})
}

// WriteToolError answers with an error the AI reads and can act on, such as
// "No task with that id". It is a tool error, not a protocol error: the model
// sees it and may try again differently.
func WriteToolError(w http.ResponseWriter, msg string) {
	WriteToolResult(w, ToolResult{Content: []ToolContent{Text(msg)}, IsError: true})
}

// WriteToolJSON answers with v as the structured result, and the same JSON
// as text for clients that read only text. If the tool declares an
// outputSchema, v must match it.
func WriteToolJSON(w http.ResponseWriter, v any) {
	raw, err := json.Marshal(v)
	if err != nil {
		WriteToolError(w, "The app could not encode its answer.")
		return
	}
	WriteToolResult(w, ToolResult{Content: []ToolContent{Text(string(raw))}, StructuredContent: json.RawMessage(raw)})
}
