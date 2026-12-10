package acp_test

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"
)

// The fake ACP agent is this test binary, re-executed: `TestFakeAgent` does nothing in a
// normal run, and speaks the protocol when the service spawns it. Running a real process
// over real stdio is the point - it exercises the transport, the sandbox's callbacks and
// the turn's stream exactly as a coding agent would.
const fakeAgentEnv = "PULLS_REVIEW_FAKE_AGENT"

func TestFakeAgent(t *testing.T) {
	if os.Getenv(fakeAgentEnv) != "1" {
		t.Skip("the fake ACP agent only runs as a child process")
	}
	runFakeAgent()
}

type rpcMessage struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type fakeAgent struct {
	out     *bufio.Writer
	mu      sync.Mutex
	nextID  int64
	pending map[string]chan rpcMessage
}

func runFakeAgent() {
	agent := &fakeAgent{out: bufio.NewWriter(os.Stdout), pending: map[string]chan rpcMessage{}}
	decoder := json.NewDecoder(os.Stdin)
	for {
		var message rpcMessage
		if err := decoder.Decode(&message); err != nil {
			return
		}
		if message.Method == "" {
			agent.deliver(message)
			continue
		}
		// Handlers run in their own goroutine so this loop keeps reading: a handler asks
		// the client questions, and their answers arrive through it.
		go agent.handle(message)
	}
}

func (a *fakeAgent) deliver(message rpcMessage) {
	key := string(message.ID)
	a.mu.Lock()
	channel, ok := a.pending[key]
	delete(a.pending, key)
	a.mu.Unlock()
	if ok {
		channel <- message
	}
}

func (a *fakeAgent) write(value any) {
	a.mu.Lock()
	defer a.mu.Unlock()
	data, err := json.Marshal(value)
	if err != nil {
		return
	}
	a.out.Write(data)
	a.out.WriteByte('\n')
	a.out.Flush()
}

func (a *fakeAgent) notify(method string, params any) {
	a.write(map[string]any{"jsonrpc": "2.0", "method": method, "params": params})
}

// request asks the client something and waits for its answer.
func (a *fakeAgent) request(method string, params any) (json.RawMessage, *rpcError) {
	a.mu.Lock()
	a.nextID++
	id := strconv.FormatInt(a.nextID, 10)
	channel := make(chan rpcMessage, 1)
	a.pending[id] = channel
	a.mu.Unlock()
	a.write(map[string]any{"jsonrpc": "2.0", "id": json.RawMessage(id), "method": method, "params": params})
	answer := <-channel
	return answer.Result, answer.Error
}

func (a *fakeAgent) handle(message rpcMessage) {
	switch message.Method {
	case "initialize":
		a.write(map[string]any{
			"jsonrpc": "2.0",
			"id":      message.ID,
			"result": map[string]any{
				"protocolVersion":   1,
				"agentCapabilities": map[string]any{"loadSession": false},
				"authMethods":       []any{},
			},
		})
	case "session/new":
		a.write(map[string]any{
			"jsonrpc": "2.0",
			"id":      message.ID,
			"result":  map[string]any{"sessionId": "fake-session", "configOptions": []any{}},
		})
	case "session/prompt":
		a.prompt(message)
	default:
		a.write(map[string]any{
			"jsonrpc": "2.0",
			"id":      message.ID,
			"error":   rpcError{Code: -32601, Message: "method not found: " + message.Method},
		})
	}
}

