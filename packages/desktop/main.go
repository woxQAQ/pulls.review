// Command pulls.review is the desktop app: one native window around the shared Vue
// frontend, with the native work a browser cannot do - the project registry, `git`, file
// watching, credentials, and coding agents over the Agent Client Protocol - done in Go.
//
// Everything a reviewer sees (parsing, grouping, caching, prompts) stays in the frontend's
// TypeScript, `@pulls.review/core` included: this side answers questions and streams
// events, and never reimplements a domain rule.
package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/egoist/mygo"

	"github.com/woxQAQ/pulls.review/packages/desktop/internal/acp"
	"github.com/woxQAQ/pulls.review/packages/desktop/internal/creds"
	"github.com/woxQAQ/pulls.review/packages/desktop/internal/gitx"
	"github.com/woxQAQ/pulls.review/packages/desktop/internal/store"
	"github.com/woxQAQ/pulls.review/packages/desktop/internal/workspace"
)

// RepoChangedEvent tells the page that the project on screen changed under it: new
// commits, another checkout, or an edit in the working tree. The page decides what that
// means for the diff it shows (a refresh hint, never a silent re-analysis).
type RepoChangedEvent struct {
	ProjectID string `json:"projectId"`
	Kind      string `json:"kind"`
}

// OpenProjectEvent tells the page to switch to a project - from the command line that
// started the app, a second launch, or a directory the system opened.
type OpenProjectEvent struct {
	ProjectID string `json:"projectId"`
	// Target is what the launch asked for: "" leaves the page where a review starts (the
	// project's home), TargetWorktree is the uncommitted changes, and anything else is git
	// revision syntax the page opens as a diff.
	Target string `json:"target"`
}

// TargetWorktree is the launch flag for the uncommitted changes, which no revision names.
const TargetWorktree = "worktree"

// Sent to the page; declared at package level so `mygo generate` writes them into the
// typed client as `events.repoChanged` and `events.openProject`.
var (
	repoChanged = mygo.NewEvent[RepoChangedEvent]("repo-changed")
	openProject = mygo.NewEvent[OpenProjectEvent]("open-project")
)

const appName = "pulls.review"

// help is what `pulls-review --help` prints.
const help = `Usage: pulls-review [path] [target]

Opens the pulls.review desktop app on a local Git repository. The path and target only
decide what the first window shows; everything else is reachable from the project rail.

  path     a directory inside a Git repository (default: the current directory)
  target   git revision syntax: (none) for the current branch against its default,
           <branch>, <rev> for one commit, A...B or A..B for a range

Options:
  --worktree  open the uncommitted changes against HEAD
  -h, --help
`

// dirs are the app's own directories, as `plans/12-mygo-desktop-acp.md` layouts them:
// configuration and project state in the user's config directory, downloaded agents in
// the cache directory, and per-project caches inside each repository's git directory.
type dirs struct {
	config string
	cache  string
}

func resolveDirs() (dirs, error) {
	config, err := os.UserConfigDir()
	if err != nil {
		return dirs{}, err
	}
	cache, err := os.UserCacheDir()
	if err != nil {
		return dirs{}, err
	}
	return dirs{config: filepath.Join(config, appName), cache: filepath.Join(cache, appName)}, nil
}

// openArgs is what a launch asks the app to show.
type openArgs struct {
	// Path is the directory (or file) to review; "" when the launch named none.
	Path string
	// Target is git revision syntax; "" is the working tree.
	Target string
	// Named is true when the launch actually named a path, so a bare `pulls-review`
	// restores the last project instead of adding the working directory.
	Named bool
}

func parseArgs(args []string) (openArgs, bool, error) {
	var parsed openArgs
	worktree := false
	positionals := make([]string, 0, 2)
	for _, arg := range args {
		switch arg {
		case "-h", "--help":
			return parsed, true, nil
		case "--worktree":
			worktree = true
		default:
			if strings.HasPrefix(arg, "-") {
				return parsed, false, fmt.Errorf("unknown option %s", arg)
			}
			positionals = append(positionals, arg)
		}
	}
	if len(positionals) > 0 {
		parsed.Path = positionals[0]
		parsed.Named = true
	}
	if len(positionals) > 1 {
		parsed.Target = positionals[1]
	}
	if worktree {
		parsed.Target = TargetWorktree
	}
	return parsed, false, nil
}

