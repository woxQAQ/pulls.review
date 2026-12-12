package acp

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/woxQAQ/pulls.review/packages/desktop/internal/locate"
)

// AgentModel is one model an agent offers for its sessions.
type AgentModel struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// OpenedSession is a session the page can send prompt turns to. The page owns the prompt
// text and validates the answers; this side owns the process, the protocol and the
// read-only sandbox.
type OpenedSession struct {
	// RunID names the live session for `Prompt` and `Close`.
	RunID string `json:"runId"`
	// Agent is the spec that was opened, echoed back for the page to record.
	Agent string `json:"agent"`
	// SessionID is the ACP session id, which a chat can be resumed from after a restart.
	SessionID string `json:"sessionId"`
	// Model is the model the session runs with, as the agent reported it.
	Model string `json:"model"`
	// Cwd is the directory the agent runs in: the repository for a local diff, else a
	// scratch directory holding nothing but the patch.
	Cwd string `json:"cwd"`
	// PatchPath is the diff file the system prompt tells the agent to read.
	PatchPath string `json:"patchPath"`
	// Models are the agent's model choices, when it reports any.
	Models []AgentModel `json:"models"`
}

// OpenRequest opens one agent session for one review.
type OpenRequest struct {
	// Agent is `acp:<registry id>` or `custom:<id>`.
	Agent string `json:"agent"`
	// Model is `''` for the agent's own default.
	Model string `json:"model"`
	// ProjectID scopes the review to a registered repository; `''` is a GitHub diff,
	// which runs in a scratch directory so the agent cannot read any repository.
	ProjectID string `json:"projectId"`
	// Patch is the diff as text, written for the agent to read. `''` probes the agent
	// without a review (Settings lists its models that way).
	Patch string `json:"patch"`
	// SessionID continues an existing ACP conversation (`session/load`), for a chat
	// after the app restarted.
	SessionID string `json:"sessionId"`
}

// PromptResult is how a prompt turn ended.
type PromptResult struct {
	// StopReason is "done", "error" or "aborted".
	StopReason string `json:"stopReason"`
	Error      string `json:"error,omitempty"`
	Code       string `json:"code,omitempty"`
}

// live is one running agent process and the session on it.
type live struct {
	opened    OpenedSession
	command   *exec.Cmd
	cancel    context.CancelFunc
	conn      *acpsdk.ClientSideConnection
	sandbox   *sandbox
	stderr    *tailBuffer
	projectID string
	scratch   string
	patchPath string

	// mu guards the turn: one prompt at a time per session.
	mu       sync.Mutex
	busy     bool
	lastUsed time.Time
	closed   bool
}

// tailBuffer keeps the last few kilobytes an agent printed to stderr, for the error a
// failed turn reports.
type tailBuffer struct {
	mu    sync.Mutex
	data  []byte
	limit int
}

func (b *tailBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.data = append(b.data, p...)
	if len(b.data) > b.limit {
		b.data = b.data[len(b.data)-b.limit:]
	}
	return len(p), nil
}

func (b *tailBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return strings.TrimSpace(string(b.data))
}

// idleness is how long a finished session stays alive for a follow-up question before its
// process is reclaimed. A review is a burst of turns, so ten minutes is generous.
const idleness = 10 * time.Minute

// Service owns agent processes and the protocol on them. Bound to the page as
// `acpService`; nothing here writes to the repository.
type Service struct {
	Store *Store
	// Locator finds a project's directories; nil when no project can be reviewed.
	Locator locate.Locator

	mu       sync.Mutex
	sessions map[string]*live
	reaper   sync.Once
	closed   bool
}

func (s *Service) init() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.sessions == nil {
		s.sessions = map[string]*live{}
	}
}

// AgentInfo is the Settings list, refreshed from the registry on demand.
func (s *Service) Agents() []AgentInfo { return s.Store.ListAgents() }

