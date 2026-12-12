package acp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/woxQAQ/pulls.review/packages/desktop/internal/gitx"
)

// StreamEvent is one thing a prompt turn tells the page. The page turns these into its
// own transcript (`AgentMessage[]`) and progress steps
// (`packages/app/src/desktop/acp-runner.ts`), so this layer stays a protocol transport:
// nothing here knows what pi's message shapes look like or what a grouping is.
type StreamEvent struct {
	// Kind is "update" while the turn runs and "end" once it is over.
	Kind   string        `json:"kind"`
	Update *StreamUpdate `json:"update,omitempty"`
	// StopReason is "done", "error" or "aborted" on an "end" event.
	StopReason string `json:"stopReason,omitempty"`
	Error      string `json:"error,omitempty"`
	// Code is a coded error's stable code (`CodeSessionLost`, ...), for the page to act on.
	Code string `json:"code,omitempty"`
}

// Update kinds, mapped from ACP's `session/update` notifications.
const (
	UpdateText    = "text"
	UpdateThought = "thought"
	UpdateTool    = "tool"
	UpdatePlan    = "plan"
	UpdateNotice  = "notice"
)

// PlanEntry is one step of an agent's execution plan with its current status.
type PlanEntry struct {
	Content string `json:"content"`
	Status  string `json:"status,omitempty"`
}

// StreamUpdate is one piece of an agent's turn: a chunk of its answer, a step of its
// reasoning, a tool call it started or finished, its plan, or a notice for the user.
type StreamUpdate struct {
	Kind string `json:"kind"`
	// Text is a chunk of an answer, of a thought, or of a notice.
	Text string `json:"text,omitempty"`
	// Tool is set on tool updates.
	Tool *ToolUpdate `json:"tool,omitempty"`
	// Entries are a plan's steps, in order.
	Entries []string `json:"entries,omitempty"`
	// Plan carries structured plan entries with status alongside Entries.
	Plan []PlanEntry `json:"plan,omitempty"`
}

// ToolUpdate is one tool call, as the transcript shows it.
type ToolUpdate struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Title  string `json:"title"`
	Kind   string `json:"kind"`
	Status string `json:"status"`
	// Paths are the files the call touches, for the "reading" progress line.
	Paths []string `json:"paths"`
	// InputPreview summarizes rawInput (command, file path, search pattern, or compact JSON).
	InputPreview string `json:"inputPreview,omitempty"`
	// OutputPreview summarizes the tool's output content or rawOutput when available.
	OutputPreview string `json:"outputPreview,omitempty"`
	// Error carries the failure summary when Status is "failed".
	Error string `json:"error,omitempty"`
}

// Codes a failed run can carry; the page matches on them instead of parsing messages.
const (
	// CodeSessionLost: the agent no longer has the conversation (no `session/load`, or a
	// restarted process without one).
	CodeSessionLost = "agent-session-lost"
	// CodeNotInstalled: no runnable command for the chosen agent on this machine.
	CodeNotInstalled = "agent-not-installed"
	// CodeReadOnly: the agent asked to do something the desktop app never allows.
	CodeReadOnly = "agent-read-only"
	// CodeNoAnswer: the agent started but did not answer the handshake, so the turn ended
	// instead of waiting forever.
	CodeNoAnswer = "agent-no-answer"
)

// CodedError is an error the page acts on by its code. Go's error text crosses to the
// page as a message only, so the code rides in front of it: `[code] message`.
type CodedError struct {
	Code    string
	Message string
}

func (e *CodedError) Error() string { return fmt.Sprintf("[%s] %s", e.Code, e.Message) }

func coded(code, format string, args ...any) error {
	message := fmt.Sprintf(format, args...)
	if code == "" {
		return errors.New(message)
	}
	return &CodedError{Code: code, Message: message}
}

// CodeOf reads back the code of an error that is one, for a failed run's `end` event.
func CodeOf(err error) string {
	var e *CodedError
	if errors.As(err, &e) {
		return e.Code
	}
	return ""
}

// sandbox is the ACP client side: it relays the agent's updates to one prompt turn's
// stream, and enforces read-only access at the protocol level instead of trusting each
// agent's own flags.
//
// A local diff is reviewed in its repository, so the agent may read files under the
// worktree root. A GitHub diff has no checkout: the agent runs in a scratch directory
// holding nothing but the patch, so it cannot reach any other repository.
type sandbox struct {
	root      string
	patchPath string

	// mu guards the current turn's sink: updates arrive on the protocol's own goroutine
	// while a turn is being started and ended here.
	mu   sync.Mutex
	emit func(StreamUpdate)
}

