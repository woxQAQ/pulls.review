// Package locate names a registered project's directories for the services that need
// them, so the registry and the services that read Git, files and caches never import
// each other.
package locate

import "errors"

// ErrProjectNotFound is returned for a project id the registry does not know, e.g. one
// removed while a page still holds it.
var ErrProjectNotFound = errors.New("project not found")

// Location is where one project's work lives: the worktree reviews run in, and the git
// directory every worktree of that repository shares.
type Location struct {
	ID string
	// Path is the worktree root the project currently reviews (the one the user picked
	// or switched to).
	Path string
	// CommonDir is `git rev-parse --git-common-dir`, absolute: the repository, as
	// opposed to one worktree of it. Project-level caches live under it.
	CommonDir string
}

// Locator resolves a project id to its location.
type Locator interface {
	Locate(projectID string) (Location, error)
}