// RefreshRegistry fetches the ACP registry, then lists the agents again.
func (s *Service) RefreshRegistry(ctx context.Context) ([]AgentInfo, error) {
	if err := s.Store.Refresh(ctx); err != nil {
		return s.Store.ListAgents(), err
	}
	return s.Store.ListAgents(), nil
}

// Open starts an agent for one review. It resolves what to run (see `Store.Resolve`),
// writes the patch where the agent can read it, and negotiates a session read-only.
func (s *Service) Open(ctx context.Context, request OpenRequest) (*OpenedSession, error) {
	s.init()
	launch, err := s.Store.Resolve(request.Agent)
	if err != nil {
		return nil, err
	}
	cwd, patchDir, scratch, err := s.directories(request.ProjectID)
	if err != nil {
		return nil, err
	}
	runID, err := newID()
	if err != nil {
		return nil, err
	}
	patchPath := ""
	if strings.TrimSpace(request.Patch) != "" {
		if err := os.MkdirAll(patchDir, 0o755); err != nil {
			return nil, err
		}
		patchPath = filepath.Join(patchDir, runID+".patch")
		if err := os.WriteFile(patchPath, []byte(request.Patch), 0o644); err != nil {
			return nil, err
		}
	}

	processCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	command := exec.CommandContext(processCtx, launch.Argv[0], launch.Argv[1:]...)
	command.Dir = cwd
	command.Env = append(os.Environ(), envPairs(launch.Env)...)
	stdin, err := command.StdinPipe()
	if err != nil {
		cancel()
		os.Remove(patchPath)
		return nil, err
	}
	stdout, err := command.StdoutPipe()
	if err != nil {
		cancel()
		os.Remove(patchPath)
		return nil, err
	}
	stderr := &tailBuffer{limit: 8 << 10}
	command.Stderr = stderr
	if err := command.Start(); err != nil {
		cancel()
		os.Remove(patchPath)
		return nil, coded(CodeNotInstalled, "%s did not start: %v", launch.Argv[0], err)
	}

	agent := &sandbox{root: cwd, patchPath: patchPath}
	if scratch != "" {
		// A GitHub diff has no repository: nothing but the patch is readable.
		agent.root = ""
	}
	conn := acpsdk.NewClientSideConnection(agent, stdin, stdout)
	session := &live{
		opened:    OpenedSession{RunID: runID, Agent: request.Agent, Cwd: cwd, PatchPath: patchPath, Models: []AgentModel{}},
		command:   command,
		cancel:    cancel,
		conn:      conn,
		sandbox:   agent,
		stderr:    stderr,
		projectID: request.ProjectID,
		scratch:   scratch,
		patchPath: patchPath,
		lastUsed:  time.Now(),
	}

	fail := func(err error) (*OpenedSession, error) {
		session.stop()
		return nil, err
	}

	hello, err := answer(session.stop, func() (handshake, error) { return session.initialize(ctx) })
	if err != nil {
		return fail(err)
	}
	capabilities, authMethods := hello.capabilities, hello.authMethods
	options := []acpsdk.SessionConfigOption{}
	if request.SessionID != "" {
		if !capabilities.LoadSession {
			return fail(coded(CodeSessionLost, "%s cannot reopen a conversation; analyze again to chat", request.Agent))
		}
		response, err := answer(session.stop, func() (acpsdk.LoadSessionResponse, error) {
			return conn.LoadSession(ctx, acpsdk.LoadSessionRequest{Cwd: cwd, SessionId: acpsdk.SessionId(request.SessionID), McpServers: []acpsdk.McpServer{}})
		})
		if err != nil {
			return fail(codedWith(CodeSessionLost, err, "%s no longer has this conversation", request.Agent))
		}
		session.opened.SessionID = request.SessionID
		options = response.ConfigOptions
		session.opened.Models = modelsOf(options)
		session.opened.Model = currentModel(options)
	} else {
		response, err := answer(session.stop, func() (acpsdk.NewSessionResponse, error) {
			return conn.NewSession(ctx, acpsdk.NewSessionRequest{Cwd: cwd, McpServers: []acpsdk.McpServer{}})
		})
		if err != nil {
			if len(authMethods) > 0 {
				return fail(coded(CodeNotInstalled, "%s wants you to sign in first (%s); its own CLI does that", request.Agent, strings.Join(authMethods, ", ")))
			}
			return fail(codedWith("", err, "%s could not start a session", request.Agent))
		}
		session.opened.SessionID = string(response.SessionId)
		options = response.ConfigOptions
		session.opened.Models = modelsOf(options)
		session.opened.Model = currentModel(options)
	}

	if request.Model != "" && request.Model != session.opened.Model {
		if err := session.setModel(ctx, options, request.Model); err != nil {
			session.stop()
			return nil, err
		}
		session.opened.Model = request.Model
	}

	s.mu.Lock()
	s.sessions[runID] = session
	s.mu.Unlock()
	s.reapInBackground()
	return &session.opened, nil
}

