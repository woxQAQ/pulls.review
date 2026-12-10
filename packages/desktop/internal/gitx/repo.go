package gitx

import (
	"context"
	"fmt"
	"path/filepath"
	"regexp"
	"strings"
)

// Commit is one commit a diff carries: the payload's history, oldest first.
type Commit struct {
	SHA     string `json:"sha"`
	Message string `json:"message"`
	Author  Author `json:"author"`
	Date    string `json:"date"`
}

// Author is a commit's author, as the payload names it.
type Author struct {
	Name string `json:"name"`
}

// DefaultBranch is what a branch is reviewed against, like the PR it would become:
// `origin/HEAD`'s branch when set, else `main`, else `master`.
type DefaultBranch struct {
	Name string `json:"name"`
	Ref  string `json:"ref"`
}

// Worktree is one checkout of a repository (`git worktree list`).
type Worktree struct {
	Path   string `json:"path"`
	Head   string `json:"head"`
	Branch string `json:"branch"`
	// Detached is a worktree whose HEAD is not a branch, and Bare a repository with no
	// checkout at all: neither can be reviewed as a worktree.
	Detached bool `json:"detached"`
	Bare     bool `json:"bare"`
	// Main is the repository's own checkout, the one `git worktree add` borrows from.
	Main bool `json:"main"`
}

// GithubRepo is the GitHub repository a remote points at.
type GithubRepo struct {
	Owner  string `json:"owner"`
	Repo   string `json:"repo"`
	Remote string `json:"remote"`
}

// RepoInfo is everything the project rail and the ref picker ask a repository for.
type RepoInfo struct {
	// Root is the worktree reviews run in.
	Root string `json:"root"`
	// CurrentBranch is "" on a detached HEAD.
	CurrentBranch string         `json:"currentBranch"`
	DefaultBranch *DefaultBranch `json:"defaultBranch"`
	Branches      []string       `json:"branches"`
	Tags          []string       `json:"tags"`
	// Commits are the newest commits on HEAD, newest first.
	Commits []Commit `json:"commits"`
	// DirtyFiles counts the paths `git status` reports, untracked included: the badge
	// the project rail shows for the working tree.
	DirtyFiles int         `json:"dirtyFiles"`
	Worktrees  []Worktree  `json:"worktrees"`
	Github     *GithubRepo `json:"github"`
}

// RootOf returns the top level of the repository `dir` is in.
func RootOf(ctx context.Context, dir string) (string, error) {
	out, err := Run(ctx, dir, nil, "rev-parse", "--show-toplevel")
	if err != nil {
		return "", fmt.Errorf("%s is not inside a git repository", dir)
	}
	return strings.TrimSpace(out), nil
}

// CommonDirOf returns the absolute git directory every worktree of `root` shares.
func CommonDirOf(ctx context.Context, root string) (string, error) {
	out, err := Run(ctx, root, nil, "rev-parse", "--git-common-dir")
	if err != nil {
		return "", err
	}
	common := strings.TrimSpace(out)
	if !filepath.IsAbs(common) {
		common = filepath.Join(root, common)
	}
	return filepath.Clean(common), nil
}

// CurrentBranch is "" on a detached HEAD.
func CurrentBranch(ctx context.Context, root string) string {
	out, ok := Try(ctx, root, "symbolic-ref", "--short", "-q", "HEAD")
	if !ok {
		return ""
	}
	return strings.TrimSpace(out)
}

// ResolveDefaultBranch compares against `origin/<name>` when it exists, since a local
// default branch is often stale. `nil` when neither is a branch here.
func ResolveDefaultBranch(ctx context.Context, root string) *DefaultBranch {
	candidates := []string{"main", "master"}
	if out, ok := Try(ctx, root, "symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"); ok {
		if name := strings.TrimPrefix(strings.TrimSpace(out), "origin/"); name != "" {
			candidates = []string{name}
		}
	}
	for _, name := range candidates {
		for _, ref := range []string{"origin/" + name, name} {
			if _, ok := Try(ctx, root, "rev-parse", "--verify", "-q", ref+"^{commit}"); ok {
				return &DefaultBranch{Name: name, Ref: ref}
			}
		}
	}
	return nil
}

// Worktrees lists every worktree of the repository `root` belongs to, the main one first.
func Worktrees(ctx context.Context, root string) ([]Worktree, error) {
	out, err := Run(ctx, root, nil, "worktree", "list", "--porcelain")
	if err != nil {
		return nil, err
	}
	worktrees := make([]Worktree, 0, 2)
	var current *Worktree
	flush := func() {
		if current != nil && current.Path != "" && !current.Bare {
			current.Main = len(worktrees) == 0
			worktrees = append(worktrees, *current)
		}
		current = nil
	}
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimRight(line, "\r")
		if line == "" {
			flush()
			continue
		}
		if strings.HasPrefix(line, "worktree ") {
			flush()
			current = &Worktree{Path: strings.TrimPrefix(line, "worktree ")}
			continue
		}
		if current == nil {
			continue
		}
		switch {
		case strings.HasPrefix(line, "HEAD "):
			current.Head = strings.TrimPrefix(line, "HEAD ")
		case strings.HasPrefix(line, "branch "):
			current.Branch = strings.TrimPrefix(strings.TrimPrefix(line, "branch "), "refs/heads/")
		case line == "detached":
			current.Detached = true
		case line == "bare":
			current.Bare = true
		}
	}
	flush()
	return worktrees, nil
}