// absolutePath resolves a path a launch named against its working directory, and takes a
// file to the directory holding it.
func absolutePath(path, workingDir string) string {
	if path == "" {
		return ""
	}
	if !filepath.IsAbs(path) {
		path = filepath.Join(workingDir, path)
	}
	path = filepath.Clean(path)
	if info, err := os.Stat(path); err == nil && !info.IsDir() {
		return filepath.Dir(path)
	}
	return path
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(args []string) error {
	parsed, wantsHelp, err := parseArgs(args)
	if err != nil {
		return err
	}
	if wantsHelp {
		fmt.Print(help)
		return nil
	}
	directories, err := resolveDirs()
	if err != nil {
		return err
	}
	workingDir, _ := os.Getwd()
	launchPath := absolutePath(parsed.Path, workingDir)

	registry, err := workspace.Open(filepath.Join(directories.config, "projects.json"))
	if err != nil {
		return err
	}
	agents, err := acp.OpenStore(filepath.Join(directories.config, "agents.json"), filepath.Join(directories.cache, "agents"))
	if err != nil {
		return err
	}

	watcher, err := workspace.NewWatcher(func(projectID, kind string) {
		repoChanged.Broadcast(RepoChangedEvent{ProjectID: projectID, Kind: kind})
	})
	if err != nil {
		return err
	}
	defer watcher.Close()

	showProject := func(projectID string) {
		location, err := registry.Locate(projectID)
		if err != nil {
			return
		}
		watcher.Show(workspace.WatchTarget{
			ProjectID: location.ID,
			Root:      location.Path,
			CommonDir: location.CommonDir,
			GitDir:    gitx.GitDirOf(context.Background(), location.Path),
		})
	}

	projects := &workspace.ProjectService{
		Registry: registry,
		Pick:     pickDirectory,
		OnActive: showProject,
	}
	// A launch without arguments restores the last project without calling Add or
	// SetActive: point the watcher at it here, or its edits would go unwatched until the
	// user switches projects.
	if active, _ := registry.Entries(); active != "" {
		showProject(active)
	}
	git := &gitx.GitService{Locator: registry}
	storage := &store.StorageService{Locator: registry, GlobalDir: filepath.Join(directories.config, "cache")}
	credentials := &creds.CredentialsService{}
	acpService := acp.NewAcpService(&acp.Service{Store: agents, Locator: registry})

	mygo.Bind(projects, git, storage, credentials, acpService)

	// WebKitGTK's accelerated compositing needs GTK's own GL, which mygo's default GTK
	// renderer choice (GSK_RENDERER=vulkan with GDK_DISABLE=gl) turns off: every page then
	// draws on the CPU, and a long diff scrolls at less than half the frame rate (measured
	// 30 vs 66 fps on an AMD/Wayland host). GTK's GL renderer keeps the chrome and the
	// webview on the GPU. Set before the app reads the environment; the user's own choice
	// always wins.
	if runtime.GOOS == "linux" && os.Getenv("GSK_RENDERER") == "" && os.Getenv("GDK_DISABLE") == "" && os.Getenv("GDK_DEBUG") == "" {
		os.Setenv("GSK_RENDERER", "gl")
	}
	// WebKitGTK draws with its DMA-BUF renderer where the host can; mygo's default is off.
	// "auto" keeps the fallback for hosts the renderer breaks on (NVIDIA, VMs, containers).
	mygo.App.SetDMABUFRenderer(mygo.DMABUFRendererAuto)

	// A second launch hands its arguments to the first one and exits.
	if !mygo.App.RequestSingleInstanceLock() {
		return nil
	}
	mygo.App.OnSecondInstance(func(args []string, secondWorkingDir string) {
		opened, _, err := parseArgs(args)
		if err != nil || !opened.Named {
			focusFirstWindow()
			return
		}
		openPath(projects, absolutePath(opened.Path, secondWorkingDir), opened.Target)
		focusFirstWindow()
	})
	// The system opening a directory (a file association, "Open with") is the same thing.
	mygo.App.OnOpenFile(func(path string) {
		openPath(projects, absolutePath(path, workingDir), "")
		focusFirstWindow()
	})

	mygo.App.WhenReady(func() {
		mainWindow = mygo.NewWindow(mygo.WindowOptions{
			Title:     appName,
			URL:       "/",
			Width:     1440,
			Height:    900,
			MinWidth:  960,
			MinHeight: 560,
		})
		if parsed.Named {
			openPath(projects, launchPath, parsed.Target)
		}
	})

	mygo.App.OnBeforeQuit(func(*mygo.QuitEvent) {
		acpService.CloseAll()
		watcher.Close()
	})
	if err := mygo.App.Run(); err != nil {
		return err
	}
	return nil
}

// pickDirectory is the native "open a folder" dialog the page reaches through
// `ProjectService.PickAndAdd`.
func pickDirectory(ctx context.Context) (string, error) {
	paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
		Parent:            mygo.CallerWindow(ctx),
		Title:             "Open a Git repository",
		ButtonLabel:       "Open",
		Directory:         true,
		CreateDirectories: false,
	})
	if err != nil {
		return "", err
	}
	if len(paths) == 0 {
		return "", nil
	}
	return paths[0], nil
}

// openPath registers a repository the launch named and tells the page to show it.
func openPath(projects *workspace.ProjectService, path, target string) {
	if path == "" {
		return
	}
	project, err := projects.Add(context.Background(), path)
	if err != nil {
		// Not a repository: say so in the window rather than failing the launch.
		_ = showError(fmt.Sprintf("%s is not a Git repository.\n\n%s", path, err))
		return
	}
	openProject.Broadcast(OpenProjectEvent{ProjectID: project.ID, Target: target})
}

// mainWindow is the app's window. The app is single-window on purpose: a review fills it,
// and the project rail switches what it shows.
var mainWindow *mygo.Window

// focusFirstWindow brings the window forward, for a launch that only activated the app.
func focusFirstWindow() {
	if mainWindow == nil {
		return
	}
	mainWindow.Show()
	mainWindow.Focus()
}

// showError reports a launch failure the app cannot show in its page yet.
func showError(message string) error {
	_, err := mygo.Dialog.Message(mygo.MessageOptions{
		Type:    mygo.MessageError,
		Title:   appName,
		Message: message,
	})
	return err
}
