package acp

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

// tarball is a one-file gzip archive holding an executable `agent`.
func tarball(t *testing.T, body string) []byte {
	t.Helper()
	var buffer bytes.Buffer
	gzipWriter := gzip.NewWriter(&buffer)
	writer := tar.NewWriter(gzipWriter)
	if err := writer.WriteHeader(&tar.Header{Name: "agent", Mode: 0o755, Size: int64(len(body))}); err != nil {
		t.Fatal(err)
	}
	if _, err := writer.Write([]byte(body)); err != nil {
		t.Fatal(err)
	}
	for _, closer := range []interface{ Close() error }{writer, gzipWriter} {
		if err := closer.Close(); err != nil {
			t.Fatal(err)
		}
	}
	return buffer.Bytes()
}

// A server that streams without Content-Length is what a chunked download looks like, and its
// length reaches the page as 0 ("not known") instead of -1, which the page showed as a share of
// the download: `-7084441600%`.
func TestInstallAgentReportsNoTotalWhenTheServerAnnouncesNone(t *testing.T) {
	archive := tarball(t, "#!/bin/sh\n")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		// Two writes with a flush between them: no length can be inferred.
		w.Write(archive[:len(archive)/2])
		w.(http.Flusher).Flush()
		w.Write(archive[len(archive)/2:])
	}))
	defer server.Close()

	store, err := OpenStore(filepath.Join(t.TempDir(), "agents.json"), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	store.state.Registry = &Registry{Agents: []RegistryAgent{{
		ID:      "chunked",
		Name:    "Chunked",
		Version: "1.0.0",
		Distribution: Distribution{Binary: map[string]PlatformTarget{
			PlatformKey(): {Archive: server.URL, Cmd: "./agent"},
		}},
	}}}

	var steps []DownloadProgress
	if err := store.InstallAgent(context.Background(), "acp:chunked", func(step DownloadProgress) {
		steps = append(steps, step)
	}); err != nil {
		t.Fatalf("install: %v", err)
	}
	downloaded := false
	for _, step := range steps {
		if step.Total < 0 {
			t.Fatalf("a step with a negative total: %+v", step)
		}
		if step.Kind == "downloading" {
			downloaded = true
			if step.Total != 0 {
				t.Fatalf("total = %d, want 0 for a response with no Content-Length", step.Total)
			}
		}
	}
	if !downloaded {
		t.Fatalf("no download steps: %+v", steps)
	}
	if _, err := os.Stat(filepath.Join(store.managedDir("chunked", "1.0.0"), "agent")); err != nil {
		t.Fatalf("the archive was not unpacked: %v", err)
	}
}
