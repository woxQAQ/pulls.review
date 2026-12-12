package creds_test

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/woxQAQ/pulls.review/packages/desktop/internal/creds"
)

// A token in the environment is what the app reads: it never stores one of its own, so
// pointing it at a different account is the environment's job, not Settings'.
func TestGithubTokenFromEnvironment(t *testing.T) {
	t.Setenv("GITHUB_TOKEN", "gh-token")
	t.Setenv("GH_TOKEN", "gh-cli-env-token")
	// No `gh` at all: the environment alone has to be enough.
	t.Setenv("PATH", t.TempDir())

	service := &creds.CredentialsService{}
	token := service.GithubToken()
	if token == nil || *token != "gh-token" {
		t.Fatalf("GITHUB_TOKEN wins: %v", token)
	}
}

func TestGithubTokenFallsBackToTheGhCliEnv(t *testing.T) {
	t.Setenv("GITHUB_TOKEN", "")
	t.Setenv("GH_TOKEN", "gh-cli-env-token")
	t.Setenv("PATH", t.TempDir())

	if token := (&creds.CredentialsService{}).GithubToken(); token == nil || *token != "gh-cli-env-token" {
		t.Fatalf("GH_TOKEN is used when GITHUB_TOKEN is unset: %v", token)
	}
}

// `gh auth login`'s token is the last resort, so a machine signed in with the CLI needs no
// configuration at all.
func TestGithubTokenFromTheGhCli(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the fake gh is a shell script")
	}
	t.Setenv("GITHUB_TOKEN", "")
	t.Setenv("GH_TOKEN", "")
	dir := t.TempDir()
	script := filepath.Join(dir, "gh")
	if err := os.WriteFile(script, []byte("#!/bin/sh\necho gh-auth-token\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)

	if token := (&creds.CredentialsService{}).GithubToken(); token == nil || *token != "gh-auth-token" {
		t.Fatalf("gh auth token is used: %v", token)
	}
}

// Nothing found is not an error: the app works without GitHub, it just has no PRs to list.
func TestGithubTokenWhenThereIsNone(t *testing.T) {
	t.Setenv("GITHUB_TOKEN", "")
	t.Setenv("GH_TOKEN", "")
	t.Setenv("PATH", t.TempDir())

	if token := (&creds.CredentialsService{}).GithubToken(); token != nil {
		t.Fatalf("token = %q, want nil", *token)
	}
}

// The reads are remembered so a page load does not run `gh` again; Refresh is how a user
// who signed in while the app was open asks for another look.
func TestRefreshForgetsTheToken(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	t.Setenv("GITHUB_TOKEN", "first")
	service := &creds.CredentialsService{}
	if token := service.GithubToken(); token == nil || *token != "first" {
		t.Fatalf("token = %v", token)
	}

	t.Setenv("GITHUB_TOKEN", "second")
	if token := service.GithubToken(); token == nil || *token != "first" {
		t.Fatalf("a remembered token is reused without Refresh: %v", token)
	}

	service.Refresh()
	if token := service.GithubToken(); token == nil || *token != "second" {
		t.Fatalf("Refresh reads the environment again: %v", token)
	}
}
