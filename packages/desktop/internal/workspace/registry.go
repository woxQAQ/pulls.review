// Package workspace is the app's project registry: which local repositories the user
// opened, in what order, and which one the window is showing. A project is a repository,
// not a directory: every worktree of it belongs to the same project, so a review follows
// the user's checkout instead of asking them to add it again.
package workspace

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"

	"github.com/woxQAQ/pulls.review/packages/desktop/internal/gitx"
	"github.com/woxQAQ/pulls.review/packages/desktop/internal/locate"
)

// Project is one registered repository, as the project rail shows it.
type Project struct {
	// ID is derived from the repository's git directory, so every worktree of one
	// repository has the same id and adding another worktree never adds a second project.
	ID string `json:"id"`
	// Path is the worktree reviews run in: the one the user added or switched to.
	Path string `json:"path"`
	// Name is the worktree directory's name, what the rail labels the project with.
	Name string `json:"name"`
	// CommonDir is the shared git directory; project-level caches live under it.
	CommonDir     string              `json:"commonDir"`
	Pinned        bool                `json:"pinned"`
	CurrentBranch string              `json:"currentBranch"`
	DefaultBranch *gitx.DefaultBranch `json:"defaultBranch"`
	// DirtyFiles is how many paths have uncommitted changes here.
	DirtyFiles int              `json:"dirtyFiles"`
	Github     *gitx.GithubRepo `json:"github"`
	Worktrees  []gitx.Worktree  `json:"worktrees"`
	// Missing marks a registered repository that is no longer on disk (moved, deleted,
	// an unmounted volume): it stays listed so the user can remove it, but cannot open.
	Missing bool `json:"missing"`
}

// State is the whole registry, as the rail reads it.
type State struct {
	// Active is the project the window shows, "" when the user has none open.
	Active   string    `json:"active"`
	Projects []Project `json:"projects"`
}

// Entry is one project as `projects.json` stores it: identity and preferences only.
// Everything else (branches, worktrees, remotes) is asked of git on every read, so a
// repository that moved on since the app last ran is never described by a stale file.
type Entry struct {
	ID      string `json:"id"`
	Path    string `json:"path"`
	Pinned  bool   `json:"pinned"`
	AddedAt string `json:"addedAt"`
	UsedAt  string `json:"usedAt"`
}

type registryFile struct {
	Version  int     `json:"version"`
	Active   string  `json:"active,omitempty"`
	Projects []Entry `json:"projects"`
}

const registryVersion = 1

// Registry is the persisted project list. Safe for concurrent use: every bound method
// runs on its own goroutine.
type Registry struct {
	mu      sync.Mutex
	path    string
	active  string
	entries []Entry
	// commonDirs memoizes `git rev-parse --git-common-dir` per worktree path.
	commonDirs map[string]string
}

// Open reads the registry at `path`, creating nothing until something is saved.
func Open(path string) (*Registry, error) {
	registry := &Registry{path: path, commonDirs: map[string]string{}}
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return registry, nil
		}
		return nil, err
	}
	var file registryFile
	if err := json.Unmarshal(data, &file); err != nil {
		return nil, fmt.Errorf("projects.json: %w", err)
	}
	registry.active = file.Active
	registry.entries = file.Projects
	return registry, nil
}

// Save writes the registry. It is called while `mu` is held.
func (r *Registry) save() error {
	file := registryFile{Version: registryVersion, Active: r.active, Projects: r.entries}
	data, err := json.MarshalIndent(file, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(r.path), 0o755); err != nil {
		return err
	}
	temp, err := os.CreateTemp(filepath.Dir(r.path), ".projects-*.json")
	if err != nil {
		return err
	}
	if _, err := temp.Write(append(data, '\n')); err != nil {
		temp.Close()
		os.Remove(temp.Name())
		return err
	}
	if err := temp.Close(); err != nil {
		os.Remove(temp.Name())
		return err
	}
	return os.Rename(temp.Name(), r.path)
}

// Entries is a copy of the stored list, and the active project's id when it is still
// registered.
func (r *Registry) Entries() (string, []Entry) {
	r.mu.Lock()
	defer r.mu.Unlock()
	active := r.active
	if _, ok := r.find(active); !ok {
		active = ""
	}
	return active, append([]Entry(nil), r.entries...)
}

// Locate resolves a project id to its current worktree and shared git directory.
func (r *Registry) Locate(projectID string) (locate.Location, error) {
	r.mu.Lock()
	entry, ok := r.find(projectID)
	if !ok {
		r.mu.Unlock()
		return locate.Location{}, locate.ErrProjectNotFound
	}
	commonDir, known := r.commonDirs[entry.Path]
	r.mu.Unlock()
	if !known {
		resolved, err := gitx.CommonDirOf(context.Background(), entry.Path)
		if err != nil {
			return locate.Location{}, fmt.Errorf("project %s is not available: %w", projectID, err)
		}
		commonDir = resolved
		r.mu.Lock()
		r.commonDirs[entry.Path] = commonDir
		r.mu.Unlock()
	}
	return locate.Location{ID: entry.ID, Path: entry.Path, CommonDir: commonDir}, nil
}