// directories picks where the agent runs: a registered project's worktree, or a scratch
// directory for a diff that belongs to no checkout.
func (s *Service) directories(projectID string) (cwd, patchDir, scratch string, err error) {
	if projectID == "" {
		scratch, err = os.MkdirTemp("", "pulls-review-review-")
		if err != nil {
			return "", "", "", err
		}
		return scratch, scratch, scratch, nil
	}
	if s.Locator == nil {
		return "", "", "", errors.New("no projects are registered")
	}
	location, err := s.Locator.Locate(projectID)
	if err != nil {
		return "", "", "", err
	}
	return location.Path, filepath.Join(location.CommonDir, "pulls-review", "agent"), "", nil
}

// handshake is what an agent answers `initialize` with: what it can do, and how a user signs
// in when it needs one.
type handshake struct {
	capabilities acpsdk.AgentCapabilities
	authMethods  []string
}

// handshakeTimeout bounds how long an agent may take to answer the requests that start a
// session. A cold `bun` or an agent that waits on something it will never get are otherwise
// indistinguishable from a slow one, and the page has nothing to show while it waits.
const handshakeTimeout = 90 * time.Second

// answer waits for one handshake call with a deadline. The protocol library waits for a
// response with no way to cancel it, so the only way back out is to stop the process: that
// ends the read the wait is blocked on.
func answer[T any](stop func(), call func() (T, error)) (T, error) {
	type outcome struct {
		value T
		err   error
	}
	done := make(chan outcome, 1)
	go func() {
		value, err := call()
		done <- outcome{value, err}
	}()
	timer := time.NewTimer(handshakeTimeout)
	defer timer.Stop()
	select {
	case result := <-done:
		return result.value, result.err
	case <-timer.C:
		stop()
		var zero T
		return zero, coded(CodeNoAnswer, "the agent did not answer within %s; it may be installing itself or waiting for a sign-in", handshakeTimeout)
	}
}

// initialize negotiates the protocol. The client claims only what it implements: reading
// files, and nothing that writes, executes or opens a terminal.
func (l *live) initialize(ctx context.Context) (handshake, error) {
	response, err := l.conn.Initialize(ctx, acpsdk.InitializeRequest{
		ProtocolVersion: acpsdk.ProtocolVersionNumber,
		ClientInfo:      &acpsdk.Implementation{Name: "pulls.review", Version: "1"},
		ClientCapabilities: acpsdk.ClientCapabilities{
			Fs:       acpsdk.FileSystemCapabilities{ReadTextFile: true, WriteTextFile: false},
			Terminal: false,
		},
	})
	if err != nil {
		return handshake{}, codedWith("", err, "the agent refused to initialize")
	}
	methods := make([]string, 0, len(response.AuthMethods))
	for _, method := range response.AuthMethods {
		switch {
		case method.Agent != nil && method.Agent.Name != "":
			methods = append(methods, method.Agent.Name)
		case method.Terminal != nil:
			methods = append(methods, "terminal")
		}
	}
	return handshake{capabilities: response.AgentCapabilities, authMethods: methods}, nil
}