var _ acpsdk.Client = (*sandbox)(nil)

// setEmit points the sandbox's updates at one turn's stream.
func (s *sandbox) setEmit(emit func(StreamUpdate)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.emit = emit
}

func (s *sandbox) update(u StreamUpdate) {
	s.mu.Lock()
	emit := s.emit
	s.mu.Unlock()
	if emit != nil {
		emit(u)
	}
}

// ReadTextFile serves a read only for a file of the review: the patch, or a file inside
// the repository. Symlinks are resolved, so a link cannot lead out of it.
func (s *sandbox) ReadTextFile(_ context.Context, params acpsdk.ReadTextFileRequest) (acpsdk.ReadTextFileResponse, error) {
	path, err := s.readable(params.Path)
	if err != nil {
		return acpsdk.ReadTextFileResponse{}, err
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return acpsdk.ReadTextFileResponse{}, err
	}
	content := string(data)
	if params.Line != nil || params.Limit != nil {
		content = sliceLines(content, params.Line, params.Limit)
	}
	return acpsdk.ReadTextFileResponse{Content: content}, nil
}

func (s *sandbox) readable(path string) (string, error) {
	if !filepath.IsAbs(path) {
		return "", acpsdk.NewInvalidParams(map[string]any{"error": "path must be absolute"})
	}
	cleaned := filepath.Clean(path)
	if s.patchPath != "" && cleaned == filepath.Clean(s.patchPath) {
		return cleaned, nil
	}
	if s.root == "" {
		return "", refused("%s is not part of this review", path)
	}
	if _, err := gitx.Inside(s.root, cleaned); err != nil {
		return "", refused("%s is outside the repository under review", path)
	}
	return cleaned, nil
}

func sliceLines(content string, line, limit *int64) string {
	lines := strings.Split(content, "\n")
	start := 0
	if line != nil && *line > 0 {
		start = min(int(*line-1), len(lines))
	}
	end := len(lines)
	if limit != nil && *limit > 0 {
		end = min(start+int(*limit), len(lines))
	}
	return strings.Join(lines[start:end], "\n")
}

// WriteTextFile always refuses: this app reviews code, it never edits it, and an agent
// that could write would break the promise that a review changes nothing.
func (s *sandbox) WriteTextFile(_ context.Context, params acpsdk.WriteTextFileRequest) (acpsdk.WriteTextFileResponse, error) {
	return acpsdk.WriteTextFileResponse{}, refused("%s is read-only: analysis never edits the repository", params.Path)
}

// refused answers a request the desktop app never allows. The agent is told why in the
// protocol's own error, so it can adapt instead of retrying a read it will not get.
func refused(format string, args ...any) error {
	return acpsdk.NewRequestError(-32000, "This review is read-only: "+fmt.Sprintf(format, args...), nil)
}

// RequestPermission answers a tool call's permission request without asking: reads,
// searches and fetches are allowed, anything that edits, deletes, moves or executes is
// refused. `read_only` agents therefore run unattended, and a write attempt fails loudly
// rather than prompting for a decision this app would never grant.
func (s *sandbox) RequestPermission(_ context.Context, params acpsdk.RequestPermissionRequest) (acpsdk.RequestPermissionResponse, error) {
	kind := "other"
	if value, ok := params.ToolCall.Kind.Value(); ok {
		kind = string(value)
	}
	allow := kind == string(acpsdk.ToolKindRead) || kind == string(acpsdk.ToolKindSearch) ||
		kind == string(acpsdk.ToolKindFetch) || kind == string(acpsdk.ToolKindThink)
	want := []acpsdk.PermissionOptionKind{acpsdk.PermissionOptionKindRejectOnce, acpsdk.PermissionOptionKindRejectAlways}
	if allow {
		want = []acpsdk.PermissionOptionKind{acpsdk.PermissionOptionKindAllowOnce, acpsdk.PermissionOptionKindAllowAlways}
	}
	for _, wanted := range want {
		for _, option := range params.Options {
			if option.Kind == wanted {
				return acpsdk.RequestPermissionResponse{Outcome: acpsdk.RequestPermissionOutcome{
					Selected: &acpsdk.RequestPermissionOutcomeSelected{OptionId: option.OptionId},
				}}, nil
			}
		}
	}
	return acpsdk.RequestPermissionResponse{Outcome: acpsdk.RequestPermissionOutcome{
		Cancelled: &acpsdk.RequestPermissionOutcomeCancelled{},
	}}, nil
}