// find is a lookup by id; the caller holds `mu`.
func (r *Registry) find(projectID string) (Entry, bool) {
	for _, entry := range r.entries {
		if entry.ID == projectID {
			return entry, true
		}
	}
	return Entry{}, false
}

// IDFor is a repository's project id: the git directory's path, hashed so the id is a
// stable, path-safe name that a cache key or a URL can carry.
func IDFor(commonDir string) string {
	sum := sha256.Sum256([]byte(filepath.Clean(commonDir)))
	return hex.EncodeToString(sum[:])[:12]
}

// PickDirectory asks the user for a directory with a native dialog; "" when they cancel.
// Injected by `main`, so this package needs no desktop API and tests need no dialog.
type PickDirectory func(ctx context.Context) (string, error)

// ProjectService is the bound service: `projectService` in the generated client.
type ProjectService struct {
	Registry *Registry
	// Pick is the native directory picker behind `PickAndAdd`.
	Pick PickDirectory
	// OnActive is called after the active project or its worktree changed, so the
	// watcher can point at the new one.
	OnActive func(projectID string)
}

func (s *ProjectService) notify(projectID string) {
	if s.OnActive != nil {
		s.OnActive(projectID)
	}
}

// describe asks git what a stored entry is now: name, branch, dirty count, worktrees,
// GitHub remote. A repository that is gone is described as missing rather than dropped.
func describe(ctx context.Context, entry Entry) Project {
	project := Project{ID: entry.ID, Path: entry.Path, Name: filepath.Base(entry.Path), Pinned: entry.Pinned}
	root, err := gitx.RootOf(ctx, entry.Path)
	if err != nil {
		project.Missing = true
		return project
	}
	project.Path = root
	project.Name = filepath.Base(root)
	if commonDir, err := gitx.CommonDirOf(ctx, root); err == nil {
		project.CommonDir = commonDir
	}
	info, err := gitx.ReadRepoInfo(ctx, root, 10)
	if err != nil {
		project.Missing = true
		return project
	}
	project.CurrentBranch = info.CurrentBranch
	project.DefaultBranch = info.DefaultBranch
	project.DirtyFiles = info.DirtyFiles
	project.Github = info.Github
	project.Worktrees = info.Worktrees
	return project
}

// List is the whole registry, pinned first, then most recently used.
func (s *ProjectService) List(ctx context.Context) (*State, error) {
	active, entries := s.Registry.Entries()
	sorted := append([]Entry(nil), entries...)
	sort.SliceStable(sorted, func(i, j int) bool {
		if sorted[i].Pinned != sorted[j].Pinned {
			return sorted[i].Pinned
		}
		return sorted[i].UsedAt > sorted[j].UsedAt
	})
	// Describing a project is a dozen `git` runs; the projects owe each other nothing, so
	// they are described together rather than one registry-length queue of processes.
	projects := make([]Project, len(sorted))
	var wg sync.WaitGroup
	for index, entry := range sorted {
		wg.Add(1)
		go func() {
			defer wg.Done()
			projects[index] = describe(ctx, entry)
		}()
	}
	wg.Wait()
	return &State{Active: active, Projects: projects}, nil
}

// Add registers the repository `path` is in - or, for a path inside one, its root. Adding
// another worktree of a repository already registered points that project at it.
func (s *ProjectService) Add(ctx context.Context, path string) (*Project, error) {
	root, err := gitx.RootOf(ctx, path)
	if err != nil {
		return nil, err
	}
	commonDir, err := gitx.CommonDirOf(ctx, root)
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC().Format(time.RFC3339)
	s.Registry.mu.Lock()
	id := IDFor(commonDir)
	entry, exists := s.Registry.find(id)
	if exists {
		entry.Path = root
		entry.UsedAt = now
		for index := range s.Registry.entries {
			if s.Registry.entries[index].ID == id {
				s.Registry.entries[index] = entry
			}
		}
	} else {
		entry = Entry{ID: id, Path: root, AddedAt: now, UsedAt: now}
		s.Registry.entries = append(s.Registry.entries, entry)
	}
	s.Registry.active = id
	s.Registry.commonDirs[root] = commonDir
	err = s.Registry.save()
	s.Registry.mu.Unlock()
	if err != nil {
		return nil, err
	}
	project := describe(ctx, entry)
	s.notify(project.ID)
	return &project, nil
}

