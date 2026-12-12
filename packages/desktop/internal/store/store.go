// Package store is the desktop app's persistence: the same flat key-value files the
// `pulls.review` CLI writes (unstorage's fs driver layout), so a repository's cache lives
// with the repository and the repositories core built run unchanged on top of it.
package store

import (
	"errors"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/woxQAQ/pulls.review/packages/desktop/internal/locate"
)

// GlobalScope names the app-level cache, for diffs that belong to no project (a GitHub
// pull request opened from a page rather than from a checkout).
const GlobalScope = "global"

// ErrInvalidKey is a key that names no file: an empty collection prefix, or a `..`.
var ErrInvalidKey = errors.New("invalid storage key")

// Dir is one directory of key-value files.
type Dir string

// splitKey turns `pr-meta:github:o/r#1` into the collection and an encoded file name.
// unstorage's fs driver maps every `:` of a key to a directory, so `a:b` (a file) and
// `a:b:c` (needing `a/b/` as a directory) could not both exist; the rest is escaped into
// one name instead.
func splitKey(key string) (string, string, error) {
	head, rest, found := strings.Cut(key, ":")
	if head == "" || head == "." || head == ".." || strings.ContainsAny(head, `/\`) {
		return "", "", ErrInvalidKey
	}
	if !found {
		return head, "", nil
	}
	return head, escapeRest(rest), nil
}

// escapeRest makes one key's collection-independent part a single file name. `:` is
// escaped too: it is what separates a key's collection from the rest, and Windows allows
// no `:` in a file name at all.
func escapeRest(rest string) string {
	return strings.ReplaceAll(url.PathEscape(rest), ":", "%3A")
}

func (d Dir) path(key string) (string, error) {
	head, rest, err := splitKey(key)
	if err != nil {
		return "", err
	}
	if rest == "" {
		return "", ErrInvalidKey
	}
	return filepath.Join(string(d), head, rest), nil
}

// Get returns a value, or nil when nothing is stored under the key.
func (d Dir) Get(key string) (*string, error) {
	path, err := d.path(key)
	if err != nil {
		return nil, err
	}
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	value := string(data)
	return &value, nil
}

// Set writes a value, creating its collection directory.
func (d Dir) Set(key, value string) error {
	path, err := d.path(key)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	// Write then rename: a page reading while a diff is stored sees the old value or the
	// new one, never half of either.
	temp, err := os.CreateTemp(filepath.Dir(path), ".tmp-")
	if err != nil {
		return err
	}
	if _, err := temp.WriteString(value); err != nil {
		temp.Close()
		os.Remove(temp.Name())
		return err
	}
	if err := temp.Close(); err != nil {
		os.Remove(temp.Name())
		return err
	}
	return os.Rename(temp.Name(), path)
}

// Remove deletes a key; removing what is not there is not an error.
func (d Dir) Remove(key string) error {
	path, err := d.path(key)
	if err != nil {
		return err
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}

// Keys lists the keys of one collection (`base` is its prefix, with or without the
// trailing `:`), as unstorage's `getKeys` does.
func (d Dir) Keys(base string) ([]string, error) {
	head, rest, err := splitKey(strings.TrimSuffix(base, ":"))
	if err != nil {
		return nil, err
	}
	if rest != "" {
		return nil, ErrInvalidKey
	}
	entries, err := os.ReadDir(filepath.Join(string(d), head))
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return []string{}, nil
		}
		return nil, err
	}
	keys := make([]string, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || strings.HasPrefix(entry.Name(), ".tmp-") {
			continue
		}
		decoded, err := url.PathUnescape(entry.Name())
		if err != nil {
			decoded = entry.Name()
		}
		keys = append(keys, head+":"+decoded)
	}
	sort.Strings(keys)
	return keys, nil
}

// StorageService routes a page's storage calls to one of two directories: the active
// project's cache (shared by its worktrees, never committed) or the app's own.
type StorageService struct {
	Locator locate.Locator
	// GlobalDir holds the cache of diffs that belong to no project.
	GlobalDir string
}

// dir resolves a scope: `global`/`”` is the app's cache, anything else a project id.
func (s *StorageService) dir(scope string) (Dir, error) {
	if scope == "" || scope == GlobalScope {
		return Dir(s.GlobalDir), nil
	}
	location, err := s.Locator.Locate(scope)
	if err != nil {
		return "", err
	}
	return Dir(filepath.Join(location.CommonDir, "pulls-review")), nil
}

// Get returns a stored value, or nil.
func (s *StorageService) Get(scope, key string) (*string, error) {
	dir, err := s.dir(scope)
	if err != nil {
		return nil, err
	}
	return dir.Get(key)
}

// Set stores a value.
func (s *StorageService) Set(scope, key, value string) error {
	dir, err := s.dir(scope)
	if err != nil {
		return err
	}
	return dir.Set(key, value)
}

// Remove deletes a value.
func (s *StorageService) Remove(scope, key string) error {
	dir, err := s.dir(scope)
	if err != nil {
		return err
	}
	return dir.Remove(key)
}

// Keys lists one collection's keys.
func (s *StorageService) Keys(scope, base string) ([]string, error) {
	dir, err := s.dir(scope)
	if err != nil {
		return nil, err
	}
	return dir.Keys(base)
}
