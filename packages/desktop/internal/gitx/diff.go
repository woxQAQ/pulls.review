package gitx

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// WorktreePrefix marks the synthetic sha of a working tree's side of a diff. It is the
// same prefix core uses (`@pulls.review/core/local-payload`), and must be: the view
// decides whether a full file comes from disk or from `git cat-file` by it.
const WorktreePrefix = "worktree:"

// ErrInvalidTarget is a target `git` would read as an option, or one it cannot resolve.
var ErrInvalidTarget = errors.New("invalid review target")

// Diff is a resolved local diff, exactly what the payload composer needs: everything
// else (ref names, the working tree's sha, parsing) is core's job on the other side.
type Diff struct {
	// Repo is the worktree root the diff was taken in.
	Repo string `json:"repo"`
	// Target is the git revision syntax the caller asked for, echoed back.
	Target string `json:"target"`
	// Base is the commit the diff is against.
	Base string `json:"base"`
	// Head is the commit under review; "" for the working tree.
	Head string `json:"head"`
	// Title is the commit subject, "Working tree", or the range as written.
	Title string `json:"title"`
	// Commits are the commits under review, oldest first; none for the working tree.
	Commits []Commit `json:"commits"`
	// RawDiff is `git diff` output with DiffArgs pinned to it.
	RawDiff string `json:"rawDiff"`
	// Probe is the working tree's cheap identity (see WorktreeProbe); empty for a
	// commit or a range, whose head sha names them.
	Probe string `json:"probe"`
}

// TargetKind is what a target string means, decided the way core's `parseTarget` does.
type TargetKind string

// The kinds of target git revision syntax produces.
const (
	TargetWorktree TargetKind = "worktree"
	TargetCommit   TargetKind = "commit"
	TargetRange    TargetKind = "range"
)

// Target is a parsed local review target.
type Target struct {
	Kind TargetKind
	// Rev is the commit for TargetCommit.
	Rev string
	// Base and Head are a range's sides; MergeBase is `A...B` rather than `A..B`.
	Base      string
	Head      string
	MergeBase bool
}

func revision(rev, target string) (string, error) {
	// Passed to git as an argument: never let a revision read as an option.
	if strings.HasPrefix(rev, "-") {
		return "", fmt.Errorf("%w: revision %q in %q", ErrInvalidTarget, rev, target)
	}
	// As in git, an empty side of a range means HEAD.
	if rev == "" {
		return "HEAD", nil
	}
	return rev, nil
}

// ParseTarget reads git revision syntax: `”` is the working tree, `A...B` a merge-base
// range, `A..B` a tree diff, anything else one commit.
func ParseTarget(target string) (Target, error) {
	text := strings.TrimSpace(target)
	if text == "" {
		return Target{Kind: TargetWorktree}, nil
	}
	for _, separator := range []string{"...", ".."} {
		at := strings.Index(text, separator)
		if at < 0 {
			continue
		}
		base, err := revision(text[:at], target)
		if err != nil {
			return Target{}, err
		}
		head, err := revision(text[at+len(separator):], target)
		if err != nil {
			return Target{}, err
		}
		return Target{Kind: TargetRange, Base: base, Head: head, MergeBase: separator == "..."}, nil
	}
	rev, err := revision(text, target)
	if err != nil {
		return Target{}, err
	}
	return Target{Kind: TargetCommit, Rev: rev}, nil
}

func revParse(ctx context.Context, root, rev string) (string, error) {
	out, err := Run(ctx, root, nil, "rev-parse", "--verify", rev+"^{commit}")
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(out), nil
}

// emptyTree is the sha of an empty tree in this repository's object format, so a diff
// against a repository with no commits still has a base.
func emptyTree(ctx context.Context, root string) (string, error) {
	out, err := Run(ctx, root, nil, "hash-object", "-t", "tree", os.DevNull)
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(out), nil
}