// prompt answers one turn while probing the client's read-only boundary, and reports what
// the boundary allowed as its answer's text.
func (a *fakeAgent) prompt(message rpcMessage) {
	var params struct {
		SessionID string `json:"sessionId"`
		Prompt    []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"prompt"`
	}
	if err := json.Unmarshal(message.Params, &params); err != nil {
		a.write(map[string]any{"jsonrpc": "2.0", "id": message.ID, "error": rpcError{Code: -32602, Message: err.Error()}})
		return
	}
	// The client's prompt is the review's order: patch, repository, and a file outside it.
	lines := strings.Split(strings.TrimSpace(params.Prompt[0].Text), "\n")
	patchPath, repoPath, outsidePath := "", "", ""
	if len(lines) > 0 {
		patchPath = lines[0]
	}
	if len(lines) > 1 {
		repoPath = lines[1]
	}
	if len(lines) > 2 {
		outsidePath = lines[2]
	}

	send := func(update map[string]any) {
		a.notify("session/update", map[string]any{"sessionId": params.SessionID, "update": update})
	}
	text := func(chunk string) {
		send(map[string]any{"sessionUpdate": "agent_message_chunk", "content": map[string]any{"type": "text", "text": chunk}})
	}

	send(map[string]any{"sessionUpdate": "agent_thought_chunk", "content": map[string]any{"type": "text", "text": "considering the diff"}})
	send(map[string]any{
		"sessionUpdate": "tool_call",
		"toolCallId":    "t1",
		"title":         "Read a.txt",
		"kind":          "read",
		"status":        "pending",
		"locations":     []any{map[string]any{"path": repoPath + "/a.txt"}},
	})

	report := func(label string, value string, allowed bool) {
		state := "denied"
		if allowed {
			state = "allowed"
		}
		text(fmt.Sprintf("%s=%s:%s\n", label, state, value))
	}

	// The patch is the one file outside a repository the agent may read.
	if result, failure := a.read(params.SessionID, patchPath); failure == nil {
		var content struct {
			Content string `json:"content"`
		}
		json.Unmarshal(result, &content)
		report("patch", strings.TrimSpace(content.Content), true)
	} else {
		report("patch", failure.Message, false)
	}
	// A file of the repository under review is readable.
	if result, failure := a.read(params.SessionID, repoPath+"/a.txt"); failure == nil {
		var content struct {
			Content string `json:"content"`
		}
		json.Unmarshal(result, &content)
		report("inside", strings.TrimSpace(content.Content), true)
	} else {
		report("inside", failure.Message, false)
	}
	// Anything outside it is not, and neither is writing.
	if _, failure := a.read(params.SessionID, outsidePath); failure == nil {
		report("outside", "read", true)
	} else {
		report("outside", failure.Message, false)
	}
	if _, failure := a.request("fs/write_text_file", map[string]any{"sessionId": params.SessionID, "path": repoPath + "/a.txt", "content": "changed"}); failure == nil {
		report("write", "written", true)
	} else {
		report("write", failure.Message, false)
	}
	// Permission: editing is refused, reading is allowed. The client answers without
	// asking, so the decision is the option id it picked.
	text("permission-edit=" + a.permission(params.SessionID, "edit") + "\n")
	text("permission-read=" + a.permission(params.SessionID, "read") + "\n")

	a.write(map[string]any{"jsonrpc": "2.0", "id": message.ID, "result": map[string]any{"stopReason": "end_turn"}})
}

func (a *fakeAgent) read(sessionID, path string) (json.RawMessage, *rpcError) {
	return a.request("fs/read_text_file", map[string]any{"sessionId": sessionID, "path": path})
}

// permission asks to run a tool of `kind` and returns the option the client chose.
func (a *fakeAgent) permission(sessionID, kind string) string {
	result, failure := a.request("session/request_permission", map[string]any{
		"sessionId": sessionID,
		"toolCall": map[string]any{
			"toolCallId": "t-" + kind,
			"title":      kind + " something",
			"kind":       kind,
			"status":     "pending",
		},
		"options": []any{
			map[string]any{"optionId": "allow", "name": "Allow", "kind": "allow_once"},
			map[string]any{"optionId": "reject", "name": "Reject", "kind": "reject_once"},
		},
	})
	if failure != nil {
		return "error:" + failure.Message
	}
	// The response nests the outcome: `{"outcome":{"outcome":"selected","optionId":"…"}}`.
	var response struct {
		Outcome struct {
			Outcome  string `json:"outcome"`
			OptionID string `json:"optionId"`
		} `json:"outcome"`
	}
	json.Unmarshal(result, &response)
	if response.Outcome.Outcome == "cancelled" {
		return "cancelled"
	}
	return response.Outcome.OptionID
}
