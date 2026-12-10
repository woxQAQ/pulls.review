package acp

import (
	"archive/tar"
	"archive/zip"
	"bufio"
	"bytes"
	"compress/bzip2"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// How an agent is run here, as the Settings list labels it.
const (
	// SourcePath: a binary already on the user's `PATH`.
	SourcePath = "path"
	// SourceManaged: a build the app downloaded into its own cache.
	SourceManaged = "managed"
	// SourceInstallable: the registry can provide this agent here, not downloaded yet.
	SourceInstallable = "installable"
	// SourceMissing: nothing on this machine can run it.
	SourceMissing = "missing"
	// SourceCustom: a command the user configured.
	SourceCustom = "custom"
)

// AgentInfo is one agent the Settings list offers.
type AgentInfo struct {
	// ID is the spec the rest of the app names the agent by: `acp:<registry id>` or
	// `custom:<id>`.
	ID          string `json:"id"`
	Name        string `json:"name"`
	Version     string `json:"version"`
	Description string `json:"description"`
	Source      string `json:"source"`
	// Command is what would run, for the user to recognize: a path, a `bunx` line, or
	// the command of a custom agent.
	Command string `json:"command"`
	// URL is where to read about the agent.
	URL string `json:"url"`
	// Installable is true when the registry has a build for this machine that the app
	// can download.
	Installable bool `json:"installable"`
}

// pathBinaries names the executables to look for on `PATH`, for the well-known agents
// whose package name does not match their binary.
var pathBinaries = map[string][]string{
	"opencode":   {"opencode"},
	"claude-acp": {"claude-agent-acp", "claude-acp"},
	"codex-acp":  {"codex-acp"},
	"gemini":     {"gemini"},
	"goose":      {"goose"},
	"kiro":       {"kiro-cli"},
	"pi-acp":     {"pi-acp"},
}

// launch is how to start one agent.
type launch struct {
	Argv   []string
	Env    map[string]string
	Source string
}

// SplitSpec reads an agent spec into its kind (`acp` or `custom`) and id. A bare id is a
// registry id.
func SplitSpec(spec string) (string, string) {
	kind, id, found := strings.Cut(spec, ":")
	if !found {
		return "acp", spec
	}
	if kind == "custom" || kind == "acp" {
		return kind, id
	}
	return "acp", spec
}

// canonical is the spec an agent is named by, with the `acp:` prefix made explicit.
func canonical(id string) string { return "acp:" + id }

// managedDir is where a downloaded agent version lives: `<cache>/agents/<id>/<version>`.
func (s *Store) managedDir(id, version string) string {
	return filepath.Join(s.cache, id, version)
}

// managedCommand is the executable of a downloaded agent, or "" when it is not there.
func (s *Store) managedCommand(agent *RegistryAgent) string {
	target, ok := agent.Distribution.Binary[PlatformKey()]
	if !ok {
		return ""
	}
	if target.Cmd == "" {
		return ""
	}
	path := filepath.Join(s.managedDir(agent.ID, agent.Version), strings.TrimPrefix(target.Cmd, "./"))
	if info, err := os.Stat(path); err != nil || info.IsDir() {
		return ""
	}
	return path
}

// npmDir is where an npm-distributed agent is installed: `<cache>/<id>/<version>/npm`, next to
// a downloaded binary so one agent's cache is one directory.
func (s *Store) npmDir(id, version string) string {
	return filepath.Join(s.managedDir(id, version), "npm")
}

// npmCommand is the package's own entry script after it was installed, or "" when it is not
// there. The script is read from the manifest rather than from `node_modules/.bin`, whose
// entries are shell shims on Windows and shebang files elsewhere.
func (s *Store) npmCommand(agent *RegistryAgent) (string, bool) {
	if agent.Distribution.Npx == nil {
		return "", false
	}
	root := filepath.Join(s.npmDir(agent.ID, agent.Version), "node_modules", packageName(agent.Distribution.Npx.Package))
	var manifest struct {
		Bin json.RawMessage `json:"bin"`
	}
	data, err := os.ReadFile(filepath.Join(root, "package.json"))
	if err != nil || json.Unmarshal(data, &manifest) != nil {
		return "", false
	}
	entry := ""
	var single string
	var named map[string]string
	switch {
	case json.Unmarshal(manifest.Bin, &single) == nil && single != "":
		entry = single
	case json.Unmarshal(manifest.Bin, &named) == nil:
		// A package with several entry points: prefer the one named after the package, since
		// that is the one its `bin` install puts on `PATH`.
		entry = named[binNameOfPackage(packageName(agent.Distribution.Npx.Package))]
		if entry == "" {
			for _, candidate := range named {
				entry = candidate
				break
			}
		}
	}
	if entry == "" {
		return "", false
	}
	script := filepath.Join(root, strings.TrimPrefix(entry, "./"))
	if info, err := os.Stat(script); err != nil || info.IsDir() {
		return "", false
	}
	return script, true
}

// runJS is the interpreter an npm-distributed agent's script runs on: bun when the user has it,
// else node. Neither is enough on its own: both read the same CommonJS and ESM.
func runJS() (string, bool) {
	if bun, err := exec.LookPath("bun"); err == nil {
		return bun, true
	}
	node, err := exec.LookPath("node")
	if err != nil {
		return "", false
	}
	return node, true
}

// installJS is the installer for an npm package, and the word its command starts with: `bun`
// when the machine has bun, else `npm` (which brings the node its scripts then run on).
func installJS() (string, string, bool) {
	if bun, err := exec.LookPath("bun"); err == nil {
		return bun, "bun", true
	}
	npm, err := exec.LookPath("npm")
	if err != nil {
		return "", "", false
	}
	if _, err := exec.LookPath("node"); err != nil {
		return "", "", false
	}
	return npm, "npm", true
}

// args are what the agent is started with in ACP mode: its own distribution's arguments.
func args(agent *RegistryAgent) []string {
	if target, ok := agent.Distribution.Binary[PlatformKey()]; ok && len(target.Args) > 0 {
		return target.Args
	}
	if agent.Distribution.Npx != nil {
		return agent.Distribution.Npx.Args
	}
	return nil
}

// onPath returns the command name of an agent already installed on `PATH`.
func onPath(agent *RegistryAgent) string {
	candidates := append([]string(nil), pathBinaries[agent.ID]...)
	if target, ok := agent.Distribution.Binary[PlatformKey()]; ok && target.Cmd != "" {
		candidates = append(candidates, filepath.Base(strings.TrimPrefix(target.Cmd, "./")))
	}
	if agent.Distribution.Npx != nil {
		candidates = append(candidates, binNameOfPackage(agent.Distribution.Npx.Package))
	}
	for _, candidate := range candidates {
		if candidate == "" || candidate == "." {
			continue
		}
		if _, err := exec.LookPath(candidate); err == nil {
			return candidate
		}
	}
	return ""
}

// packageName drops the version from an npm spec: `@scope/gemini-cli@1.0.0` names
// `@scope/gemini-cli`, which is also the directory the package occupies.
func packageName(spec string) string {
	if strings.HasPrefix(spec, "@") {
		if at := strings.Index(spec[1:], "@"); at > 0 {
			return spec[:at+1]
		}
		return spec
	}
	if at := strings.Index(spec, "@"); at > 0 {
		return spec[:at]
	}
	return spec
}

// binNameOfPackage guesses the executable of an npm package: `@scope/gemini-cli@1.0.0`
// names `gemini-cli` (the well-known ones are listed in `pathBinaries`).
func binNameOfPackage(pkg string) string {
	name := packageName(pkg)
	if slash := strings.LastIndex(name, "/"); slash >= 0 {
		name = name[slash+1:]
	}
	return name
}

// Resolve decides how to start an agent here, preferring what the user already has:
//
//  1. a binary on `PATH` (no download, no cold start),
//  2. a build the app downloaded into its cache: an archive unpacked there, or an npm
//     package installed there,
//
// and never anything that writes to the user's global npm or system directories. A registry
// agent that is neither is reported as not downloaded, which Settings offers to fix.
func (s *Store) Resolve(spec string) (launch, error) {
	kind, id := SplitSpec(spec)
	if kind == "custom" {
		return s.resolveCustom(id)
	}
	agent := s.find(id)
	if agent == nil {
		return launch{}, coded(CodeNotInstalled, "no ACP agent %q in the registry", id)
	}
	withArgs := args(agent)
	if name := onPath(agent); name != "" {
		return launch{Argv: append([]string{name}, withArgs...), Source: SourcePath}, nil
	}
	if command := s.managedCommand(agent); command != "" {
		return launch{Argv: append([]string{command}, withArgs...), Source: SourceManaged}, nil
	}
	if script, ok := s.npmCommand(agent); ok {
		runtime, available := runJS()
		if !available {
			return launch{}, coded(CodeNotInstalled, "%s is installed, but its script needs bun or node on PATH", agent.Name)
		}
		return launch{Argv: append([]string{runtime, script}, withArgs...), Source: SourceManaged}, nil
	}
	if agent.Distribution.Npx != nil {
		return launch{}, coded(CodeNotInstalled, "%s is the npm package %s, which the app has not downloaded yet; download it in Settings", agent.Name, agent.Distribution.Npx.Package)
	}
	return launch{}, coded(CodeNotInstalled, "%s has no build for %s", agent.Name, PlatformKey())
}

func (s *Store) resolveCustom(id string) (launch, error) {
	for _, spec := range s.Custom() {
		if spec.ID != id {
			continue
		}
		env := make(map[string]string, len(spec.Env))
		for _, variable := range spec.Env {
			if variable.Name != "" {
				env[variable.Name] = variable.Value
			}
		}
		return launch{Argv: append([]string{spec.Command}, spec.Args...), Env: env, Source: SourceCustom}, nil
	}
	return launch{}, coded(CodeNotInstalled, "no custom agent %q", id)
}

// ListAgents is the Settings list: every registry agent, labelled with how it would run
// here, then the user's own.
func (s *Store) ListAgents() []AgentInfo {
	agents := append([]RegistryAgent(nil), s.Registry().Agents...)
	list := make([]AgentInfo, 0, len(agents)+len(s.Custom()))
	for index := range agents {
		agent := &agents[index]
		source := SourceMissing
		command := ""
		if name := onPath(agent); name != "" {
			source = SourcePath
			command = strings.Join(append([]string{name}, args(agent)...), " ")
		} else if managed := s.managedCommand(agent); managed != "" {
			source = SourceManaged
			command = strings.Join(append([]string{managed}, args(agent)...), " ")
		} else if script, ok := s.npmCommand(agent); ok {
			source = SourceManaged
			command = strings.Join(append([]string{script}, args(agent)...), " ")
			if runtime, available := runJS(); available {
				command = strings.Join(append([]string{runtime, script}, args(agent)...), " ")
			}
		} else if _, ok := agent.Distribution.Binary[PlatformKey()]; ok {
			source = SourceInstallable
		} else if agent.Distribution.Npx != nil {
			// An npm package the app can install itself, as long as something can run it.
			if _, _, available := installJS(); available {
				source = SourceInstallable
			}
		}
		url := agent.Website
		if url == "" {
			url = agent.Repository
		}
		list = append(list, AgentInfo{
			ID:          canonical(agent.ID),
			Name:        agent.Name,
			Version:     agent.Version,
			Description: agent.Description,
			Source:      source,
			Command:     command,
			URL:         url,
			Installable: source == SourceInstallable,
		})
	}
	for _, custom := range s.Custom() {
		list = append(list, AgentInfo{
			ID:          "custom:" + custom.ID,
			Name:        custom.Name,
			Version:     "",
			Description: "",
			Source:      SourceCustom,
			Command:     strings.Join(append([]string{custom.Command}, custom.Args...), " "),
		})
	}
	return list
}

// DownloadProgress is one step of downloading an agent.
type DownloadProgress struct {
	// Kind is "downloading", "installing", "extracting" or "done".
	Kind     string `json:"kind"`
	Received int64  `json:"received"`
	Total    int64  `json:"total"`
	// Message is the line the package manager just printed, for the kind of download that has
	// no bytes of its own to count.
	Message string `json:"message,omitempty"`
}

// InstallAgent downloads an agent's build for this machine into the app's cache: verified
// digest, extracted under `<cache>/agents/<id>/<version>`, executable. Nothing is written
// outside the app's own directory.
func (s *Store) InstallAgent(ctx context.Context, spec string, progress func(DownloadProgress)) error {
	kind, id := SplitSpec(spec)
	if kind != "acp" {
		return errors.New("custom agents are not downloaded")
	}
	agent := s.find(id)
	if agent == nil {
		return coded(CodeNotInstalled, "no ACP agent %q in the registry", id)
	}
	target, ok := agent.Distribution.Binary[PlatformKey()]
	if !ok {
		if agent.Distribution.Npx != nil {
			return s.installNpm(ctx, agent, progress)
		}
		return coded(CodeNotInstalled, "%s has no build for %s", agent.Name, PlatformKey())
	}
	dir := s.managedDir(agent.ID, agent.Version)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	archive, err := download(ctx, target.Archive, progress)
	if err != nil {
		return err
	}
	defer os.Remove(archive)
	if target.SHA256 != "" {
		sum, err := fileSHA256(archive)
		if err != nil {
			return err
		}
		if !strings.EqualFold(sum, target.SHA256) {
			return fmt.Errorf("the downloaded archive does not match its digest; discarded")
		}
	}
	if progress != nil {
		progress(DownloadProgress{Kind: "extracting"})
	}
	if err := extract(archive, dir); err != nil {
		return err
	}
	command := filepath.Join(dir, strings.TrimPrefix(target.Cmd, "./"))
	if info, err := os.Stat(command); err != nil || info.IsDir() {
		return fmt.Errorf("the archive did not contain %s", target.Cmd)
	}
	if err := os.Chmod(command, 0o755); err != nil {
		return err
	}
	if progress != nil {
		progress(DownloadProgress{Kind: "done"})
	}
	return nil
}

// installNpm installs an agent distributed as an npm package into the app's cache, with the
// package manager the machine has. It reports the package manager's own progress, because an
// install that takes a minute would otherwise look like nothing happening.
func (s *Store) installNpm(ctx context.Context, agent *RegistryAgent, progress func(DownloadProgress)) error {
	tool, kind, ok := installJS()
	if !ok {
		return coded(CodeNotInstalled, "%s is an npm package, and installing one needs bun or npm on PATH", agent.Name)
	}
	dir := s.npmDir(agent.ID, agent.Version)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	args := []string{"install", "--no-audit", "--no-fund", "--no-save", agent.Distribution.Npx.Package}
	if kind == "bun" {
		args = []string{"add", agent.Distribution.Npx.Package}
	}
	command := exec.CommandContext(ctx, tool, args...)
	command.Dir = dir
	// The package manager's tarball cache is the user's (it is a cache, and sharing it makes a
	// second agent install cheaper); the installed package is not, it lands in `dir`.
	stderr, err := command.StderrPipe()
	if err != nil {
		return err
	}
	var installError bytes.Buffer
	command.Stdout = &installError
	if err := command.Start(); err != nil {
		return coded(CodeNotInstalled, "%s did not start: %v", tool, err)
	}
	scanner := bufio.NewScanner(stderr)
	for scanner.Scan() {
		if progress != nil {
			progress(DownloadProgress{Kind: "installing", Message: scanner.Text()})
		}
	}
	if err := command.Wait(); err != nil {
		return fmt.Errorf("installing %s failed: %w: %s", agent.Distribution.Npx.Package, err, strings.TrimSpace(installError.String()))
	}
	if _, ok := s.npmCommand(agent); !ok {
		return fmt.Errorf("%s installed, but it has no entry script the app can run", agent.Distribution.Npx.Package)
	}
	if progress != nil {
		progress(DownloadProgress{Kind: "done"})
	}
	return nil
}

// ClearAgentCache removes the downloaded builds of one agent, or of all of them.
func (s *Store) ClearAgentCache(spec string) error {
	if strings.TrimSpace(spec) == "" {
		return os.RemoveAll(s.cache)
	}
	kind, id := SplitSpec(spec)
	if kind != "acp" {
		return nil
	}
	return os.RemoveAll(filepath.Join(s.cache, id))
}

func fileSHA256(path string) (string, error) {
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer file.Close()
	hash := sha256.New()
	if _, err := io.Copy(hash, file); err != nil {
		return "", err
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}

// download fetches an archive into a temporary file, reporting progress as it goes.
func download(ctx context.Context, url string, progress func(DownloadProgress)) (string, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return "", err
	}
	client := &http.Client{Timeout: 30 * time.Minute}
	response, err := client.Do(request)
	if err != nil {
		return "", fmt.Errorf("cannot download %s: %w", url, err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return "", fmt.Errorf("cannot download %s: %s", url, response.Status)
	}
	file, err := os.CreateTemp("", "pulls-review-agent-*")
	if err != nil {
		return "", err
	}
	// A chunked response announces no length, and Go reports that as -1: a length the page could
	// divide by is 0, "not known", never a negative one.
	total := max(response.ContentLength, 0)
	var received int64
	buffer := make([]byte, 64*1024)
	for {
		if err := ctx.Err(); err != nil {
			file.Close()
			os.Remove(file.Name())
			return "", err
		}
		read, readErr := response.Body.Read(buffer)
		if read > 0 {
			if _, err := file.Write(buffer[:read]); err != nil {
				file.Close()
				os.Remove(file.Name())
				return "", err
			}
			received += int64(read)
			if progress != nil {
				progress(DownloadProgress{Kind: "downloading", Received: received, Total: total})
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			file.Close()
			os.Remove(file.Name())
			return "", readErr
		}
	}
	if err := file.Close(); err != nil {
		os.Remove(file.Name())
		return "", err
	}
	return file.Name(), nil
}

// extract unpacks an agent's archive into `dir`, refusing any entry that would land
// outside it.
func extract(archive, dir string) error {
	// The file is a nameless temporary, so the format is sniffed from its first bytes.
	file, err := os.Open(archive)
	if err != nil {
		return err
	}
	header := make([]byte, 4)
	read, _ := io.ReadFull(file, header)
	file.Close()
	switch {
	case read >= 2 && header[0] == 'P' && header[1] == 'K':
		return extractZip(archive, dir)
	case read >= 2 && header[0] == 0x1f && header[1] == 0x8b:
		return extractTar(archive, dir, func(r io.Reader) (io.Reader, error) { return gzip.NewReader(r) })
	case read >= 3 && header[0] == 'B' && header[1] == 'Z' && header[2] == 'h':
		return extractTar(archive, dir, func(r io.Reader) (io.Reader, error) { return bzip2.NewReader(r), nil })
	case read >= 3 && string(header[:3]) == "ust":
		return extractTar(archive, dir, func(r io.Reader) (io.Reader, error) { return r, nil })
	}
	return fmt.Errorf("cannot unpack %s: unknown archive format", filepath.Base(archive))
}

func insideDir(dir, name string) (string, error) {
	path := filepath.Join(dir, filepath.Clean("/"+name))
	relative, err := filepath.Rel(dir, path)
	if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("archive entry %q escapes the target directory", name)
	}
	return path, nil
}

func extractZip(archive, dir string) error {
	reader, err := zip.OpenReader(archive)
	if err != nil {
		return err
	}
	defer reader.Close()
	for _, entry := range reader.File {
		path, err := insideDir(dir, entry.Name)
		if err != nil {
			return err
		}
		if entry.FileInfo().IsDir() {
			if err := os.MkdirAll(path, 0o755); err != nil {
				return err
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return err
		}
		content, err := entry.Open()
		if err != nil {
			return err
		}
		mode := entry.Mode()
		if mode&0o111 == 0 {
			mode = 0o644
		} else {
			mode = 0o755
		}
		if err := writeFile(path, content, mode); err != nil {
			content.Close()
			return err
		}
		content.Close()
	}
	return nil
}

func extractTar(archive, dir string, wrap func(io.Reader) (io.Reader, error)) error {
	file, err := os.Open(archive)
	if err != nil {
		return err
	}
	defer file.Close()
	reader, err := wrap(file)
	if err != nil {
		return err
	}
	entries := tar.NewReader(reader)
	for {
		header, err := entries.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		path, err := insideDir(dir, header.Name)
		if err != nil {
			return err
		}
		switch header.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(path, 0o755); err != nil {
				return err
			}
		case tar.TypeReg:
			if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
				return err
			}
			mode := os.FileMode(0o644)
			if header.FileInfo().Mode()&0o111 != 0 {
				mode = 0o755
			}
			if err := writeFile(path, entries, mode); err != nil {
				return err
			}
		case tar.TypeSymlink:
			// Kept as a link: some agents ship a launcher pointing at the real binary.
			if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
				return err
			}
			os.Remove(path)
			if err := os.Symlink(header.Linkname, path); err != nil {
				return err
			}
		}
	}
}

func writeFile(path string, content io.Reader, mode os.FileMode) error {
	file, err := os.OpenFile(path, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, mode)
	if err != nil {
		return err
	}
	if _, err := io.Copy(file, content); err != nil {
		file.Close()
		return err
	}
	return file.Close()
}