// selectChoices flattens a model option's choices, grouped or not.
func selectChoices(option *acpsdk.SessionConfigOptionSelect) []acpsdk.SessionConfigSelectOption {
	choices := make([]acpsdk.SessionConfigSelectOption, 0, 4)
	if option.Options.Ungrouped != nil {
		choices = append(choices, *option.Options.Ungrouped...)
	}
	if option.Options.Grouped != nil {
		for _, group := range *option.Options.Grouped {
			choices = append(choices, group.Options...)
		}
	}
	return choices
}

func modelsOf(options []acpsdk.SessionConfigOption) []AgentModel {
	models := make([]AgentModel, 0, 4)
	for _, option := range options {
		selectOption := option.Select
		if selectOption == nil {
			continue
		}
		if selectOption.Category == nil || *selectOption.Category != acpsdk.SessionConfigOptionCategoryModel {
			continue
		}
		for _, choice := range selectChoices(selectOption) {
			models = append(models, AgentModel{ID: string(choice.Value), Name: choice.Name})
		}
	}
	return models
}

func currentModel(options []acpsdk.SessionConfigOption) string {
	for _, option := range options {
		if option.Select == nil {
			continue
		}
		if option.Select.Category == nil || *option.Select.Category != acpsdk.SessionConfigOptionCategoryModel {
			continue
		}
		return string(option.Select.CurrentValue)
	}
	return ""
}

// setModel picks the model on a session through `session/set_config_option`, which is how
// the protocol reports model choices. `options` are the ones the session was created with.
func (l *live) setModel(ctx context.Context, options []acpsdk.SessionConfigOption, model string) error {
	for _, option := range options {
		if option.Select == nil || option.Select.Category == nil {
			continue
		}
		if *option.Select.Category != acpsdk.SessionConfigOptionCategoryModel {
			continue
		}
		request := acpsdk.SetSessionConfigOptionRequest{
			ValueId: &acpsdk.SetSessionConfigOptionValueId{
				ConfigId:  option.Select.Id,
				SessionId: acpsdk.SessionId(l.opened.SessionID),
				Value:     acpsdk.SessionConfigValueId(model),
			},
		}
		if _, err := l.conn.SetSessionConfigOption(ctx, request); err != nil {
			return coded("", "the agent would not switch to %s: %v", model, err)
		}
		return nil
	}
	return coded("", "this agent offers no model choice")
}

// Prompt runs one turn and streams what the agent does to `emit`. It returns when the
// turn ends; a failure is reported both as an error and, for the page, in the stream.
func (s *Service) Prompt(ctx context.Context, runID, text string, emit func(StreamEvent)) (PromptResult, error) {
	session, ok := s.find(runID)
	if !ok {
		return PromptResult{}, coded(CodeSessionLost, "the agent session is gone; analyze again to chat")
	}
	session.mu.Lock()
	if session.busy {
		session.mu.Unlock()
		return PromptResult{}, errors.New("this session is already answering")
	}
	session.busy = true
	session.sandbox.setEmit(func(update StreamUpdate) {
		if emit != nil {
			emit(StreamEvent{Kind: "update", Update: &update})
		}
	})
	session.mu.Unlock()
	defer func() {
		session.sandbox.setEmit(nil)
		session.mu.Lock()
		session.busy = false
		session.lastUsed = time.Now()
		session.mu.Unlock()
	}()

	// A page that navigates away ends the turn: tell the agent, so it stops working on an
	// answer nobody will read, instead of being killed mid-tool-call.
	turnDone := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			_ = session.conn.Cancel(context.Background(), acpsdk.CancelNotification{SessionId: acpsdk.SessionId(session.opened.SessionID)})
		case <-turnDone:
		}
	}()
	defer close(turnDone)

	_, err := session.conn.Prompt(ctx, acpsdk.PromptRequest{
		SessionId: acpsdk.SessionId(session.opened.SessionID),
		Prompt:    []acpsdk.ContentBlock{acpsdk.TextBlock(text)},
	})
	result := PromptResult{StopReason: "done"}
	if err != nil {
		if ctx.Err() != nil || errors.Is(err, context.Canceled) {
			result = PromptResult{StopReason: "aborted"}
		} else {
			message := err.Error()
			if tail := session.stderr.String(); tail != "" && !strings.Contains(message, tail) {
				message = strings.TrimSpace(message + ": " + tail)
			}
			result = PromptResult{StopReason: "error", Error: message, Code: CodeOf(err)}
		}
	}
	if emit != nil {
		emit(StreamEvent{Kind: "end", StopReason: result.StopReason, Error: result.Error, Code: result.Code})
	}
	return result, nil
}