// SessionUpdate relays the agent's own stream to the page.
func (s *sandbox) SessionUpdate(_ context.Context, params acpsdk.SessionNotification) error {
	update := params.Update
	switch {
	case update.AgentMessageChunk != nil:
		if text := textOfBlock(update.AgentMessageChunk.Content); text != "" {
			s.update(StreamUpdate{Kind: UpdateText, Text: text})
		}
	case update.AgentThoughtChunk != nil:
		if text := textOfBlock(update.AgentThoughtChunk.Content); text != "" {
			s.update(StreamUpdate{Kind: UpdateThought, Text: text})
		}
	case update.ToolCall != nil:
		s.update(StreamUpdate{Kind: UpdateTool, Tool: toolOf(update.ToolCall)})
	case update.ToolCallUpdate != nil:
		s.update(StreamUpdate{Kind: UpdateTool, Tool: toolUpdateOf(update.ToolCallUpdate)})
	case update.Plan != nil:
		entries := make([]string, 0, len(update.Plan.Entries))
		plan := make([]PlanEntry, 0, len(update.Plan.Entries))
		for _, entry := range update.Plan.Entries {
			entries = append(entries, entry.Content)
			plan = append(plan, PlanEntry{Content: entry.Content, Status: string(entry.Status)})
		}
		s.update(StreamUpdate{Kind: UpdatePlan, Entries: entries, Plan: plan})
	case update.Notice != nil:
		text := update.Notice.Title
		if update.Notice.Description != nil && *update.Notice.Description != "" {
			text += ": " + *update.Notice.Description
		}
		s.update(StreamUpdate{Kind: UpdateNotice, Text: text})
	}
	return nil
}

func textOfBlock(block acpsdk.ContentBlock) string {
	if block.Text != nil {
		return block.Text.Text
	}
	return ""
}

const (
	maxToolInputPreview  = 512
	maxToolOutputPreview = 4096
)

func toolOf(call *acpsdk.SessionUpdateToolCall) *ToolUpdate {
	name := call.Title
	if call.Name != nil && *call.Name != "" {
		name = *call.Name
	}
	output := outputPreviewOf(call.Content, call.RawOutput)
	tool := &ToolUpdate{
		ID:            string(call.ToolCallId),
		Name:          name,
		Title:         call.Title,
		Kind:          string(call.Kind),
		Status:        string(call.Status),
		Paths:         pathsOf(call.Locations, call.RawInput),
		InputPreview:  inputPreviewOf(call.RawInput),
		OutputPreview: output,
	}
	if tool.Status == string(acpsdk.ToolCallStatusFailed) && output != "" {
		tool.Error = truncatePreview(output, maxToolInputPreview)
	}
	return tool
}

func toolUpdateOf(update *acpsdk.SessionToolCallUpdate) *ToolUpdate {
	tool := &ToolUpdate{ID: string(update.ToolCallId), Paths: []string{}}
	if title, ok := update.Title.Value(); ok {
		tool.Title = title
		tool.Name = title
	}
	if name, ok := update.Name.Value(); ok && name != "" {
		tool.Name = name
	}
	if kind, ok := update.Kind.Value(); ok {
		tool.Kind = string(kind)
	}
	if status, ok := update.Status.Value(); ok {
		tool.Status = string(status)
	}
	var locations []acpsdk.ToolCallLocation
	if locs, ok := update.Locations.Value(); ok {
		locations = locs
	}
	var rawInput json.RawMessage
	if raw, ok := update.RawInput.Value(); ok {
		rawInput = raw
		tool.InputPreview = inputPreviewOf(raw)
	}
	tool.Paths = pathsOf(locations, rawInput)

	var content []acpsdk.ToolCallContent
	if c, ok := update.Content.Value(); ok {
		content = c
	}
	var rawOutput json.RawMessage
	if raw, ok := update.RawOutput.Value(); ok {
		rawOutput = raw
	}
	tool.OutputPreview = outputPreviewOf(content, rawOutput)
	if tool.Status == string(acpsdk.ToolCallStatusFailed) && tool.OutputPreview != "" {
		tool.Error = truncatePreview(tool.OutputPreview, maxToolInputPreview)
	}
	return tool
}

func inputPreviewOf(raw []byte) string {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" || trimmed == "{}" {
		return ""
	}
	for _, key := range []string{"command", "file_path", "filePath", "path", "pattern", "query", "url"} {
		if value, ok := rawJSONString(raw, key); ok && strings.TrimSpace(value) != "" {
			return truncatePreview(strings.TrimSpace(value), maxToolInputPreview)
		}
	}
	return truncatePreview(trimmed, maxToolInputPreview)
}