// DirtyFiles counts the paths `git status` reports for the worktree at `root`.
func DirtyFiles(ctx context.Context, root string) int {
	out, ok := Try(ctx, root, "status", "--porcelain")
	if !ok {
		return 0
	}
	return len(Lines(out))
}

var remoteURL = regexp.MustCompile(`^(?:[a-z+]+://)?(?:[^@/]+@)?github\.com[:/]+([^/]+)/(.+?)(?:\.git)?/?$`)

// GithubRemote reads `origin`, else `upstream`, else any remote, as a GitHub repository.
// `nil` when none of them is one.
func GithubRemote(ctx context.Context, root string) *GithubRepo {
	out, ok := Try(ctx, root, "remote", "-v")
	if !ok {
		return nil
	}
	urls := map[string]string{}
	order := make([]string, 0, 4)
	for _, line := range Lines(out) {
		fields := strings.Fields(line)
		// `git remote -v` prints a fetch line and a push line per remote; the fetch URL
		// is the one that says where the repository is.
		if len(fields) < 2 || (len(fields) > 2 && fields[2] == "(push)") {
			continue
		}
		if _, seen := urls[fields[0]]; !seen {
			order = append(order, fields[0])
			urls[fields[0]] = fields[1]
		}
	}
	preferred := make([]string, 0, len(order))
	for _, name := range []string{"origin", "upstream"} {
		if _, ok := urls[name]; ok {
			preferred = append(preferred, name)
		}
	}
	for _, name := range order {
		if name != "origin" && name != "upstream" {
			preferred = append(preferred, name)
		}
	}
	for _, name := range preferred {
		match := remoteURL.FindStringSubmatch(strings.TrimSpace(urls[name]))
		if match == nil {
			continue
		}
		repo := strings.TrimSuffix(match[2], ".git")
		if repo == "" || match[1] == "" {
			continue
		}
		return &GithubRepo{Owner: match[1], Repo: repo, Remote: name}
	}
	return nil
}

// Commits reads a log range, oldest first. `%x00`/`%x1e` keep multi-line messages intact.
func Commits(ctx context.Context, root string, rangeArgs ...string) ([]Commit, error) {
	out, err := Run(ctx, root, nil, append([]string{"log", "--reverse", "--format=%H%x00%an%x00%aI%x00%B%x1e"}, append(rangeArgs, "--")...)...)
	if err != nil {
		return nil, err
	}
	return parseCommits(out), nil
}

// RecentCommits is HEAD's last `count` commits, newest first, without their bodies.
func RecentCommits(ctx context.Context, root string, count int) ([]Commit, error) {
	out, err := Run(ctx, root, nil, "log", fmt.Sprintf("-%d", count), "--format=%H%x00%an%x00%aI%x00%s%x1e")
	if err != nil {
		return nil, err
	}
	return parseCommits(out), nil
}

func parseCommits(out string) []Commit {
	commits := make([]Commit, 0, 4)
	for _, entry := range strings.Split(out, "\x1e") {
		entry = strings.TrimSpace(entry)
		if entry == "" {
			continue
		}
		parts := strings.Split(entry, "\x00")
		commit := Commit{}
		if len(parts) > 0 {
			commit.SHA = parts[0]
		}
		if len(parts) > 1 {
			commit.Author.Name = parts[1]
		}
		if len(parts) > 2 {
			commit.Date = parts[2]
		}
		if len(parts) > 3 {
			commit.Message = strings.TrimSpace(parts[3])
		}
		commits = append(commits, commit)
	}
	return commits
}

// ReadRepoInfo asks for everything the rail and the ref picker need, in one call.
func ReadRepoInfo(ctx context.Context, root string, commitCount int) (*RepoInfo, error) {
	worktrees, err := Worktrees(ctx, root)
	if err != nil {
		return nil, err
	}
	branches, _ := Try(ctx, root, "for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads")
	tags, _ := Try(ctx, root, "for-each-ref", "--sort=-creatordate", "--format=%(refname:short)", "refs/tags")
	commits, err := RecentCommits(ctx, root, commitCount)
	if err != nil {
		// A repository with no commits yet still has branches, tags and a worktree.
		commits = nil
	}
	return &RepoInfo{
		Root:          root,
		CurrentBranch: CurrentBranch(ctx, root),
		DefaultBranch: ResolveDefaultBranch(ctx, root),
		Branches:      Lines(branches),
		Tags:          Lines(tags),
		Commits:       commits,
		DirtyFiles:    DirtyFiles(ctx, root),
		Worktrees:     worktrees,
		Github:        GithubRemote(ctx, root),
	}, nil
}

// GitDirOf is one worktree's own git directory, holding its HEAD and index. It differs
// from CommonDirOf for a linked worktree (`<common>/worktrees/<name>`).
func GitDirOf(ctx context.Context, root string) string {
	out, err := Run(ctx, root, nil, "rev-parse", "--git-dir")
	if err != nil {
		return ""
	}
	dir := strings.TrimSpace(out)
	if !filepath.IsAbs(dir) {
		dir = filepath.Join(root, dir)
	}
	return filepath.Clean(dir)
}
