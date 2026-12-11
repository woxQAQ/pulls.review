import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { AnalysisPlanEntry } from '@pulls.review/core/cache'
import { describe, expect, it } from 'vitest'
import { createAcpTurn } from './acp-runner'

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
