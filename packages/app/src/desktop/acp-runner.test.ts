import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { AnalysisPlanEntry, LlmSession } from '@pulls.review/core/cache'
import type { DiffsPayload } from '@pulls.review/core/types'
import type { LlmRunner } from '../analyze/llm-runner'
import type { createAcpRunner as createAcpRunnerType } from './acp-runner'
import type { DesktopBridge } from './bridge'
import type { OpenedSession, OpenRequest, PromptResult, StreamEvent } from './mygo'
import { assistantMessage } from '@pulls.review/core/llm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { settings } from '../state/settings'
import { createAcpRunner, createAcpTurn } from './acp-runner'

const chatDiff: DiffsPayload = {
  ref: { kind: 'github-pr', owner: 'o', repo: 'r', number: '1' },
  title: 'Add the thing',
  files: [
    { path: 'a.ts', sha: 'a1', status: 'added', additions: 1, deletions: 0, isBinary: false, hunks: [] },
  ],
}

const noFallback: LlmRunner = {
  isSetup: () => false,
  analyze: () => Promise.reject(new Error('no fallback')),
  chat: () => Promise.reject(new Error('no fallback')),
}

describe('createAcpRunner chat', () => {
  const originalLlm = settings.value.llm
  let opens: OpenRequest[]
  let prompts: { runId: string, text: string }[]
  /** The listener of each `Channel` a turn created, in order; the fake prompt emits through it. */
  let channelListeners: ((event: StreamEvent) => void)[]

  /** The acp binding's call signatures without the `with` marker the page never invokes. */
  type AcpCalls = {
    [K in keyof DesktopBridge['acp']]: (...args: Parameters<DesktopBridge['acp'][K]>) => ReturnType<DesktopBridge['acp'][K]>
  }

  /** A bridge whose open/prompt behavior each test scripts; the other calls are inert stubs. */
  function fakeBridge(script: {
    open?: (request: OpenRequest, n: number) => Promise<OpenedSession>
    prompt?: (runId: string, text: string, emit: (event: StreamEvent) => void) => Promise<PromptResult>
  }): DesktopBridge {
    let openN = 0
    const acp: AcpCalls = {
      open: (request: OpenRequest): Promise<OpenedSession | null> => {
        opens.push(request)
        openN += 1
        return script.open
          ? script.open(request, openN)
          : Promise.resolve({ runId: `run-${openN}`, agent: request.agent, sessionId: request.sessionId || `sess-new-${openN}`, model: '', cwd: '/tmp', patchPath: '/tmp/p.patch', models: [] })
      },
      prompt: (runId: string, text: string): Promise<PromptResult> => {
        prompts.push({ runId, text })
        const emit = channelListeners.shift()
        return script.prompt && emit
          ? script.prompt(runId, text, emit)
          : Promise.resolve({ stopReason: 'done' })
      },
      cancel: () => Promise.resolve(),
      close: () => Promise.resolve(),
      listAgents: () => Promise.resolve([]),
      probe: () => Promise.resolve(null),
      refreshRegistry: () => Promise.resolve([]),
      installAgent: () => Promise.resolve(),
      clearAgentCache: () => Promise.resolve(),
      saveCustomAgent: () => Promise.resolve(),
      deleteCustomAgent: () => Promise.resolve(),
    }
    return { acp: acp as DesktopBridge['acp'] } as DesktopBridge
  }

  function chatSession(id: string): LlmSession {
    return {
      messages: [
        { role: 'user', content: 'analyze this pull request', timestamp: 0 },
        assistantMessage('acp', 'acp', [{ type: 'text', text: 'Grouped into one group.' }]),
      ],
      chatStartIndex: 2,
      agent: { agent: 'fake-acp', id, protocol: 'acp' },
    }
  }

  function chatInput(runner: ReturnType<typeof createAcpRunnerType>, id: string) {
    return runner.chat({
      diff: chatDiff,
      session: chatSession(id),
      text: 'why one group?',
      signal: new AbortController().signal,
      onMessages: () => {},
      onGroupingUpdate: () => {},
    })
  }

  beforeEach(() => {
    opens = []
    prompts = []
    channelListeners = []
    settings.value = { ...settings.value, llm: { ...settings.value.llm, provider: 'acp', acpAgent: 'fake-acp', acpModel: '' } }
    // `Channel` asks the mygo runtime for a channel; the test records each channel's listener.
    ;(globalThis as Record<string, unknown>).mygo = {
      channel: (onMessage: (event: StreamEvent) => void) => {
        channelListeners.push(onMessage)
        return {}
      },
    }
  })

  afterEach(() => {
    settings.value = { ...settings.value, llm: originalLlm }
    delete (globalThis as Record<string, unknown>).mygo
  })

  it('keeps the whole transcript when the chat answers', async () => {
    const bridge = fakeBridge({
      prompt: (_runId, _text, emit) => {
        emit({ kind: 'update', update: { kind: 'text', text: 'Because the files change together.' } })
        return Promise.resolve({ stopReason: 'done' })
      },
    })
    const messages = await chatInput(createAcpRunner(bridge, noFallback), 'sess-happy')

    expect(messages.map(message => message.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(messages[0]).toMatchObject({ role: 'user', content: 'analyze this pull request' })
    expect(messages[2]).toMatchObject({ role: 'user', content: 'why one group?' })
    const reply = messages.at(-1) as AssistantMessage
    expect(reply.content).toEqual([{ type: 'text', text: 'Because the files change together.' }])
  })

  it('rebuilds a lost session: reload first, then a fresh session seeded with the conversation', async () => {
    const bridge = fakeBridge({
      open: (request, n) => {
        if (n === 2)
          return Promise.reject(new Error('[agent-session-lost] fake-acp cannot reopen a conversation; analyze again to chat'))
        return Promise.resolve({ runId: `run-${n}`, agent: request.agent, sessionId: request.sessionId || `sess-new-${n}`, model: '', cwd: '/tmp', patchPath: '/tmp/p.patch', models: [] })
      },
      prompt: (runId, _text, emit) => {
        if (runId === 'run-1')
          return Promise.reject(new Error('[agent-session-lost] the agent session is gone; analyze again to chat'))
        emit({ kind: 'update', update: { kind: 'text', text: 'They share one purpose.' } })
        return Promise.resolve({ stopReason: 'done' })
      },
    })
    const messages = await chatInput(createAcpRunner(bridge, noFallback), 'sess-gone-1')

    // Tier 1 reloads the same ACP session; Tier 2 opens a fresh one.
    expect(opens.map(request => request.sessionId)).toEqual(['sess-gone-1', 'sess-gone-1', ''])
    expect(prompts).toHaveLength(2)
    const seeded = prompts[1]!.text
    expect(seeded).toContain('CHAT RESUMED IN A FRESH SESSION')
    expect(seeded).toContain('Grouped into one group.')
    expect(seeded).toContain('why one group?')
    // A rebuilt session learns where the patch is; the transcript keeps the bare question.
    expect(seeded).toContain('/tmp/p.patch')
    expect(messages.map(message => message.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(messages[2]).toMatchObject({ role: 'user', content: 'why one group?' })
  })

  it('tells the reviewer to re-analyze when the agent forgot the conversation entirely', async () => {
    const bridge = fakeBridge({
      open: () => Promise.reject(new Error('[agent-session-lost] fake-acp no longer has this conversation')),
    })
    // All three opens (resume, reload, fresh) reject, so the mapped diagnostic surfaces.
    await expect(chatInput(createAcpRunner(bridge, noFallback), 'sess-gone-2')).rejects.toThrow(/no longer has this conversation/)
    expect(opens.map(request => request.sessionId)).toEqual(['sess-gone-2', 'sess-gone-2', ''])
  })
})

describe('createAcpTurn', () => {
  it('merges incremental tool updates without blanking out tool names and preserves previews', () => {
    let latest: AgentMessage[] = []
    const turn = createAcpTurn(messages => latest = messages)

    // Initial tool_call arrives with empty name/title, then update fills title/inputPreview, then completes.
    turn.apply({
      kind: 'tool',
      tool: { id: 'tc-1', name: '', title: '', kind: 'execute', status: 'pending', paths: [] },
    })
    turn.apply({
      kind: 'tool',
      tool: { id: 'tc-1', name: 'bash', title: 'Inspect git diff', kind: 'execute', status: 'in_progress', paths: ['src/app.ts'], inputPreview: 'git diff --stat' },
    })
    // Subsequent delta omits name/title again (status-only update) - must NOT erase merged metadata.
    turn.apply({
      kind: 'tool',
      tool: { id: 'tc-1', name: '', title: '', kind: '', status: 'completed', paths: [], outputPreview: '1 file changed' },
    })

    const assistant = latest.find(m => m.role === 'assistant') as AssistantMessage
    expect(assistant).toBeDefined()
    const call = assistant.content.find(part => part.type === 'toolCall')
    expect(call).toMatchObject({
      type: 'toolCall',
      id: 'tc-1',
      name: 'bash',
      arguments: expect.objectContaining({
        title: 'Inspect git diff',
        inputPreview: 'git diff --stat',
        outputPreview: '1 file changed',
        paths: ['src/app.ts'],
        status: 'completed',
      }),
    })

    const result = latest.find(m => m.role === 'toolResult') as { toolName: string, content: { text: string }[] }
    expect(result.toolName).toBe('bash')
    expect(result.content[0]?.text).toBe('1 file changed')
  })

  it('captures thought chunks as ThinkingContent and forwards structured plan updates', () => {
    let latest: AgentMessage[] = []
    let latestPlan: AnalysisPlanEntry[] = []
    const turn = createAcpTurn(
      messages => latest = messages,
      [],
      plan => latestPlan = plan,
    )

    turn.apply({ kind: 'thought', text: 'First I will inspect ' })
    turn.apply({ kind: 'thought', text: 'the auth module.' })
    turn.apply({
      kind: 'plan',
      entries: ['Read auth', 'Group files'],
      plan: [
        { content: 'Read auth', status: 'in_progress' },
        { content: 'Group files', status: 'pending' },
      ],
    })
    turn.apply({ kind: 'text', text: '{"groups":[]}' })

    const assistant = turn.all().find(m => m.role === 'assistant') as AssistantMessage
    expect(assistant.content).toEqual([
      { type: 'thinking', thinking: 'First I will inspect the auth module.' },
      { type: 'text', text: '{"groups":[]}' },
    ])
    expect(latestPlan).toEqual([
      { content: 'Read auth', status: 'in_progress' },
      { content: 'Group files', status: 'pending' },
    ])
    expect(latest.length).toBeGreaterThan(0)
  })
})
