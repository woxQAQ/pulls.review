package acp

import (
	"context"
	"errors"

	"github.com/egoist/mygo"
)

// AcpService is `Service` as a page calls it: the same operations, with the two things
// that stream (a prompt turn, an agent download) sent through a channel. Keeping the
// binding in its own file lets everything above be tested without a window.
type AcpService struct {
	service *Service
}

// NewAcpService binds a service's methods to the page.
func NewAcpService(service *Service) *AcpService {
	return &AcpService{service: service}
}

// ListAgents lists every ACP agent the page can choose: the registry's, labelled with how
// each would run on this machine, then the user's own.
func (s *AcpService) ListAgents() []AgentInfo {
	return s.service.Agents()
}

// RefreshRegistry fetches the ACP agent registry again, then lists the agents.
func (s *AcpService) RefreshRegistry(ctx context.Context) ([]AgentInfo, error) {
	return s.service.RefreshRegistry(ctx)
}

// InstallAgent downloads an agent's build for this machine into the app's cache, sending
// its progress.
func (s *AcpService) InstallAgent(ctx context.Context, agent string, progress *mygo.Channel[DownloadProgress]) error {
	return s.service.Store.InstallAgent(ctx, agent, func(step DownloadProgress) {
		if progress != nil {
			_ = progress.Send(step)
		}
	})
}

// ClearAgentCache deletes the builds the app downloaded for one agent; an empty id
// deletes all of them.
func (s *AcpService) ClearAgentCache(agent string) error {
	return s.service.Store.ClearAgentCache(agent)
}

// SaveCustomAgent adds or replaces a custom ACP agent.
func (s *AcpService) SaveCustomAgent(spec CustomAgent) error {
	return s.service.Store.SaveCustom(spec)
}

// DeleteCustomAgent forgets a custom ACP agent.
func (s *AcpService) DeleteCustomAgent(id string) error {
	return s.service.Store.DeleteCustom(id)
}

// Open starts a session for one review and returns what the page needs to prompt it: the
// ACP session id, the directory the agent runs in, and the patch it can read.
func (s *AcpService) Open(ctx context.Context, request OpenRequest) (*OpenedSession, error) {
	return s.service.Open(ctx, request)
}

// Probe opens and closes a session only to report its models, for the Settings list.
func (s *AcpService) Probe(ctx context.Context, agent string) (*OpenedSession, error) {
	opened, err := s.service.Open(ctx, OpenRequest{Agent: agent})
	if err != nil {
		return nil, err
	}
	s.service.Close(opened.RunID)
	return opened, nil
}

// Prompt runs one turn, streaming what the agent does. The returned result says how the
// turn ended; the same outcome is the last stream event.
func (s *AcpService) Prompt(ctx context.Context, runID, text string, events *mygo.Channel[StreamEvent]) (PromptResult, error) {
	if events == nil {
		return PromptResult{}, errors.New("a prompt turn needs a channel for its events")
	}
	return s.service.Prompt(ctx, runID, text, func(event StreamEvent) {
		_ = events.Send(event)
	})
}

// Cancel stops the turn a session is answering; the session itself stays alive.
func (s *AcpService) Cancel(ctx context.Context, runID string) error {
	return s.service.Cancel(ctx, runID)
}

// CloseAll ends every session; the app calls it before it quits.
func (s *AcpService) CloseAll() {
	s.service.CloseAll()
}

// Close ends a session and reclaims its process and patch.
func (s *AcpService) Close(runID string) {
	s.service.Close(runID)
}