// PickAndAdd asks for a directory with the system's picker, then adds it. `nil` when the
// user cancels.
func (s *ProjectService) PickAndAdd(ctx context.Context) (*Project, error) {
	if s.Pick == nil {
		return nil, errors.New("no directory picker in this build")
	}
	path, err := s.Pick(ctx)
	if err != nil || path == "" {
		return nil, err
	}
	return s.Add(ctx, path)
}

// Remove forgets a project. Nothing on disk is touched.
func (s *ProjectService) Remove(projectID string) error {
	s.Registry.mu.Lock()
	kept := make([]Entry, 0, len(s.Registry.entries))
	for _, entry := range s.Registry.entries {
		if entry.ID != projectID {
			kept = append(kept, entry)
		}
	}
	if len(kept) == len(s.Registry.entries) {
		s.Registry.mu.Unlock()
		return locate.ErrProjectNotFound
	}
	if removed, ok := s.Registry.find(projectID); ok {
		delete(s.Registry.commonDirs, removed.Path)
	}
	s.Registry.entries = kept
	if s.Registry.active == projectID {
		s.Registry.active = ""
	}
	err := s.Registry.save()
	s.Registry.mu.Unlock()
	if err != nil {
		return err
	}
	s.notify(s.Registry.active)
	return nil
}

// Pin keeps a project at the top of the rail.
func (s *ProjectService) Pin(projectID string, pinned bool) error {
	s.Registry.mu.Lock()
	defer s.Registry.mu.Unlock()
	entry, ok := s.Registry.find(projectID)
	if !ok {
		return locate.ErrProjectNotFound
	}
	for index := range s.Registry.entries {
		if s.Registry.entries[index].ID == entry.ID {
			s.Registry.entries[index].Pinned = pinned
		}
	}
	return s.Registry.save()
}

// SetActive remembers which project the window shows, so the next launch opens it.
func (s *ProjectService) SetActive(ctx context.Context, projectID string) (*Project, error) {
	if projectID == "" {
		return nil, locate.ErrProjectNotFound
	}
	s.Registry.mu.Lock()
	entry, ok := s.Registry.find(projectID)
	if !ok {
		s.Registry.mu.Unlock()
		return nil, locate.ErrProjectNotFound
	}
	entry.UsedAt = time.Now().UTC().Format(time.RFC3339)
	for index := range s.Registry.entries {
		if s.Registry.entries[index].ID == projectID {
			s.Registry.entries[index] = entry
		}
	}
	s.Registry.active = projectID
	err := s.Registry.save()
	s.Registry.mu.Unlock()
	if err != nil {
		return nil, err
	}
	project := describe(ctx, entry)
	s.notify(project.ID)
	return &project, nil
}

// SetWorktree reviews another worktree of the same repository: switching checkouts must
// not mean adding the repository again.
func (s *ProjectService) SetWorktree(ctx context.Context, projectID, path string) (*Project, error) {
	worktrees, err := s.Worktrees(ctx, projectID)
	if err != nil {
		return nil, err
	}
	found := false
	for _, worktree := range worktrees {
		if filepath.Clean(worktree.Path) == filepath.Clean(path) {
			found = true
			break
		}
	}
	if !found {
		return nil, fmt.Errorf("%s is not a worktree of this project", path)
	}
	s.Registry.mu.Lock()
	entry, ok := s.Registry.find(projectID)
	if !ok {
		s.Registry.mu.Unlock()
		return nil, locate.ErrProjectNotFound
	}
	entry.Path = filepath.Clean(path)
	entry.UsedAt = time.Now().UTC().Format(time.RFC3339)
	for index := range s.Registry.entries {
		if s.Registry.entries[index].ID == projectID {
			s.Registry.entries[index] = entry
		}
	}
	s.Registry.active = projectID
	err = s.Registry.save()
	s.Registry.mu.Unlock()
	if err != nil {
		return nil, err
	}
	project := describe(ctx, entry)
	s.notify(project.ID)
	return &project, nil
}

// Worktrees lists every checkout of the project's repository.
func (s *ProjectService) Worktrees(ctx context.Context, projectID string) ([]gitx.Worktree, error) {
	location, err := s.Registry.Locate(projectID)
	if err != nil {
		return nil, err
	}
	return gitx.Worktrees(ctx, location.Path)
}

// GithubRemote is the GitHub repository the project's remotes point at; nil when none does.
func (s *ProjectService) GithubRemote(ctx context.Context, projectID string) (*gitx.GithubRepo, error) {
	location, err := s.Registry.Locate(projectID)
	if err != nil {
		return nil, err
	}
	return gitx.GithubRemote(ctx, location.Path), nil
}
