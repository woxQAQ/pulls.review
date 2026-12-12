package store_test

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/woxQAQ/pulls.review/packages/desktop/internal/locate"
	"github.com/woxQAQ/pulls.review/packages/desktop/internal/store"
)

// The cache directory is shared with the CLI build, so a key with `:` in it has to map to
// one file the same way unstorage's fs driver maps it: collection directory, escaped rest.
func TestKeysRoundTrip(t *testing.T) {
	dir := store.Dir(t.TempDir())
	values := map[string]string{
		"pr-meta:github:owner/repo#1":     `{"headSha":"abc"}`,
		"pr-body:github:owner/repo#1":     `{"diff":{}}`,
		"review:0f1e2d":                   "true",
		"pr-meta:local:%2Fhome%2Fr@a...b": "{}",
	}
	for key, value := range values {
		if err := dir.Set(key, value); err != nil {
			t.Fatalf("set %q: %v", key, err)
		}
	}
	for key, value := range values {
		got, err := dir.Get(key)
		if err != nil || got == nil || *got != value {
			t.Fatalf("get %q = %v, %v", key, got, err)
		}
	}
	keys, err := dir.Keys("pr-meta:")
	if err != nil {
		t.Fatal(err)
	}
	if len(keys) != 2 {
		t.Fatalf("pr-meta has %d keys: %v", len(keys), keys)
	}
	for _, key := range keys {
		if _, ok := values[key]; !ok {
			t.Fatalf("listed key %q was never stored", key)
		}
	}
}

func TestGetMissingIsNil(t *testing.T) {
	dir := store.Dir(t.TempDir())
	got, err := dir.Get("pr-meta:nothing")
	if err != nil || got != nil {
		t.Fatalf("get missing = %v, %v", got, err)
	}
	keys, err := dir.Keys("pr-meta:")
	if err != nil || len(keys) != 0 {
		t.Fatalf("keys of a collection with no directory = %v, %v", keys, err)
	}
}

func TestRemoveIsIdempotent(t *testing.T) {
	dir := store.Dir(t.TempDir())
	if err := dir.Set("review:abc", "true"); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := dir.Remove("review:abc"); err != nil {
			t.Fatal(err)
		}
	}
}

func TestRejectsKeysThatNameNoFile(t *testing.T) {
	dir := store.Dir(t.TempDir())
	for _, key := range []string{"", ":value", "../escape:value", "pr-meta"} {
		if err := dir.Set(key, "x"); err == nil {
			t.Fatalf("key %q must be refused", key)
		}
	}
}

// A value is either the old one or the new one, never half of each: a page reading while
// an analysis is stored must not see a truncated document.
func TestSetReplacesAtomically(t *testing.T) {
	root := t.TempDir()
	dir := store.Dir(root)
	if err := dir.Set("pr-meta:a", "old"); err != nil {
		t.Fatal(err)
	}
	if err := dir.Set("pr-meta:a", "new"); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(filepath.Join(root, "pr-meta"))
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 {
		t.Fatalf("a replaced value leaves no temporary behind: %d files", len(entries))
	}
}

// Scopes: a project's cache lives in its shared git directory, and everything else in the
// app's own.
func TestScopes(t *testing.T) {
	global := t.TempDir()
	common := t.TempDir()
	service := &store.StorageService{Locator: projectLocator{common: common}, GlobalDir: global}
	if err := service.Set(store.GlobalScope, "pr-meta:github:o/r#1", "{}"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(global, "pr-meta", "github%3Ao%2Fr%231")); err != nil {
		t.Fatalf("the global scope stores under the app's cache: %v", err)
	}
	if err := service.Set("p1", "pr-meta:local:x@y", "{}"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(common, "pulls-review", "pr-meta", "local%3Ax@y")); err != nil {
		t.Fatalf("a project's cache lives in its git directory: %v", err)
	}
	if _, err := service.Get("unknown", "pr-meta:x"); err == nil {
		t.Fatal("an unknown project has no cache to read")
	}
}

type projectLocator struct{ common string }

func (l projectLocator) Locate(id string) (locate.Location, error) {
	if id == "unknown" {
		return locate.Location{}, locate.ErrProjectNotFound
	}
	return locate.Location{ID: id, Path: l.common, CommonDir: l.common}, nil
}
