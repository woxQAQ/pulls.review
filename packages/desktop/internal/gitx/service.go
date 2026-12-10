package gitx

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"strings"

	"github.com/antfu/pulls.review/packages/desktop/internal/locate"
)

// GitService answers a page's questions about one registered project by running `git` in
// that project's current worktree. Its methods are bound to the page (`gitService` in the
// generated client); the worktree is named by project id, never by a path from the page.
type GitService struct {
	Locator locate.Locator
	// CommitCount is how many recent commits `RepoInfo` lists. Zero means 10, as the CLI.
	CommitCount int
}

func (s *GitService) root(projectID string) (string, error) {
	location, err := s.Locator.Locate(projectID)
	if err != nil {
		return "", err
	}
	return location.Path, nil
}

// RepoInfo is what the project rail and the ref picker show for a project: its branches,
// tags, recent commits, worktrees, uncommitted change count and GitHub remote.
func (s *GitService) RepoInfo(ctx context.Context, projectID string) (*RepoInfo, error) {
	root, err := s.root(projectID)
	if err != nil {
		return nil, err
	}
	count := s.CommitCount
	if count <= 0 {
		count = 10
	}
	return ReadRepoInfo(ctx, root, count)
}

// ResolveAndDiff resolves a target in git revision syntax (`”` is the working tree) and
// returns the raw diff plus its metadata. The page composes the payload from it, so the
// parsing, truncation and blob shas stay in `@pulls.review/core`.
func (s *GitService) ResolveAndDiff(ctx context.Context, projectID, target string) (*Diff, error) {
	root, err := s.root(projectID)
	if err != nil {
		return nil, err
	}
	return ResolveDiffs(ctx, root, target)
}

// Fingerprint is the cheap staleness probe the page compares with a cached diff's head:
// the head commit, or for the working tree a hash of the base and the diff itself.
func (s *GitService) Fingerprint(ctx context.Context, projectID, target string) (string, error) {
	root, err := s.root(projectID)
	if err != nil {
		return "", err
	}
	diff, err := ResolveDiffs(ctx, root, target)
	if err != nil {
		return "", err
	}
	if diff.Head != "" {
		return diff.Head, nil
	}
	// The same formula as core's `localDiffEnds`: a new commit can leave the remaining
	// working-tree diff text unchanged, so the base is part of the hash.
	sum := sha256.Sum256([]byte(diff.Base + "\n" + diff.RawDiff))
	return WorktreePrefix + hex.EncodeToString(sum[:]), nil
}

// LoadFile reads one side of a diff's file in full. `sha` is the payload's blob or commit
// sha; a working tree's synthetic sha reads the file from disk. The path is refused if it
// leaves the repository.
func (s *GitService) LoadFile(ctx context.Context, projectID, path, sha string) (*string, error) {
	root, err := s.root(projectID)
	if err != nil {
		return nil, err
	}
	return ReadFile(ctx, root, path, sha)
}

// IsBranch reports whether `name` is a local branch of the project, so the app opens it as
// `/branch/<name>` rather than as a commit.
func (s *GitService) IsBranch(ctx context.Context, projectID, name string) (bool, error) {
	root, err := s.root(projectID)
	if err != nil {
		return false, err
	}
	if strings.HasPrefix(name, "-") {
		return false, nil
	}
	_, ok := Try(ctx, root, "show-ref", "--verify", "-q", "refs/heads/"+name)
	return ok, nil
}
