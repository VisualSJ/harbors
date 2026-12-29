import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useAgentsStore, type AgentsState, type AgentSessionModel } from '../../state-agents/index.js'

function previewOf(session: AgentSessionModel) {
  for (let i = session.turns.length - 1; i >= 0; i--) {
    let preview = ''
    for (const message of session.turns[i]!.messages) {
      if (message.role !== 'assistant') continue
      // Stop at the visible prefix even for very long streaming replies.
      for (const word of message.text.matchAll(/\S+/g)) {
        if (preview) preview += ' '
        preview += word[0].slice(0, 141 - preview.length)
        if (preview.length > 140) return preview.slice(0, 139) + '…'
      }
    }
    if (preview) return preview
  }
  return undefined
}

interface LiveMirror {
  status: AgentSessionModel['status']
  pending: number
  preview?: string
}

// Preserve each entry while the visible task mirror is unchanged. Keep the
// cache local to the shell so closed sessions are released with the next map.
export function createMirrorSelector() {
  let previous: AgentsState['bySession'] | undefined
  let entries = new Map<string, LiveMirror>()
  return ({ bySession }: AgentsState) => {
    if (previous === bySession) return entries
    const next = new Map<string, LiveMirror>()
    for (const [id, session] of Object.entries(bySession)) {
      const prior = entries.get(id)
      if (prior && previous?.[id] === session) {
        next.set(id, prior)
        continue
      }
      const status = session.status
      const pending = session.approvals.filter(a => a.status === 'pending').length
      const preview = previewOf(session)
      next.set(id, prior && prior.status === status && prior.pending === pending && prior.preview === preview
        ? prior : { status, pending, preview })
    }
    previous = bySession
    entries = next
    return entries
  }
}

export function useSessionMirrors() {
  return useAgentsStore(useShallow(useMemo(createMirrorSelector, [])))
}
