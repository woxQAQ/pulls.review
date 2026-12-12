package gitx_test

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/woxQAQ/pulls.review/packages/desktop/internal/gitx"
	"github.com/woxQAQ/pulls.review/packages/desktop/internal/locate"
	"github.com/woxQAQ/pulls.review/packages/desktop/internal/testrepo"
)

// The working tree diff must include untracked files without touching the user's index:
// a review never changes what the next commit would contain.
func TestResolveDiffsWorktreeIncludesUntracked(t *testing.T) {
	ctx := context.Background()
	dir := testrepo.Init(t)
	testrepo.Write(t, dir, "a.txt", "one\ntwo\n")
	testrepo.Write(t, dir, "fresh.txt", "new file\n")

	diff, err := gitx.ResolveDiffs(ctx, dir, "")
	if err != nil {
		t.Fatal(err)
	}
	if diff.Head != "" {
		t.Fatalf("a worktree diff has no head commit, got %q", diff.Head)
	}
	if diff.Base == "" {
		t.Fatal("a worktree diff is against HEAD")
	}
	if !strings.Contains(diff.RawDiff, "b/fresh.txt") {
		t.Fatalf("untracked file missing from the diff:\n%s", diff.RawDiff)
	}
	if status := testrepo.Run(t, dir, "status", "--porcelain"); !strings.Contains(status, "?? fresh.txt") {
		t.Fatalf("the review staged the user's untracked file: %q", status)
	}
}

// A same-size edit is the case a copied index gets wrong: git trusts the cached stat data,
// decides the file is untouched, and the review comes back empty. The diff is read from the
// base commit's own entry, so content decides.
func TestResolveDiffsWorktreeSeesASameSizeEdit(t *testing.T) {
	ctx := context.Background()
	dir := testrepo.Init(t)
	// Same length as the committed "one\n", so a stat cache that trusts size alone is enough
	// to hide the edit.
	testrepo.Write(t, dir, "a.txt", "two\n")

	for range 20 {
		diff, err := gitx.ResolveDiffs(ctx, dir, "")
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(diff.RawDiff, "+two") {
			t.Fatalf("the edit is missing from the diff:\n%s", diff.RawDiff)
		}
	}
}

func TestResolveDiffsRangeUsesMergeBase(t *testing.T) {
	ctx := context.Background()
	dir := testrepo.Init(t)
	testrepo.Run(t, dir, "checkout", "-qb", "feature")
	testrepo.Write(t, dir, "feature.txt", "feature\n")
	testrepo.Run(t, dir, "add", ".")
	testrepo.Run(t, dir, "commit", "-qm", "feature work")

	testrepo.Run(t, dir, "checkout", "-q", "main")
	testrepo.Write(t, dir, "main.txt", "main\n")
	testrepo.Run(t, dir, "add", ".")
	testrepo.Run(t, dir, "commit", "-qm", "main work")
	mergeBase := testrepo.Run(t, dir, "merge-base", "main", "feature")

	diff, err := gitx.ResolveDiffs(ctx, dir, "main...feature")
	if err != nil {
		t.Fatal(err)
	}
	if diff.Base != mergeBase {
		t.Fatalf("base should be the merge base %s, got %s", mergeBase, diff.Base)
	}
	if diff.RawDiff == "" || strings.Contains(diff.RawDiff, "main.txt") {
		t.Fatalf("a merge-base range shows only what the branch added:\n%s", diff.RawDiff)
	}
	if len(diff.Commits) != 1 || diff.Commits[0].Message != "feature work" {
		t.Fatalf("commits = %+v", diff.Commits)
	}
}

func TestResolveDiffsUnbornHeadDiffsAgainstEmptyTree(t *testing.T) {
	ctx := context.Background()
	dir := testrepo.InitEmpty(t)
	testrepo.Write(t, dir, "first.txt", "hello\n")
	testrepo.Run(t, dir, "add", ".")

	diff, err := gitx.ResolveDiffs(ctx, dir, "")
	if err != nil {
		t.Fatal(err)
	}
	if diff.Base == "" || !strings.Contains(diff.RawDiff, "b/first.txt") {
		t.Fatalf("base=%q diff=%q", diff.Base, diff.RawDiff)
	}
}

