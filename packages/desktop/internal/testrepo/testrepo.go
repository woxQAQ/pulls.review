// Package testrepo builds the small Git repositories the desktop backend's tests run
// against: a real repository, created by the real `git`, because that is what the code
// under test talks to.
package testrepo

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// Run executes git in `dir` and returns its trimmed output.
func Run(t testing.TB, dir string, args ...string) string {
	t.Helper()
	command := exec.Command("git", args...)
	command.Dir = dir
	command.Env = append(os.Environ(),
		"LC_ALL=C",
		"GIT_AUTHOR_DATE=2024-01-01T00:00:00Z",
		"GIT_COMMITTER_DATE=2024-01-01T00:00:00Z",
	)
	out, err := command.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

// Write writes a file, creating its directory.
func Write(t testing.TB, dir, name, content string) {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

// initRepository creates a repository whose default branch is `main`.
func initRepository(t testing.TB) string {
	t.Helper()
	dir := t.TempDir()
	Run(t, dir, "init", "-q", "-b", "main")
	Run(t, dir, "config", "user.email", "review@example.com")
	Run(t, dir, "config", "user.name", "Review")
	return dir
}

// Init creates a repository with one commit.
func Init(t testing.TB) string {
	t.Helper()
	dir := initRepository(t)
	Write(t, dir, "a.txt", "one\n")
	Run(t, dir, "add", ".")
	Run(t, dir, "commit", "-qm", "first commit")
	return dir
}

// InitEmpty creates a repository with no commits yet.
func InitEmpty(t testing.TB) string {
	t.Helper()
	return initRepository(t)
}

// AddWorktree checks `branch` out in a new worktree of `dir` and returns its path.
func AddWorktree(t testing.TB, dir, branch string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), branch)
	Run(t, dir, "worktree", "add", "-q", "-b", branch, path)
	return path
}
