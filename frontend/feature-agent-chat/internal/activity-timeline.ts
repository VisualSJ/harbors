import type { AgentMessageModel, AgentToolCallModel, AgentTurnModel } from '../../state-agents/index.js'

type Activity =
  | { kind: 'tools'; tools: AgentToolCallModel[]; start: number; key: string }
  | { kind: 'message'; message: AgentMessageModel; start: number; key: string }

export function activityTimeline(turn: AgentTurnModel): Activity[] {
  const items = [...(turn.messageSegments ?? turn.messages), ...turn.tools.filter(tool => tool.toolKind !== 'subagent_activity')]
  const start = (item: typeof items[number]) =>
    item.startedAtMs ?? ('updatedAtMs' in item ? item.updatedAtMs : turn.startedAtMs)
  // Older snapshots have timestamps only. Never mix the two units in a sort.
  const sequenced = items.every(item => item.startSeq !== undefined)
  items.sort((a, b) => sequenced ? a.startSeq! - b.startSeq! : start(a) - start(b))
  const result: Activity[] = []
  for (const item of items) {
    const prev = result.at(-1)
    if ('toolCallId' in item) {
      if (prev?.kind === 'tools') prev.tools.push(item)
      else result.push({ kind: 'tools', tools: [item], start: start(item), key: 'tool:' + item.toolCallId })
    } else if (item.role === 'thinking' && prev?.kind === 'message' && prev.message.role === 'thinking') {
      prev.message = {
        ...prev.message,
        text: prev.message.text + item.text,
        updatedAtMs: item.updatedAtMs
      }
    } else {
      result.push({
        kind: 'message', message: item, start: start(item),
        key: `${item.role}:${item.messageId}:${item.startSeq ?? start(item)}`
      })
    }
  }
  return result
}
