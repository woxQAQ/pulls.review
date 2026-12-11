package acp

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"
)

func TestToolOfAndToolUpdateOfPreservePreviews(t *testing.T) {
	name := "bash"
	call := &acpsdk.SessionUpdateToolCall{
		ToolCallId: "tc-1",
		Name:       &name,
		Title:      "Run git status",
		Kind:       acpsdk.ToolKindExecute,
		Status:     acpsdk.ToolCallStatusInProgress,
		RawInput:   json.RawMessage(`{"command":"git status --short"}`),
	}
	got := toolOf(call)
	if got.Name != "bash" || got.Title != "Run git status" {
		t.Fatalf("unexpected name/title: %+v", got)
	}
	if got.InputPreview != "git status --short" {
		t.Fatalf("InputPreview = %q", got.InputPreview)
	}
	if len(got.Paths) != 1 || got.Paths[0] != "git status --short" {
		t.Fatalf("Paths = %v", got.Paths)
	}

	var update acpsdk.SessionToolCallUpdate
	raw := `{
		"sessionUpdate": "tool_call_update",
		"toolCallId": "tc-1",
		"status": "failed",
		"rawInput": {"command": "git diff --stat"},
		"rawOutput": {"stderr": "fatal: not a git repository"}
	}`
	if err := json.Unmarshal([]byte(raw), &update); err != nil {
		t.Fatalf("unmarshal update: %v", err)
	}
	gotUpdate := toolUpdateOf(&update)
	if gotUpdate.Name != "" {
		t.Fatalf("expected omitted name to stay empty, got %q", gotUpdate.Name)
	}
	if gotUpdate.InputPreview != "git diff --stat" {
		t.Fatalf("InputPreview = %q", gotUpdate.InputPreview)
	}
	if gotUpdate.OutputPreview != "fatal: not a git repository" {
		t.Fatalf("OutputPreview = %q", gotUpdate.OutputPreview)
	}
	if gotUpdate.Error != "fatal: not a git repository" {
		t.Fatalf("Error = %q", gotUpdate.Error)
	}
}

func TestSessionUpdateForwardsStructuredPlan(t *testing.T) {
	var received []StreamUpdate
	sb := &sandbox{}
	sb.setEmit(func(u StreamUpdate) {
		received = append(received, u)
	})
	err := sb.SessionUpdate(context.Background(), acpsdk.SessionNotification{
		Update: acpsdk.SessionUpdate{
			Plan: &acpsdk.SessionUpdatePlan{
				Entries: []acpsdk.PlanEntry{
					{Content: "Scan manifest", Status: acpsdk.PlanEntryStatusCompleted},
					{Content: "Inspect auth diff", Status: acpsdk.PlanEntryStatusInProgress},
				},
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(received) != 1 {
		t.Fatalf("received = %d", len(received))
	}
	plan := received[0].Plan
	if len(plan) != 2 || plan[0].Content != "Scan manifest" || plan[0].Status != "completed" || plan[1].Status != "in_progress" {
		t.Fatalf("unexpected plan: %+v", plan)
	}
}

func TestTruncatePreviewRespectsRuneLimit(t *testing.T) {
	s := strings.Repeat("测", 10)
	got := truncatePreview(s, 4)
	if got != "测测测测…" {
		t.Fatalf("got %q", got)
	}
}