func outputPreviewOf(content []acpsdk.ToolCallContent, raw []byte) string {
	parts := make([]string, 0, len(content))
	for _, item := range content {
		if item.Content != nil {
			if text := strings.TrimSpace(textOfBlock(item.Content.Content)); text != "" {
				parts = append(parts, text)
			}
		} else if item.Diff != nil && item.Diff.Path != "" {
			parts = append(parts, item.Diff.Path)
		}
	}
	if len(parts) > 0 {
		return truncatePreview(strings.Join(parts, "\n"), maxToolOutputPreview)
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" || trimmed == "{}" {
		return ""
	}
	var asString string
	if err := json.Unmarshal(raw, &asString); err == nil {
		return truncatePreview(strings.TrimSpace(asString), maxToolOutputPreview)
	}
	for _, key := range []string{"error", "message", "output", "stdout", "stderr", "text", "content"} {
		if value, ok := rawJSONString(raw, key); ok && strings.TrimSpace(value) != "" {
			return truncatePreview(strings.TrimSpace(value), maxToolOutputPreview)
		}
	}
	return truncatePreview(trimmed, maxToolOutputPreview)
}

func truncatePreview(s string, maxChars int) string {
	runes := []rune(s)
	if len(runes) <= maxChars {
		return s
	}
	return string(runes[:maxChars]) + "…"
}

// pathsOf names the files a tool call touches: the locations ACP reports, plus the usual
// argument spellings of tools that report none.
func pathsOf(locations []acpsdk.ToolCallLocation, rawInput []byte) []string {
	paths := make([]string, 0, len(locations)+1)
	for _, location := range locations {
		if location.Path != "" {
			paths = append(paths, location.Path)
		}
	}
	if len(paths) > 0 || len(rawInput) == 0 {
		return paths
	}
	for _, key := range []string{"file_path", "filePath", "path", "pattern", "command"} {
		if value, ok := rawJSONString(rawInput, key); ok && value != "" {
			paths = append(paths, value)
			break
		}
	}
	return paths
}

// Terminal methods: the client advertises no terminal capability, so an agent that calls
// them anyway is answered "method not found" rather than given a shell.
func (*sandbox) CreateTerminal(context.Context, acpsdk.CreateTerminalRequest) (acpsdk.CreateTerminalResponse, error) {
	return acpsdk.CreateTerminalResponse{}, acpsdk.NewMethodNotFound("terminal/create")
}

func (*sandbox) TerminalOutput(context.Context, acpsdk.TerminalOutputRequest) (acpsdk.TerminalOutputResponse, error) {
	return acpsdk.TerminalOutputResponse{}, acpsdk.NewMethodNotFound("terminal/output")
}

func (*sandbox) ReleaseTerminal(context.Context, acpsdk.ReleaseTerminalRequest) (acpsdk.ReleaseTerminalResponse, error) {
	return acpsdk.ReleaseTerminalResponse{}, acpsdk.NewMethodNotFound("terminal/release")
}

func (*sandbox) WaitForTerminalExit(context.Context, acpsdk.WaitForTerminalExitRequest) (acpsdk.WaitForTerminalExitResponse, error) {
	return acpsdk.WaitForTerminalExitResponse{}, acpsdk.NewMethodNotFound("terminal/wait_for_exit")
}

func (*sandbox) KillTerminal(context.Context, acpsdk.KillTerminalRequest) (acpsdk.KillTerminalResponse, error) {
	return acpsdk.KillTerminalResponse{}, acpsdk.NewMethodNotFound("terminal/kill")
}

// Elicitation: a review runs unattended, so there is nobody to ask; declining keeps the
// agent on its read-only path instead of blocking on a form.
func (*sandbox) CreateElicitation(context.Context, acpsdk.CreateElicitationRequest) (acpsdk.CreateElicitationResponse, error) {
	return acpsdk.CreateElicitationResponse{Decline: &acpsdk.CreateElicitationDecline{Action: "decline"}}, nil
}

func (*sandbox) CompleteElicitation(context.Context, acpsdk.CompleteElicitationNotification) error {
	return nil
}

// rawJSONString reads one string field of a tool call's raw input, which every agent
// spells its own way.
func rawJSONString(raw []byte, key string) (string, bool) {
	var fields map[string]any
	if err := json.Unmarshal(raw, &fields); err != nil {
		return "", false
	}
	value, ok := fields[key].(string)
	return value, ok
}
