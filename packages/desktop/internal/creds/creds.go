// Package creds reads the GitHub token the app reviews with: the user's environment
// first, then the GitHub CLI's login. Nothing is stored by the app itself.
package creds

import (
	"os"
	"os/exec"
	"strings"
	"sync"
)

// CredentialsService is bound to the page as `credentialsService`.
type CredentialsService struct {
	mu    sync.Mutex
	token string
	known bool
}

// GithubToken returns the token the app reads GitHub with, or nil when it found none.
// The result is read once and remembered; `Refresh` forgets it, for a user who signed in
// to `gh` while the app was open.
func (s *CredentialsService) GithubToken() *string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.known {
		s.token = resolve()
		s.known = true
	}
	if s.token == "" {
		return nil
	}
	token := s.token
	return &token
}

// Refresh forgets the remembered token, so the next read looks again.
func (s *CredentialsService) Refresh() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.known = false
	s.token = ""
}

// resolve checks GITHUB_TOKEN and GH_TOKEN, then `gh auth token`.
func resolve() string {
	for _, name := range []string{"GITHUB_TOKEN", "GH_TOKEN"} {
		if value := strings.TrimSpace(os.Getenv(name)); value != "" {
			return value
		}
	}
	out, err := exec.Command("gh", "auth", "token").Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}
