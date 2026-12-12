package workspace_test

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/woxQAQ/pulls.review/packages/desktop/internal/locate"
	"github.com/woxQAQ/pulls.review/packages/desktop/internal/testrepo"
	"github.com/woxQAQ/pulls.review/packages/desktop/internal/workspace"
)

func service(t *testing.T) (*workspace.ProjectService, *workspace.Registry, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "projects.json")
	registry, err := workspace.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	return &workspace.ProjectService{Registry: registry}, registry, path
}

// A project is a repository, not a checkout: adding a second worktree points the existing
// project at it instead of listing the repository twice.
func TestAddGroupsWorktreesIntoOneProject(t *testing.T) {
	ctx := context.Background()
	projects, _, _ := service(t)
	repo := testrepo.Init(t)
	worktree := testrepo.AddWorktree(t, repo, "side")

	first, err := projects.Add(ctx, repo)
	if err != nil {
		t.Fatal(err)
	}
	second, err := projects.Add(ctx, worktree)
	if err != nil {
		t.Fatal(err)
	}
	if first.ID != second.ID {
		t.Fatalf("one repository, one project: %q and %q", first.ID, second.ID)
	}
	if second.Path != worktree {
		t.Fatalf("the project follows the checkout the user just added: %q", second.Path)
	}
	state, err := projects.List(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(state.Projects) != 1 {
		t.Fatalf("projects = %+v", state.Projects)
	}
	if state.Active != first.ID {
		t.Fatalf("adding a project makes it active: %q", state.Active)
	}
	if len(state.Projects[0].Worktrees) != 2 {
		t.Fatalf("both checkouts are listed: %+v", state.Projects[0].Worktrees)
	}
}

func TestListDescribesRepository(t *testing.T) {
	ctx := context.Background()
	projects, _, _ := service(t)
	repo := testrepo.Init(t)
	testrepo.Run(t, repo, "remote", "add", "origin", "git@github.com:woxQAQ/pulls.review.git")
	testrepo.Write(t, repo, "a.txt", "one\ntwo\n")

	project, err := projects.Add(ctx, repo)
	if err != nil {
		t.Fatal(err)
	}
	if project.Name != filepath.Base(repo) {
		t.Fatalf("name = %q", project.Name)
	}
	if project.CurrentBranch != "main" {
		t.Fatalf("branch = %q", project.CurrentBranch)
	}
	if project.DirtyFiles != 1 {
		t.Fatalf("dirty files = %d", project.DirtyFiles)
	}
	if project.Github == nil || project.Github.Owner != "woxQAQ" || project.Github.Repo != "pulls.review" {
		t.Fatalf("github = %+v", project.Github)
	}
	if project.CommonDir == "" {
		t.Fatal("a project knows the git directory its cache lives in")
	}
}

func TestPinSortsFirst(t *testing.T) {
	ctx := context.Background()
	projects, _, _ := service(t)
	older, err := projects.Add(ctx, testrepo.Init(t))
	if err != nil {
		t.Fatal(err)
	}
	newer, err := projects.Add(ctx, testrepo.Init(t))
	if err != nil {
		t.Fatal(err)
	}
	if err := projects.Pin(older.ID, true); err != nil {
		t.Fatal(err)
	}
	state, err := projects.List(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if state.Projects[0].ID != older.ID || state.Projects[1].ID != newer.ID {
		t.Fatalf("pinned first: %+v", []string{state.Projects[0].ID, state.Projects[1].ID})
	}
}

func TestSetWorktreeSwitchesCheckout(t *testing.T) {
	ctx := context.Background()
	projects, _, _ := service(t)
	repo := testrepo.Init(t)
	worktree := testrepo.AddWorktree(t, repo, "side")
	project, err := projects.Add(ctx, repo)
	if err != nil {
		t.Fatal(err)
	}
	switched, err := projects.SetWorktree(ctx, project.ID, worktree)
	if err != nil {
		t.Fatal(err)
	}
	if switched.Path != worktree || switched.CurrentBranch != "side" {
		t.Fatalf("switched = %+v", switched)
	}
	if _, err := projects.SetWorktree(ctx, project.ID, t.TempDir()); err == nil {
		t.Fatal("a directory that is not a worktree of the project is refused")
	}
}

func TestRemove(t *testing.T) {
	ctx := context.Background()
	projects, registry, _ := service(t)
	project, err := projects.Add(ctx, testrepo.Init(t))
	if err != nil {
		t.Fatal(err)
	}
	if err := projects.Remove(project.ID); err != nil {
		t.Fatal(err)
	}
	if err := projects.Remove(project.ID); err == nil {
		t.Fatal("removing an unknown project reports it")
	}
	if _, err := registry.Locate(project.ID); err == nil {
		t.Fatal("a removed project has no location")
	}
	state, err := projects.List(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(state.Projects) != 0 || state.Active != "" {
		t.Fatalf("state = %+v", state)
	}
}

// A repository that moved away stays listed and removable, instead of disappearing with
// the user's pin and order.
func TestMissingRepositoryStaysListed(t *testing.T) {
	ctx := context.Background()
	projects, _, _ := service(t)
	repo := testrepo.Init(t)
	project, err := projects.Add(ctx, repo)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(repo); err != nil {
		t.Fatal(err)
	}
	state, err := projects.List(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(state.Projects) != 1 || !state.Projects[0].Missing {
		t.Fatalf("state = %+v", state)
	}
	if state.Projects[0].ID != project.ID {
		t.Fatal("the entry keeps its id, so removing it still works")
	}
}

// The registry file is the app's memory between launches: pinned order, the active
// project and the checkout it showed.
func TestRegistrySurvivesRestart(t *testing.T) {
	ctx := context.Background()
	projects, _, path := service(t)
	repo := testrepo.Init(t)
	project, err := projects.Add(ctx, repo)
	if err != nil {
		t.Fatal(err)
	}
	if err := projects.Pin(project.ID, true); err != nil {
		t.Fatal(err)
	}

	reopened, err := workspace.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	restored := &workspace.ProjectService{Registry: reopened}
	state, err := restored.List(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if state.Active != project.ID || len(state.Projects) != 1 || !state.Projects[0].Pinned {
		t.Fatalf("state = %+v", state)
	}
	if state.Projects[0].Path != project.Path {
		t.Fatalf("path = %q", state.Projects[0].Path)
	}
}

// Adding a path that is not a repository is refused with a message, never registered.
func TestAddRejectsNonRepository(t *testing.T) {
	projects, _, _ := service(t)
	if _, err := projects.Add(context.Background(), t.TempDir()); err == nil {
		t.Fatal("a plain directory is not a project")
	}
}

// Locate is how every other service finds a project's files.
func TestLocate(t *testing.T) {
	ctx := context.Background()
	projects, registry, _ := service(t)
	repo := testrepo.Init(t)
	project, err := projects.Add(ctx, repo)
	if err != nil {
		t.Fatal(err)
	}
	location, err := registry.Locate(project.ID)
	if err != nil {
		t.Fatal(err)
	}
	if location.Path != repo || location.CommonDir != project.CommonDir {
		t.Fatalf("location = %+v", location)
	}
	if _, err := registry.Locate("nope"); err != locate.ErrProjectNotFound {
		t.Fatalf("unknown project: %v", err)
	}
}

var _ locate.Locator = (*workspace.Registry)(nil)
