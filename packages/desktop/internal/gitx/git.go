// Package gitx runs `git` for the desktop app: the same commands, in the same shapes,
// as `packages/core/src/local` runs them in the CLI, so a diff reviewed in the app and
// one reviewed by the CLI are the same diff. Parsing stays in TypeScript
// (`@pulls.review/core/local-payload`); this package only asks Git questions.
package gitx

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"strings"
)

// maxOutput matches core's `execFile` buffer: big enough for any diff a reviewer opens.
const maxOutput = 512 << 20

// DiffArgs is pinned so `patch-parser` always reads the same shape: no colors, no
// external tools, plain prefixes, full blob shas, renames detected.
var DiffArgs = []string{
	"-c", "core.quotePath=false",
	"diff", "--no-color", "--no-ext-diff",
	"--src-prefix=a/", "--dst-prefix=b/", "--full-index", "-M",
}

// diffArgs copies DiffArgs with a target's ends appended, so a caller can never write
// into the shared slice.
func diffArgs(extra ...string) []string {
	return append(append(make([]string, 0, len(DiffArgs)+len(extra)), DiffArgs...), extra...)
}

// Run executes git without a shell and returns its stdout. The environment is the
// user's plus a C locale and no pager, so output parses the same everywhere.
func Run(ctx context.Context, cwd string, extraEnv map[string]string, args ...string) (string, error) {
	stdout, stderr, err := run(ctx, cwd, extraEnv, args...)
	if err != nil {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		message := strings.TrimSpace(stderr)
		if message == "" {
			message = err.Error()
		}
		return "", fmt.Errorf("git %s: %s", strings.Join(args, " "), message)
	}
	return stdout, nil
}

// Try is Run with a probe's error: git exiting non-zero is `false`, not an error.
func Try(ctx context.Context, cwd string, args ...string) (string, bool) {
	stdout, _, err := run(ctx, cwd, nil, args...)
	return stdout, err == nil
}

func run(ctx context.Context, cwd string, extraEnv map[string]string, args ...string) (string, string, error) {
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = cwd
	cmd.Env = append(os.Environ(), "LC_ALL=C", "GIT_PAGER=cat", "GIT_TERMINAL_PROMPT=0")
	for key, value := range extraEnv {
		cmd.Env = append(cmd.Env, key+"="+value)
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	if stdout.Len() > maxOutput {
		return "", stderr.String(), fmt.Errorf("git %s: output exceeded %d bytes", strings.Join(args, " "), maxOutput)
	}
	return stdout.String(), stderr.String(), err
}

// Lines splits a git listing into its non-empty, trimmed lines.
func Lines(out string) []string {
	lines := make([]string, 0, 8)
	for _, line := range strings.Split(out, "\n") {
		if line = strings.TrimSpace(line); line != "" {
			lines = append(lines, line)
		}
	}
	return lines
}
