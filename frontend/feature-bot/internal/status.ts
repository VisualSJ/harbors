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
  chats: readonly Pick<SessionRecord, 'status' | 'management' | 'pendingApprovalCount'>[]
): AgentStatus {
  let highest: AgentStatus | undefined
  for (const chat of chats) {
    if (chat.management === 'archived') continue
    if ((chat.pendingApprovalCount ?? 0) > 0) return 'waiting_approval'
    if (!highest || botStatusPriority[chat.status] > botStatusPriority[highest]) {
      highest = chat.status
    }
  }
  return highest ?? 'idle'
}
