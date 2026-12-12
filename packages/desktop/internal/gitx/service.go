package gitx

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"strings"

	"github.com/woxQAQ/pulls.review/packages/desktop/internal/locate"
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

// RepoRoot is the project's current worktree path: all a cache key needs, with no `git`
// run at all. Resolving it through a diff would make every page load pay for one.
func (s *GitService) RepoRoot(projectID string) (string, error) {
	return s.root(projectID)
}

// Fingerprint is the cheap staleness probe the page compares with a cached diff's head:
// the head commit for a commit or a range (a `rev-parse`, never a diff), or for the
// working tree a hash of WorktreeProbe - the same formula the payload's worktree sha
// uses, so a cached diff and its probe agree by construction.
func (s *GitService) Fingerprint(ctx context.Context, projectID, target string) (string, error) {
	root, err := s.root(projectID)
	if err != nil {
		return "", err
	}
	parsed, err := ParseTarget(target)
	if err != nil {
		return "", err
	}
	switch parsed.Kind {
	case TargetCommit:
		return revParse(ctx, root, parsed.Rev)
	case TargetRange:
		return revParse(ctx, root, parsed.Head)
	}
	base, ok := Try(ctx, root, "rev-parse", "--verify", "-q", "HEAD")
	if !ok || strings.TrimSpace(base) == "" {
		if base, err = emptyTree(ctx, root); err != nil {
			return "", err
		}
	} else {
		base = strings.TrimSpace(base)
	}
	probe, err := WorktreeProbe(ctx, root, base)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256([]byte(probe))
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
