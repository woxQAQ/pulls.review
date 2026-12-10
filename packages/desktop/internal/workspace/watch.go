package workspace

import (
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/fsnotify/fsnotify"
)

// The two kinds of change the page reacts to. A ref change means new commits or another
// checkout; a worktree change means the diff's own text may differ.
const (
	// ChangeRefs: HEAD, the index or a branch moved.
	ChangeRefs = "refs"
	// ChangeWorktree: a file in the checkout was written.
	ChangeWorktree = "worktree"
)

// debounce is how long a burst of file system events is collected before the page is
// told once. Editors write several times per save; a review does not need each of them.
const debounce = 300 * time.Millisecond

// maxTreeWatches bounds the directories watched in one checkout. A repository past it
// keeps its git-directory watches (commits, checkouts) and loses only the per-file ones,
// rather than holding thousands of descriptors.
const maxTreeWatches = 4096

// skippedDirs are never watched in a checkout: build output and dependency trees change
// constantly and are never what a review is about.
var skippedDirs = map[string]bool{
	".git": true, "node_modules": true, ".venv": true, "venv": true, "vendor": true,
	"dist": true, "build": true, "target": true, ".next": true, ".nuxt": true,
	".turbo": true, ".cache": true, ".gradle": true, ".idea": true,
}

// WatchTarget is the project on screen, as the watcher needs it.
type WatchTarget struct {
	ProjectID string
	// Root is the worktree whose files are watched.
	Root string
	// CommonDir is the shared git directory: its refs move on a commit or a fetch.
	CommonDir string
	// GitDir is this worktree's own git directory, holding its HEAD and index. It equals
	// CommonDir for the repository's main checkout.
	GitDir string
}

// Watcher pushes "something changed in this project" to the page. It watches one project
// at a time - the one on screen - because that is what the page can act on.
type Watcher struct {
	fs       *fsnotify.Watcher
	onChange func(projectID, kind string)

	mu      sync.Mutex
	project string
	// kinds maps a watched directory to what a change in it means.
	kinds  map[string]string
	timers map[string]*time.Timer
	closed bool
}

// NewWatcher starts watching. `onChange` runs on the watcher's own goroutine.
func NewWatcher(onChange func(projectID, kind string)) (*Watcher, error) {
	watcher, err := fsnotify.NewWatcher()
	if err != nil {
		return nil, err
	}
	w := &Watcher{fs: watcher, onChange: onChange, kinds: map[string]string{}, timers: map[string]*time.Timer{}}
	go w.loop()
	return w, nil
}

// Show points the watcher at the project on screen. An empty id stops watching.
func (w *Watcher) Show(target WatchTarget) {
	w.mu.Lock()
	if w.closed {
		w.mu.Unlock()
		return
	}
	// Re-pointing is rare (a project switch), so tearing the whole set down keeps the
	// bookkeeping honest: no stale directory outlives the project it belonged to.
	for path := range w.kinds {
		_ = w.fs.Remove(path)
	}
	w.kinds = map[string]string{}
	w.project = target.ProjectID
	w.mu.Unlock()
	if target.ProjectID == "" || target.Root == "" {
		return
	}
	// Refs first, so a commit or a fetch is never missed even when the checkout itself
	// is too large to watch whole.
	if target.CommonDir != "" {
		w.addFlat(target.CommonDir, ChangeRefs)
		w.addTree(filepath.Join(target.CommonDir, "refs"), ChangeRefs, 0)
	}
	if target.GitDir != "" && target.GitDir != target.CommonDir {
		// A linked worktree's git directory holds only its HEAD, index and logs.
		w.addTree(target.GitDir, ChangeRefs, 0)
	}
	w.addCheckout(target.Root, 0)
}

// addFlat watches one directory, without its subdirectories.
func (w *Watcher) addFlat(dir, kind string) {
	if info, err := os.Stat(dir); err != nil || !info.IsDir() {
		return
	}
	w.watch(dir, kind)
}

// addTree watches `dir` and its subdirectories.
func (w *Watcher) addTree(dir, kind string, depth int) {
	if info, err := os.Stat(dir); err != nil || !info.IsDir() || depth > 24 {
		return
	}
	w.watch(dir, kind)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if entry.IsDir() {
			w.addTree(filepath.Join(dir, entry.Name()), kind, depth+1)
		}
	}
}

// addCheckout watches a working tree, leaving out the directories a review never reads.
func (w *Watcher) addCheckout(dir string, depth int) {
	if info, err := os.Stat(dir); err != nil || !info.IsDir() || depth > 24 {
		return
	}
	w.watch(dir, ChangeWorktree)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		name := entry.Name()
		if !entry.IsDir() || name == ".git" || skippedDirs[name] {
			continue
		}
		w.addCheckout(filepath.Join(dir, name), depth+1)
	}
}

func (w *Watcher) watch(dir, kind string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.project == "" {
		return
	}
	if _, seen := w.kinds[dir]; seen {
		return
	}
	if kind == ChangeWorktree && w.countLocked(ChangeWorktree) >= maxTreeWatches {
		return
	}
	if err := w.fs.Add(dir); err != nil {
		return
	}
	w.kinds[dir] = kind
}

func (w *Watcher) countLocked(kind string) int {
	count := 0
	for _, value := range w.kinds {
		if value == kind {
			count++
		}
	}
	return count
}

func (w *Watcher) loop() {
	for {
		select {
		case event, ok := <-w.fs.Events:
			if !ok {
				return
			}
			w.handle(event)
		case _, ok := <-w.fs.Errors:
			if !ok {
				return
			}
			// Too many events for the queue: report both kinds rather than silently
			// missing a change.
			w.schedule(ChangeRefs)
			w.schedule(ChangeWorktree)
		}
	}
}

func (w *Watcher) handle(event fsnotify.Event) {
	if event.Op&(fsnotify.Create|fsnotify.Write|fsnotify.Remove|fsnotify.Rename) == 0 {
		return
	}
	kind, ok := w.kindOf(event.Name)
	if !ok {
		return
	}
	// A new directory in the checkout is watched too, so its files count from now on.
	if event.Op&fsnotify.Create != 0 {
		if info, err := os.Stat(event.Name); err == nil && info.IsDir() {
			w.addCheckout(event.Name, 24)
		}
	}
	w.schedule(kind)
}

// kindOf finds which watched directory an event belongs to, and what it means.
func (w *Watcher) kindOf(path string) (string, bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	dir := path
	for {
		if kind, ok := w.kinds[dir]; ok {
			return kind, true
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", false
		}
		dir = parent
	}
}

// schedule debounces one kind of change for the current project.
func (w *Watcher) schedule(kind string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.project == "" {
		return
	}
	if _, pending := w.timers[kind]; pending {
		return
	}
	project := w.project
	w.timers[kind] = time.AfterFunc(debounce, func() {
		w.mu.Lock()
		delete(w.timers, kind)
		closed := w.closed
		w.mu.Unlock()
		if !closed && w.onChange != nil {
			w.onChange(project, kind)
		}
	})
}

// Close stops watching.
func (w *Watcher) Close() {
	w.mu.Lock()
	if w.closed {
		w.mu.Unlock()
		return
	}
	w.closed = true
	for _, timer := range w.timers {
		timer.Stop()
	}
	w.mu.Unlock()
	_ = w.fs.Close()
}