// The fingerprint is what a cached diff is compared against: a commit's sha, or — for the
// working tree — a hash of the base and the diff, which is core's formula.
func TestFingerprint(t *testing.T) {
	ctx := context.Background()
	dir := testrepo.Init(t)
	service := &gitx.GitService{Locator: fixedLocator{dir}}

	clean, err := service.Fingerprint(ctx, "p", "")
	if err != nil {
		t.Fatal(err)
	}
	if again, err := service.Fingerprint(ctx, "p", ""); err != nil || again != clean {
		t.Fatalf("an untouched working tree keeps its fingerprint: %q, %q (%v)", clean, again, err)
	}
	testrepo.Write(t, dir, "a.txt", "one\ntwo\n")
	changed, err := service.Fingerprint(ctx, "p", "")
	if err != nil {
		t.Fatal(err)
	}
	if changed == clean {
		t.Fatal("an edited file must change the working tree's fingerprint")
	}
	if !strings.HasPrefix(changed, gitx.WorktreePrefix) {
		t.Fatalf("a working tree's side is named by %q, got %q", gitx.WorktreePrefix, changed)
	}

	// The fingerprint and the payload's worktree sha are one value: the frontend names a
	// cached diff by hashing the probe ResolveDiffs returns, and the staleness check
	// compares this fingerprint against that name.
	diff, err := gitx.ResolveDiffs(ctx, dir, "")
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256([]byte(diff.Probe))
	if want := gitx.WorktreePrefix + hex.EncodeToString(sum[:]); changed != want {
		t.Fatalf("the fingerprint is the probe's hash: %q, want %q", changed, want)
	}

	head := testrepo.Run(t, dir, "rev-parse", "HEAD")
	commit, err := service.Fingerprint(ctx, "p", "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	if commit != head {
		t.Fatalf("a commit's fingerprint is its sha: %q, want %q", commit, head)
	}
}

func TestLoadFile(t *testing.T) {
	ctx := context.Background()
	dir := testrepo.Init(t)
	head := testrepo.Run(t, dir, "rev-parse", "HEAD")
	testrepo.Write(t, dir, "a.txt", "one\ntwo\n")
	service := &gitx.GitService{Locator: fixedLocator{dir}}

	worktree := gitx.WorktreePrefix + "anything"
	content, err := service.LoadFile(ctx, "p", "a.txt", worktree)
	if err != nil || content == nil || *content != "one\ntwo\n" {
		t.Fatalf("worktree file = %v, %v", content, err)
	}
	committed, err := service.LoadFile(ctx, "p", "a.txt", head)
	if err != nil || committed == nil || *committed != "one\n" {
		t.Fatalf("committed file = %v, %v", committed, err)
	}
	missing, err := service.LoadFile(ctx, "p", "gone.txt", head)
	if err != nil || missing != nil {
		t.Fatalf("a file that is not there reads as nil, got %v, %v", missing, err)
	}
	if _, err := service.LoadFile(ctx, "p", "../escape.txt", worktree); !errors.Is(err, gitx.ErrInvalidTarget) {
		t.Fatalf("a path outside the repository must be refused, got %v", err)
	}
}

// A link inside the repository that points out of it is not a file of the review.
func TestLoadFileRefusesSymlinkEscape(t *testing.T) {
	ctx := context.Background()
	dir := testrepo.Init(t)
	outside := filepath.Join(t.TempDir(), "secret.txt")
	if err := os.WriteFile(outside, []byte("secret\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(dir, "link.txt")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	service := &gitx.GitService{Locator: fixedLocator{dir}}
	if content, err := service.LoadFile(ctx, "p", "link.txt", gitx.WorktreePrefix+"x"); err == nil {
		t.Fatalf("a symlink out of the repository must be refused, read %q", deref(content))
	}
}

func deref(value *string) string {
	if value == nil {
		return "<nil>"
	}
	return *value
}

func TestParseTarget(t *testing.T) {
	cases := []struct {
		target string
		want   gitx.Target
	}{
		{"", gitx.Target{Kind: gitx.TargetWorktree}},
		{"main", gitx.Target{Kind: gitx.TargetCommit, Rev: "main"}},
		{"HEAD~2", gitx.Target{Kind: gitx.TargetCommit, Rev: "HEAD~2"}},
		{"main...feat", gitx.Target{Kind: gitx.TargetRange, Base: "main", Head: "feat", MergeBase: true}},
		{"main..feat", gitx.Target{Kind: gitx.TargetRange, Base: "main", Head: "feat"}},
		{"...feat", gitx.Target{Kind: gitx.TargetRange, Base: "HEAD", Head: "feat", MergeBase: true}},
	}
	for _, test := range cases {
		got, err := gitx.ParseTarget(test.target)
		if err != nil {
			t.Fatalf("%q: %v", test.target, err)
		}
		if got != test.want {
			t.Fatalf("%q = %+v, want %+v", test.target, got, test.want)
		}
	}
	if _, err := gitx.ParseTarget("--upload-pack=evil"); !errors.Is(err, gitx.ErrInvalidTarget) {
		t.Fatalf("an option-shaped revision must be refused, got %v", err)
	}
}

type fixedLocator struct{ path string }

func (l fixedLocator) Locate(string) (locate.Location, error) {
	return locate.Location{ID: "p", Path: l.path}, nil
}
