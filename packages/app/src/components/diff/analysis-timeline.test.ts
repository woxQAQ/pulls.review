import type { AgentMessage } from '@earendil-works/pi-agent-core'
import { fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai'
import { describe, expect, it } from 'vitest'
import { buildAnalysisTimeline, extractInspectedPaths } from './analysis-timeline'

describe('buildAnalysisTimeline', () => {
  it('pairs tool calls with their results, classifies categories, and never produces blank names', () => {
    const readCall = fauxToolCall('read_diffs', { paths: ['src/a.ts', 'src/b.ts'] })
    const blankAcpCall = { type: 'toolCall' as const, id: 'tc-acp', name: '', arguments: { kind: 'execute', title: 'Run git status', inputPreview: 'git status --short', status: 'in_progress' } }
    const submitCall = fauxToolCall('submit_grouping', { groups: [] })

    const messages: AgentMessage[] = [
      { role: 'system', content: 'sys', timestamp: 0 },
      { role: 'user', content: 'manifest', timestamp: 1 },
      fauxAssistantMessage([
        { type: 'thinking', thinking: 'Checking auth changes first.' },
        readCall,
        blankAcpCall,
      ], { stopReason: 'toolUse' }),
      { role: 'toolResult', toolCallId: readCall.id, toolName: 'read_diffs', content: [{ type: 'text', text: 'diff body' }], isError: false, timestamp: 2 },
      fauxAssistantMessage([submitCall, fauxText('Done.')], { stopReason: 'toolUse' }),
      { role: 'toolResult', toolCallId: submitCall.id, toolName: 'submit_grouping', content: [{ type: 'text', text: 'Missing paths: src/c.ts' }], isError: true, timestamp: 3 },
    ]

    const timeline = buildAnalysisTimeline(messages, true)
    expect(timeline.map(item => item.kind)).toEqual(['thinking', 'tool', 'tool', 'tool', 'validation', 'text'])

    const readEntry = timeline[1]!
    expect(readEntry).toMatchObject({ kind: 'tool', category: 'read', status: 'completed', summary: 'src/a.ts +1' })

    const acpEntry = timeline[2]!
    expect(acpEntry).toMatchObject({ kind: 'tool', category: 'command', name: 'execute', title: 'Run git status', summary: 'git status --short', status: 'running' })

    const validationEntry = timeline[4]!
    expect(validationEntry).toMatchObject({ kind: 'validation', ok: false, message: 'Missing paths: src/c.ts' })
  })

  it('extracts inspected diff paths across relative and absolute tool arguments', () => {
    const known = new Set(['src/a.ts', 'src/b.ts', 'src/c.ts'])
    const messages: AgentMessage[] = [
      fauxAssistantMessage([
        fauxToolCall('read_diffs', { paths: ['src/a.ts'] }),
        fauxToolCall('Read', { file_path: '/repo/project/src/b.ts' }),
      ], { stopReason: 'toolUse' }),
    ]
    expect([...extractInspectedPaths(messages, known)].sort()).toEqual(['src/a.ts', 'src/b.ts'])
  })
})
