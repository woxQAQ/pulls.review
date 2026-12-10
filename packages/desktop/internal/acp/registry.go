package acp

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"time"
)

// RegistryURL is the ACP project's agent registry: the list of agents that speak the
// protocol, and how to get each one.
const RegistryURL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json"

// registrySnapshot is the registry as the app shipped. It is used until a refresh
// succeeds, so the agent list works with no network at all.
//
//go:embed registry.json
var registrySnapshot []byte

// PlatformTarget is one platform's binary distribution of an agent.
type PlatformTarget struct {
	// Archive is the URL to download.
	Archive string `json:"archive"`
	// Cmd is the executable inside the archive.
	Cmd string `json:"cmd"`
	// Args are passed to it to start it in ACP mode.
	Args []string `json:"args,omitempty"`
	// SHA256 is the archive's digest; a download that does not match is discarded.
	SHA256 string `json:"sha256,omitempty"`
}

// NpxTarget is an agent distributed as an npm package, which the app installs into its own
// cache: never globally, and never through a `bunx` that re-resolves it on every start.
type NpxTarget struct {
	Package string   `json:"package"`
	Args    []string `json:"args,omitempty"`
}

// Distribution is how a registry agent can be obtained.
type Distribution struct {
	Binary map[string]PlatformTarget `json:"binary,omitempty"`
	Npx    *NpxTarget                `json:"npx,omitempty"`
}

// RegistryAgent is one agent the ACP registry lists.
type RegistryAgent struct {
	ID           string       `json:"id"`
	Name         string       `json:"name"`
	Version      string       `json:"version"`
	Description  string       `json:"description,omitempty"`
	Repository   string       `json:"repository,omitempty"`
	Website      string       `json:"website,omitempty"`
	License      string       `json:"license,omitempty"`
	Icon         string       `json:"icon,omitempty"`
	Distribution Distribution `json:"distribution"`
}

// Registry is the whole registry document.
type Registry struct {
	Version string          `json:"version"`
	Agents  []RegistryAgent `json:"agents"`
}

// EnvVar is one environment variable a custom agent runs with.
type EnvVar struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

// CustomAgent is an ACP agent the user configured themselves, for one the registry does
// not list: an internal agent, an experiment, or a local wrapper.
type CustomAgent struct {
	ID      string   `json:"id"`
	Name    string   `json:"name"`
	Command string   `json:"command"`
	Args    []string `json:"args"`
	Env     []EnvVar `json:"env"`
}

// agentStore is `agents.json`: the user's custom agents, and the registry as the app last
// fetched it so the list survives restarts.
type agentStore struct {
	Version   int           `json:"version"`
	FetchedAt string        `json:"fetchedAt,omitempty"`
	Registry  *Registry     `json:"registry,omitempty"`
	Custom    []CustomAgent `json:"custom"`
}

// Store is the app's agent catalog: the registry, the custom agents, and the downloaded
// binaries under the app's cache directory. Never the user's global npm or system paths.
type Store struct {
	mu    sync.Mutex
	path  string
	cache string
	state agentStore
	// snapshot is the embedded registry, parsed on first use.
	snapshot *Registry
	parsed   bool
}

// OpenStore reads `agents.json` at `path`; downloaded agents live under `cache`.
func OpenStore(path, cache string) (*Store, error) {
	store := &Store{path: path, cache: cache}
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return store, nil
		}
		return nil, err
	}
	if err := json.Unmarshal(data, &store.state); err != nil {
		return nil, fmt.Errorf("agents.json: %w", err)
	}
	return store, nil
}

func (s *Store) save() error {
	s.state.Version = 1
	data, err := json.MarshalIndent(s.state, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(s.path), 0o755); err != nil {
		return err
	}
	temp, err := os.CreateTemp(filepath.Dir(s.path), ".agents-*.json")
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
	return os.Rename(temp.Name(), s.path)
}

// Registry is the agent list to show: the fetched one when it exists, else the snapshot
// the app shipped with.
func (s *Store) Registry() *Registry {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.state.Registry != nil && len(s.state.Registry.Agents) > 0 {
		return s.state.Registry
	}
	if !s.parsed {
		s.parsed = true
		var snapshot Registry
		if err := json.Unmarshal(registrySnapshot, &snapshot); err == nil {
			s.snapshot = &snapshot
		}
	}
	if s.snapshot == nil {
		return &Registry{}
	}
	return s.snapshot
}

// Refresh fetches the registry and remembers it. On failure the previous list stays.
func (s *Store) Refresh(ctx context.Context) error {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, RegistryURL, nil)
	if err != nil {
		return err
	}
	client := &http.Client{Timeout: 20 * time.Second}
	response, err := client.Do(request)
	if err != nil {
		return fmt.Errorf("cannot reach the ACP registry: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("cannot reach the ACP registry: %s", response.Status)
	}
	var registry Registry
	if err := json.NewDecoder(response.Body).Decode(&registry); err != nil {
		return fmt.Errorf("the ACP registry answered with something else: %w", err)
	}
	if len(registry.Agents) == 0 {
		return errors.New("the ACP registry listed no agents")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.state.Registry = &registry
	s.state.FetchedAt = time.Now().UTC().Format(time.RFC3339)
	return s.save()
}

// Custom returns the user's own agents.
func (s *Store) Custom() []CustomAgent {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]CustomAgent(nil), s.state.Custom...)
}

// SaveCustom adds or replaces a custom agent, by id.
func (s *Store) SaveCustom(spec CustomAgent) error {
	if spec.ID == "" || spec.Name == "" || spec.Command == "" {
		return errors.New("a custom agent needs an id, a name and a command")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	replaced := false
	for index := range s.state.Custom {
		if s.state.Custom[index].ID == spec.ID {
			s.state.Custom[index] = spec
			replaced = true
		}
	}
	if !replaced {
		s.state.Custom = append(s.state.Custom, spec)
	}
	return s.save()
}

// DeleteCustom forgets a custom agent.
func (s *Store) DeleteCustom(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	kept := make([]CustomAgent, 0, len(s.state.Custom))
	for _, spec := range s.state.Custom {
		if spec.ID != id {
			kept = append(kept, spec)
		}
	}
	if len(kept) == len(s.state.Custom) {
		return errors.New("no such custom agent")
	}
	s.state.Custom = kept
	return s.save()
}

// find looks a registry agent up by id.
func (s *Store) find(id string) *RegistryAgent {
	agents := s.Registry().Agents
	for index := range agents {
		if agents[index].ID == id {
			return &agents[index]
		}
	}
	return nil
}

// PlatformKey names this machine the way the registry does: `linux-x86_64`,
// `darwin-aarch64`, `windows-x86_64`.
func PlatformKey() string {
	os := runtime.GOOS
	arch := runtime.GOARCH
	switch arch {
	case "amd64":
		arch = "x86_64"
	case "arm64":
		arch = "aarch64"
	}
	return os + "-" + arch
}