// worktreeDiff diffs the working tree against `base` with untracked files included.
//
// The index is a throwaway one read from `base` itself, never a copy of the user's: git
// trusts a copied entry's stat cache, and a worktree file that shares the cached size and
// timestamps can then be reported as unchanged, which makes the diff come back empty.
// Reading the base commit leaves no stat data at all, so every path is compared by content.
// Untracked files are marked intent-to-add so they show up as additions; tracked ones are
// left alone, since `-N` on a modification would hide it instead.
func worktreeDiff(ctx context.Context, root, base string) (string, error) {
	dir, err := os.MkdirTemp("", "pulls-review-")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(dir)
	env := map[string]string{"GIT_INDEX_FILE": filepath.Join(dir, "index")}
	if _, err := Run(ctx, root, env, "read-tree", base); err != nil {
		return "", err
	}
	untracked, err := Run(ctx, root, env, "ls-files", "--others", "--exclude-standard", "-z")
	if err != nil {
		return "", err
	}
	paths := make([]string, 0, 8)
	for _, path := range strings.Split(untracked, "\x00") {
		if path != "" {
			paths = append(paths, path)
		}
	}
	if len(paths) > 0 {
		// Through a file: a work tree can have more untracked paths than an argument list holds.
		list := filepath.Join(dir, "untracked")
		if err := os.WriteFile(list, []byte(strings.Join(paths, "\x00")+"\x00"), 0o600); err != nil {
			return "", err
		}
		if _, err := Run(ctx, root, env, "add", "--intent-to-add", "--pathspec-from-file="+list, "--pathspec-file-nul"); err != nil {
			return "", err
		}
	}
	return Run(ctx, root, env, diffArgs(base, "--")...)
}

// WorktreeProbe is the working tree's cheap, content-sensitive identity: the base, then
// every path `git status` names with its size and mtime appended. The real index's stat
// cache makes the status read fast even on a huge checkout (unlike worktreeDiff's
// throwaway index, which re-hashes every file), and the appended stats make a second edit
// of the same file move the probe. A path that vanishes mid-read is recorded as `!`
// rather than failing.
//
// The string is byte-for-byte what core's `worktreeProbe` builds in Node: the payload's
// worktree sha and the fingerprint are one formula, whatever host runs `git`.
func WorktreeProbe(ctx context.Context, root, base string) (string, error) {
	out, err := Run(ctx, root, nil, "-c", "core.quotePath=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all")
	if err != nil {
		return "", err
	}
	parts := []string{base}
	for _, entry := range strings.Split(out, "\x00") {
		if entry == "" {
			continue
		}
		if info, err := os.Lstat(filepath.Join(root, entry[3:])); err == nil {
			parts = append(parts, fmt.Sprintf("%s|%d|%d", entry, info.Size(), info.ModTime().UnixNano()))
		} else {
			parts = append(parts, entry+"|!")
		}
	}
	return strings.Join(parts, "\n"), nil
}

