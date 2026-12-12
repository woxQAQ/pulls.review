package acp_test

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/woxQAQ/pulls.review/packages/desktop/internal/acp"
	"github.com/woxQAQ/pulls.review/packages/desktop/internal/locate"
	"github.com/woxQAQ/pulls.review/packages/desktop/internal/testrepo"
)

// fakeService registers the fake agent (this test binary, re-executed) as a custom agent,
// and points the service at one repository.
func fakeService(t *testing.T, repo string) *acp.Service {
	t.Helper()
	store, err := acp.OpenStore(filepath.Join(t.TempDir(), "agents.json"), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := store.SaveCustom(acp.CustomAgent{
		ID:      "fake",
		Name:    "Fake Agent",
		Command: os.Args[0],
		Args:    []string{"-test.run=TestFakeAgent"},
		Env:     []acp.EnvVar{{Name: fakeAgentEnv, Value: "1"}},
	}); err != nil {
		t.Fatal(err)
	}
	return &acp.Service{Store: store, Locator: fixedLocator{path: repo}}
}

// A whole review turn against a real ACP process: the agent's thoughts, text and tool calls
// reach the page, and every read it attempts outside the review is refused by the client.
func TestPromptStreamsAndKeepsTheReviewReadOnly(t *testing.T) {
	ctx := context.Background()
	repo := testrepo.Init(t)
	outside := filepath.Join(t.TempDir(), "outside.txt")
	if err := os.WriteFile(outside, []byte("not yours\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	service := fakeService(t, repo)
	defer service.CloseAll()

	patch := "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n"
	opened, err := service.Open(ctx, acp.OpenRequest{Agent: "custom:fake", ProjectID: "p", Patch: patch})
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	if opened.SessionID != "fake-session" {
		t.Fatalf("session id = %q", opened.SessionID)
	}
	if !strings.HasPrefix(opened.Cwd, repo) {
		t.Fatalf("a local diff runs in its repository: %q", opened.Cwd)
	}
	if _, err := os.Stat(opened.PatchPath); err != nil {
		t.Fatalf("the patch is written where the agent can read it: %v", err)
	}

	// The prompt names what the agent should probe: the patch, the repository, and a file
	// that is not part of the review.
	prompt := strings.Join([]string{opened.PatchPath, repo, outside}, "\n")
	var mu sync.Mutex
	events := make([]acp.StreamEvent, 0, 8)
	result, err := service.Prompt(ctx, opened.RunID, prompt, func(event acp.StreamEvent) {
		mu.Lock()
		defer mu.Unlock()
		events = append(events, event)
	})
	if err != nil {
		t.Fatalf("prompt: %v", err)
	}
	if result.StopReason != "done" {
		t.Fatalf("stop reason = %q (%s)", result.StopReason, result.Error)
	}

	mu.Lock()
	collected := append([]acp.StreamEvent(nil), events...)
	mu.Unlock()
	if last := collected[len(collected)-1]; last.Kind != "end" || last.StopReason != "done" {
		t.Fatalf("the turn ends with an end event: %+v", last)
	}

	kinds := map[string]int{}
	var answer strings.Builder
	for _, event := range collected {
		if event.Update == nil {
			continue
		}
		kinds[event.Update.Kind]++
		if event.Update.Kind == acp.UpdateText {
			answer.WriteString(event.Update.Text)
		}
		if event.Update.Kind == acp.UpdateTool && event.Update.Tool != nil && len(event.Update.Tool.Paths) == 0 {
			t.Fatalf("a tool call reports the files it touches: %+v", event.Update.Tool)
		}
	}
	if kinds[acp.UpdateThought] == 0 || kinds[acp.UpdateTool] == 0 || kinds[acp.UpdateText] == 0 {
		t.Fatalf("updates streamed = %v", kinds)
	}

	report := answer.String()
	for _, want := range []string{
		"patch=allowed:diff --git a/a.txt b/a.txt",
		"inside=allowed:one",
		"outside=denied",
		"write=denied",
		"permission-edit=reject",
		"permission-read=allow",
	} {
		if !strings.Contains(report, want) {
			t.Fatalf("the sandbox report is missing %q:\n%s", want, report)
		}
	}
	service.Close(opened.RunID)
	if _, err := os.Stat(opened.PatchPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("closing a session removes its patch: %v", err)
	}
}

// A scratch review - a GitHub diff with no checkout - runs where no repository is readable.
func TestScratchReviewRunsWithoutARepository(t *testing.T) {
	ctx := context.Background()
	repo := testrepo.Init(t)
	service := fakeService(t, repo)
	defer service.CloseAll()

	opened, err := service.Open(ctx, acp.OpenRequest{Agent: "custom:fake", Patch: "diff --git a/x b/x\n"})
	if err != nil {
		t.Fatal(err)
	}
	if strings.HasPrefix(opened.Cwd, repo) {
		t.Fatalf("a diff with no project must not run in a repository: %q", opened.Cwd)
	}
	var mu sync.Mutex
	var answer strings.Builder
	if _, err := service.Prompt(ctx, opened.RunID, strings.Join([]string{opened.PatchPath, repo, repo}, "\n"), func(event acp.StreamEvent) {
		mu.Lock()
		defer mu.Unlock()
		if event.Update != nil && event.Update.Kind == acp.UpdateText {
			answer.WriteString(event.Update.Text)
		}
	}); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	if !strings.Contains(answer.String(), "inside=denied") {
		t.Fatalf("nothing but the patch is readable:\n%s", answer.String())
	}
	if !strings.Contains(answer.String(), "patch=allowed") {
		t.Fatalf("the patch is readable:\n%s", answer.String())
	}
}

func TestPromptOnAClosedSessionReportsSessionLost(t *testing.T) {
	ctx := context.Background()
	service := fakeService(t, testrepo.Init(t))
	defer service.CloseAll()
	if _, err := service.Prompt(ctx, "not-a-run", "hello", nil); acp.CodeOf(err) != acp.CodeSessionLost {
		t.Fatalf("closed session error = %v (code %q)", err, acp.CodeOf(err))
	}
}

func TestOpenReportsAnAgentThatCannotRun(t *testing.T) {
	ctx := context.Background()
	service := fakeService(t, testrepo.Init(t))
	defer service.CloseAll()
	_, err := service.Open(ctx, acp.OpenRequest{Agent: "custom:missing"})
	if acp.CodeOf(err) != acp.CodeNotInstalled {
		t.Fatalf("unknown agent error = %v (code %q)", err, acp.CodeOf(err))
	}
}

// The Settings list is the registry (labelled with how each agent would run here) plus the
// user's own agents.
func TestListAgents(t *testing.T) {
	service := fakeService(t, testrepo.Init(t))
	agents := service.Agents()
	byID := map[string]acp.AgentInfo{}
	for _, agent := range agents {
		byID[agent.ID] = agent
	}
	custom, ok := byID["custom:fake"]
	if !ok || custom.Source != acp.SourceCustom {
		t.Fatalf("custom agent = %+v", custom)
	}
	opencode, ok := byID["acp:opencode"]
	if !ok {
		t.Fatal("the registry's agents are listed")
	}
	switch opencode.Source {
	case acp.SourcePath, acp.SourceManaged, acp.SourceInstallable, acp.SourceMissing:
	default:
		t.Fatalf("unexpected source %q", opencode.Source)
	}
	if opencode.Name == "" || opencode.Command == "" && opencode.Source != acp.SourceInstallable && opencode.Source != acp.SourceMissing {
		t.Fatalf("opencode = %+v", opencode)
	}
}

type fixedLocator struct{ path string }

func (l fixedLocator) Locate(id string) (locate.Location, error) {
	return locate.Location{ID: id, Path: l.path, CommonDir: filepath.Join(l.path, ".git")}, nil
}

// writeFakeTools puts package manager and runtime stubs on PATH that install the package they
// are given the way bun and npm do: a `node_modules` directory with the package's manifest and
// its entry script. The download stays out of the test, and so does the network.
func writeFakeTools(t *testing.T, tools ...string) string {
	t.Helper()
	dir := t.TempDir()
	for _, tool := range tools {
		script := fmt.Sprintf(`#!/bin/sh
# %[1]s: the last argument is the package to install, run in the install directory.
set -e
printf '%%s\n' "${0##*/}" >> "${0%%/*}/used.log"
package=""
for argument in "$@"; do package="$argument"; done
case "$package" in
  *@*) name="${package%%@*}"; version="@${package##*@}" ;;
  *) name="$package"; version="" ;;
esac
mkdir -p "node_modules/$name"
printf '{"name":"%%s","version":"1.0.0","bin":{"%%s":"cli.js"}}\n' "$name" "$(basename "$name")" > "node_modules/$name/package.json"
printf "console.log('acp agent %%s')\n" "$name$version" > "node_modules/$name/cli.js"
echo "installed $name$version"
`, tool)
		if err := os.WriteFile(filepath.Join(dir, tool), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	// PATH holds only these stubs: the point of the test is which tool the app finds, and a real
	// bun later on PATH would answer instead. The stubs themselves need `mkdir` and `basename`.
	for _, tool := range []string{"mkdir", "basename"} {
		real, err := exec.LookPath(tool)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(real, filepath.Join(dir, tool)); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", dir)
	return dir
}

// An agent the registry ships as an npm package is downloaded like any other: the package
// manager installs it into the app's cache, and what runs afterwards is that copy, not a
// `bunx` that re-resolves the package on every start.
func TestInstallAgentInstallsAnNpmPackage(t *testing.T) {
	writeFakeTools(t, "bun")
	bun, err := exec.LookPath("bun")
	if err != nil {
		t.Fatal(err)
	}
	store, err := acp.OpenStore(filepath.Join(t.TempDir(), "agents.json"), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	var steps []acp.DownloadProgress
	if err := store.InstallAgent(context.Background(), "acp:codex-acp", func(step acp.DownloadProgress) {
		steps = append(steps, step)
	}); err != nil {
		t.Fatalf("install: %v", err)
	}
	if len(steps) == 0 || steps[len(steps)-1].Kind != "done" {
		t.Fatalf("progress = %+v", steps)
	}

	var codex acp.AgentInfo
	for _, agent := range store.ListAgents() {
		if agent.ID == "acp:codex-acp" {
			codex = agent
		}
	}
	if codex.Source != acp.SourceManaged {
		t.Fatalf("source = %q, want %q (command %q)", codex.Source, acp.SourceManaged, codex.Command)
	}
	if !strings.HasPrefix(codex.Command, bun+" ") || !strings.HasSuffix(codex.Command, "cli.js") {
		t.Fatalf("command = %q, want the downloaded script run by %s", codex.Command, bun)
	}

	// What runs later is the installed copy: a start that fails to answer is a start, not
	// another download.
	service := &acp.Service{Store: store}
	opened, err := service.Open(context.Background(), acp.OpenRequest{Agent: "acp:codex-acp"})
	if err == nil {
		t.Fatalf("a console.log is not an ACP agent, so the session should fail: %+v", opened)
	}
	if !strings.Contains(err.Error(), "did not answer") && !strings.Contains(err.Error(), "refused") {
		t.Fatalf("err = %v", err)
	}
}

// Without bun, npm installs the package and node runs it: the same download, one tool down.
func TestInstallAgentInstallsAnNpmPackageWithoutBun(t *testing.T) {
	dir := writeFakeTools(t, "npm", "node")
	store, err := acp.OpenStore(filepath.Join(t.TempDir(), "agents.json"), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := store.InstallAgent(context.Background(), "acp:codex-acp", nil); err != nil {
		t.Fatalf("install with npm: %v", err)
	}
	// npm installed it, not a bun that is not there, and node is what the entry script runs on.
	used, err := os.ReadFile(filepath.Join(dir, "used.log"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(string(used)) != "npm" {
		t.Fatalf("installed with %q, want npm", strings.TrimSpace(string(used)))
	}
	for _, agent := range store.ListAgents() {
		if agent.ID == "acp:codex-acp" && !strings.HasPrefix(agent.Command, filepath.Join(dir, "node")+" ") {
			t.Fatalf("command = %q, want node running the installed script", agent.Command)
		}
	}
}

// Without bun or npm there is nothing to install with, and the list says so instead of
// offering a download that would fail.
func TestNpmAgentIsMissingWithoutARuntime(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	store, err := acp.OpenStore(filepath.Join(t.TempDir(), "agents.json"), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, agent := range store.ListAgents() {
		if agent.ID == "acp:codex-acp" && (agent.Source != acp.SourceMissing || agent.Installable) {
			t.Fatalf("codex-acp without bun or npm = %+v", agent)
		}
	}
	if err := store.InstallAgent(context.Background(), "acp:codex-acp", nil); err == nil {
		t.Fatal("installing an npm package without an installer should fail")
	}
}
