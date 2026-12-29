import type { AgentEvent, SubagentUpdate, TurnId } from '@harbor/contracts'
import { asRecord, asString, summarizeOutput } from '../../../../event-normalizer/index.js'

function statusOf(value: unknown): SubagentUpdate['status'] {
  switch (value) {
    case 'pendingInit': return 'starting'
    case 'running':
    case 'completed':
    case 'interrupted': return value
    case 'errored': return 'failed'
    case 'shutdown': return 'interrupted'
    default: return 'unknown'
  }
}

export function collaborationUpdates(item: Record<string, unknown>): SubagentUpdate[] {
  const states = asRecord(item.agentsStates) ?? {}
  const ids = new Set(Object.keys(states))
  if (Array.isArray(item.receiverThreadIds)) {
    for (const id of item.receiverThreadIds) if (typeof id === 'string') ids.add(id)
  }
  const spawn = item.tool === 'spawnAgent' || item.tool === 'spawn_agent'
  const task = spawn && asString(item.prompt)
  return [...ids].filter(id => id.trim()).map(id => {
    const state = asRecord(states[id])
    const message = asString(state?.message)
    // A successful call (including wait timeouts) says nothing about completion.
    return {
      id,
      ...(task ? { task: summarizeOutput(task, 2000) } : {}),
      ...(state ? { status: statusOf(state.status) } : spawn ? { status: 'unknown' as const } : {}),
      ...(message ? { message: summarizeOutput(message, 8000) } : {})
    }
  })
}

export function activityUpdate(item: Record<string, unknown>): SubagentUpdate | undefined {
  const id = asString(item.agentThreadId)
  if (!id?.trim()) return
  const name = asString(item.agentPath)
  const status = item.kind === 'started' ? 'running'
    : item.kind === 'completed' || item.kind === 'interrupted' ? item.kind : undefined
  return { id, ...(name ? { name } : {}), ...(status ? { status } : {}) }
}

// Carry standalone parent activity through existing replayable tool events.
export function activityEvents(turnId: TurnId, key: string, update: SubagentUpdate): AgentEvent[] {
  const toolCallId = 'codex-activity:' + key
  return [
    { type: 'tool.started', turnId, toolCallId, toolName: 'subAgentActivity', toolKind: 'subagent_activity', input: {} },
    { type: 'tool.finished', turnId, toolCallId, ok: true, outputSummary: '', subagents: [update] }
  ]
}

// Ignore late thread flags after completion. Only a new active report reopens tracking.
export function trackChild(ids: Set<string>, update: SubagentUpdate): void {
  switch (update.status) {
    case 'completed':
    case 'failed':
    case 'interrupted':
      ids.delete(update.id)
      break
    case 'running':
    case 'starting':
    case 'unknown':
      ids.add(update.id)
      break
  }
}
