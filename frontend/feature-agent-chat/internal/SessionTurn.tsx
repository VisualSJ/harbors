import { memo, useMemo, useSyncExternalStore } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { shallow } from 'zustand/vanilla/shallow'
import {
  useAgentsStore,
  type AgentsState,
  type AgentApprovalModel,
  type AgentTurnModel
} from '../../state-agents/index.js'
import { TurnView, type TurnViewProps } from './TurnView.js'

// The composer reads prompt history and completed replies. While the tail is
// running, only SessionTurn needs its changing message text.
function sameStructure(a: AgentTurnModel, b: AgentTurnModel) {
  const { messages: _am, messageSegments: _as, ...left } = a
  const { messages: _bm, messageSegments: _bs, ...right } = b
  return shallow(left, right)
}

export function useChatSession(id: string | null) {
  const select = useMemo(() => {
    let approvals: readonly AgentApprovalModel[] = []
    let turns: readonly AgentTurnModel[] = []
    return (state: AgentsState) => {
      const session = id ? state.bySession[id] : undefined
      if (!session) return undefined
      const { lastSeq: _seq, turns: next, ...metadata } = session
      const tail = next.at(-1)
      if (next !== turns && (
        next.length !== turns.length || tail?.status !== 'running' ||
        !sameStructure(turns.at(-1)!, tail) ||
        next.some((turn, i) => i < next.length - 1 && turns[i] !== turn)
      )) turns = next
      if (!shallow(approvals, session.approvals)) approvals = session.approvals
      return { ...metadata, approvals, turns }
    }
  }, [id])
  return useAgentsStore(useShallow(select))
}

export function useChatHistory(id: string | null) {
  return useAgentsStore(useShallow(s => id ? s.historyBySession[id] : undefined))
}

// Coalesce only rendering. The authoritative store and all actions still see
// every delta synchronously. Completed turns have no live subscriptions.
export const SessionTurn = memo(function SessionTurn(props: TurnViewProps) {
  const { sessionId, turn } = props
  const source = useMemo(() => {
    function read() {
      if (!sessionId || turn.status !== 'running') return turn
      const latest = useAgentsStore.getState().bySession[sessionId]?.turns.at(-1)
      return latest?.turnId === turn.turnId ? latest : turn
    }
    function subscribe(notify: () => void) {
      if (!sessionId || turn.status !== 'running') return () => {}
      let current = read()
      let frame: number | undefined
      const unsubscribe = useAgentsStore.subscribe(() => {
        const next = read()
        if (next === current) return
        current = next
        if (frame === undefined) frame = requestAnimationFrame(() => {
          frame = undefined
          notify()
        })
      })
      return () => {
        unsubscribe()
        if (frame !== undefined) cancelAnimationFrame(frame)
      }
    }
    return { read, subscribe }
  }, [sessionId, turn])
  const current = useSyncExternalStore(source.subscribe, source.read, source.read)
  return <TurnView {...props} turn={current} />
})