func (s *Service) find(runID string) (*live, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	session, ok := s.sessions[runID]
	if !ok || session.closed {
		return nil, false
	}
	return session, true
}

// Close ends a session and reclaims its process and its patch.
func (s *Service) Close(runID string) {
	s.mu.Lock()
	session, ok := s.sessions[runID]
	delete(s.sessions, runID)
	s.mu.Unlock()
	if ok {
		session.stop()
	}
}

// Cancel stops the turn `runID` is answering: the protocol's own `session/cancel` first,
// then the process if the agent does not settle. The session itself stays alive, so the
// next question continues the conversation.
func (s *Service) Cancel(ctx context.Context, runID string) error {
	session, ok := s.find(runID)
	if !ok {
		return nil
	}
	session.mu.Lock()
	busy := session.busy
	session.mu.Unlock()
	if !busy {
		return nil
	}
	if err := session.conn.Cancel(ctx, acpsdk.CancelNotification{SessionId: acpsdk.SessionId(session.opened.SessionID)}); err != nil {
		return err
	}
	return nil
}

// CloseAll ends every session; the app calls it before it quits.
func (s *Service) CloseAll() {
	s.mu.Lock()
	s.closed = true
	sessions := s.sessions
	s.sessions = map[string]*live{}
	s.mu.Unlock()
	for _, session := range sessions {
		session.stop()
	}
}

// stop ends one process, its patch and its scratch directory.
func (l *live) stop() {
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return
	}
	l.closed = true
	l.mu.Unlock()
	l.cancel()
	if l.command.Process != nil {
		_ = l.command.Process.Kill()
	}
	_ = l.command.Wait()
	if l.patchPath != "" {
		os.Remove(l.patchPath)
	}
	if l.scratch != "" {
		os.RemoveAll(l.scratch)
	}
}

// reapInBackground reclaims sessions nobody has asked anything for a while, so a review
// that moved on does not hold coding agents (and their memory) open.
func (s *Service) reapInBackground() {
	s.reaper.Do(func() {
		go func() {
			for {
				time.Sleep(time.Minute)
				now := time.Now()
				s.mu.Lock()
				if s.closed {
					s.mu.Unlock()
					return
				}
				stale := make([]*live, 0, 2)
				for id, session := range s.sessions {
					session.mu.Lock()
					idle := !session.busy && now.Sub(session.lastUsed) > idleness
					session.mu.Unlock()
					if idle {
						delete(s.sessions, id)
						stale = append(stale, session)
					}
				}
				s.mu.Unlock()
				for _, session := range stale {
					session.stop()
				}
			}
		}()
	})
}

func envPairs(env map[string]string) []string {
	pairs := make([]string, 0, len(env))
	for name, value := range env {
		pairs = append(pairs, name+"="+value)
	}
	return pairs
}

func newID() (string, error) {
	buffer := make([]byte, 12)
	if _, err := rand.Read(buffer); err != nil {
		return "", err
	}
	return hex.EncodeToString(buffer), nil
}

// codedWith wraps a failure that came from the agent, giving it a code when the caller
// knows one.
func codedWith(code string, err error, format string, args ...any) error {
	message := fmt.Sprintf(format, args...)
	if err != nil && err.Error() != "" {
		message += ": " + err.Error()
	}
	if code == "" {
		return errors.New(message)
	}
	return &CodedError{Code: code, Message: message}
}