// ResolveDiffs runs a target the way core's `createLocalSource` does: resolve the ends,
// then diff them. `Head` is "" for the working tree.
func ResolveDiffs(ctx context.Context, root, target string) (*Diff, error) {
	parsed, err := ParseTarget(target)
	if err != nil {
		return nil, err
	}
	diff := &Diff{Repo: root, Target: target, Commits: []Commit{}}
	switch parsed.Kind {
	case TargetWorktree:
		head, ok := Try(ctx, root, "rev-parse", "--verify", "-q", "HEAD")
		if ok && strings.TrimSpace(head) != "" {
			diff.Base = strings.TrimSpace(head)
		} else {
			if diff.Base, err = emptyTree(ctx, root); err != nil {
				return nil, err
			}
		}
		diff.Title = "Working tree"
		if diff.Probe, err = WorktreeProbe(ctx, root, diff.Base); err != nil {
			return nil, err
		}
		if diff.RawDiff, err = worktreeDiff(ctx, root, diff.Base); err != nil {
			return nil, err
		}

	case TargetCommit:
		sha, err := revParse(ctx, root, parsed.Rev)
		if err != nil {
			return nil, err
		}
		diff.Head = sha
		if parent, ok := Try(ctx, root, "rev-parse", "--verify", "-q", sha+"^"); ok && strings.TrimSpace(parent) != "" {
			diff.Base = strings.TrimSpace(parent)
		} else if diff.Base, err = emptyTree(ctx, root); err != nil {
			return nil, err
		}
		if diff.Commits, err = Commits(ctx, root, "-1", sha); err != nil {
			return nil, err
		}
		if len(diff.Commits) > 0 {
			diff.Title = firstLine(diff.Commits[0].Message)
		}
		if diff.Title == "" {
			diff.Title = target
		}
		if diff.RawDiff, err = Run(ctx, root, nil, diffArgs(diff.Base, diff.Head, "--")...); err != nil {
			return nil, err
		}

	case TargetRange:
		head, err := revParse(ctx, root, parsed.Head)
		if err != nil {
			return nil, err
		}
		diff.Head = head
		if parsed.MergeBase {
			baseRev, err := revParse(ctx, root, parsed.Base)
			if err != nil {
				return nil, err
			}
			out, err := Run(ctx, root, nil, "merge-base", baseRev, head)
			if err != nil {
				return nil, err
			}
			diff.Base = strings.TrimSpace(out)
		} else if diff.Base, err = revParse(ctx, root, parsed.Base); err != nil {
			return nil, err
		}
		diff.Title = target
		if diff.Commits, err = Commits(ctx, root, diff.Base+".."+diff.Head); err != nil {
			return nil, err
		}
		if diff.RawDiff, err = Run(ctx, root, nil, diffArgs(diff.Base, diff.Head, "--")...); err != nil {
			return nil, err
		}
	}
	if diff.Commits == nil {
		diff.Commits = []Commit{}
	}
	return diff, nil
}

func firstLine(text string) string {
	if at := strings.IndexByte(text, '\n'); at >= 0 {
		return text[:at]
	}
	return text
}

// Inside reports whether `path` resolves to something within `root`, symlinks included,
// and returns the cleaned absolute path. Anything a page or an agent names goes through
// it: a `..` or a link out of the repository is not a file of the review.
func Inside(root, path string) (string, error) {
	resolved := path
	if !filepath.IsAbs(resolved) {
		resolved = filepath.Join(root, resolved)
	}
	resolved = filepath.Clean(resolved)
	relative, err := filepath.Rel(root, resolved)
	if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) || filepath.IsAbs(relative) {
		return "", fmt.Errorf("%w: %s is outside %s", ErrInvalidTarget, path, root)
	}
	// A link inside the repository can still point out of it; compare the real paths.
	if real, err := filepath.EvalSymlinks(resolved); err == nil {
		if realRoot, err := filepath.EvalSymlinks(root); err == nil {
			relative, err := filepath.Rel(realRoot, real)
			if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
				return "", fmt.Errorf("%w: %s is outside %s", ErrInvalidTarget, path, root)
			}
		}
	}
	return resolved, nil
}

// ReadFile reads one side of a diff's file: from disk when `sha` names the working tree,
// else from the commit's tree. `nil` when the file does not exist there.
func ReadFile(ctx context.Context, root, path, sha string) (*string, error) {
	if strings.HasPrefix(sha, WorktreePrefix) {
		resolved, err := Inside(root, path)
		if err != nil {
			return nil, err
		}
		data, err := os.ReadFile(resolved)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil, nil
			}
			return nil, err
		}
		content := string(data)
		return &content, nil
	}
	object := sha + ":" + path
	if _, ok := Try(ctx, root, "cat-file", "-e", object); !ok {
		return nil, nil
	}
	out, err := Run(ctx, root, nil, "cat-file", "blob", object)
	if err != nil {
		return nil, err
	}
	return &out, nil
}
