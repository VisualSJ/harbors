import type { AgentStatus, SessionRecord } from '@harbor/contracts'

const botStatusPriority: Record<AgentStatus, number> = {
  waiting_approval: 6,
  waiting_input: 5,
  running: 4,
  error: 3,
  idle: 2,
  dormant: 1,
  exited: 0
}

export function botConversationStatus(
  chats: readonly Pick<SessionRecord, 'status' | 'execution' | 'management' | 'pendingApprovalCount' | 'interaction'>[]
): AgentStatus {
  let highest: AgentStatus | undefined
  for (const chat of chats) {
    if (chat.management === 'archived') continue
    if ((chat.pendingApprovalCount ?? 0) > 0) return 'waiting_approval'
    const status = chat.interaction && !chat.execution?.pendingApprovalCount ? 'waiting_input' : chat.execution?.status ?? chat.status
    if (!highest || botStatusPriority[status] > botStatusPriority[highest]) {
      highest = status
    }
  }
  return highest ?? 'idle'
}
