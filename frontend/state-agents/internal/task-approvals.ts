import { RPC_METHOD, resourceHost, type TaskApproval, type TaskApprovalChanges } from '@harbor/contracts'
import { useEffect, useRef, useState } from 'react'
import { foreground, onWake, sharedProtocolClient as client } from '../../protocol-client/index.js'

type Decision = 'allow' | 'deny'
type Feed = {
  sessionId: string
  rows: TaskApproval[]
  busy?: string
  lastDecision?: string
  error?: string
  ready: boolean
}

// Only the original session can display a request. The server owns eligibility,
// the atomic claim and the task mutation; the UI never issues task.change.
export function useTaskApprovals(sessionId: string, active: boolean) {
  const [feed, setFeed] = useState<Feed>()
  const decideRef = useRef<(row: TaskApproval, decision: Decision, changes?: TaskApprovalChanges) => void>(undefined)
  const seqRef = useRef(0)
  const mountedRef = useRef(false)
  const targetRef = useRef(sessionId)
  targetRef.current = active ? sessionId : ''

  useEffect(() => {
    setFeed(undefined)
    if (!active || (sessionId.startsWith('@') && !resourceHost(sessionId))) return
    mountedRef.current = true
    const host = resourceHost(sessionId)
    const method = RPC_METHOD.TASK_APPROVAL
    let timer: number | undefined
    let rows: TaskApproval[] = []
    let ready = false
    let disabled = false
    let writing = false
    let lastDecision: string | undefined
    let lastError: { id: string; message: string } | undefined
    let connection = client.getConnectionSnapshot()
    const current = (seq: number) => mountedRef.current && targetRef.current === sessionId &&
      seq === seqRef.current && connection === client.getConnectionSnapshot()
    const online = () => foreground() && connection.state === 'connected' && current(seqRef.current)
    function schedule() {
      window.clearTimeout(timer)
      timer = window.setTimeout(load, rows.some(row => row.status === 'pending') ? 5000 : 15000)
    }
    function load() {
      if (disabled || writing || !online()) return
      window.clearTimeout(timer)
      const seq = ++seqRef.current
      void client.callHost<TaskApproval[]>(host, method, { action: 'list', sessionId }).then(result => {
        if (!current(seq)) return
        if (!result.ok || !Array.isArray(result.value)) {
          ready = false
          if (!result.ok && (['NOT_FOUND', 'UNSUPPORTED', 'UNAUTHORIZED', 'INVALID_ARGUMENT'].includes(result.error.code) ||
              /unknown rpc|unsupported method|task management is disabled|tasks unavailable/i.test(result.error.message))) {
            disabled = true
            rows = []
            setFeed(undefined)
            return
          }
          setFeed({ sessionId, rows, ready, lastDecision, error: result.ok ? 'INVALID_RESPONSE' : result.error.message })
        } else {
          rows = result.value.filter(row => row.sessionId === sessionId)
          ready = true
          if (!rows.some(row => row.requestId === lastError?.id && row.status === 'pending')) lastError = undefined
          setFeed({ sessionId, rows, ready, lastDecision, error: lastError?.message })
        }
        schedule()
      })
    }

    decideRef.current = (row, decision, changes) => {
      if (!online() || !ready || writing || !rows.includes(row) ||
          row.status !== 'pending' || row.expiresAt <= Date.now()) return
      writing = true
      lastError = undefined
      window.clearTimeout(timer)
      const seq = ++seqRef.current
      const requestId = row.requestId
      setFeed({ sessionId, rows, ready, lastDecision, busy: requestId })
      const params = {
        action: 'decide', requestId, decision,
        ...(decision === 'allow' && changes && Object.keys(changes).length ? { changes } : {})
      }
      void client.callHost<TaskApproval>(host, method, params).then(result => {
        if (!current(seq)) return
        writing = false
        if (result.ok && result.value.sessionId === sessionId && result.value.requestId === requestId &&
            result.value.status !== 'pending') {
          rows = rows.map(item => item === row ? result.value : item)
          lastDecision = requestId
          setFeed({ sessionId, rows, ready, lastDecision })
          schedule()
          return
        }
        // Lost replies and concurrent decisions only trigger a read, never a retry.
        ready = false
        lastError = { id: requestId, message: result.ok ? 'INVALID_RESPONSE' : result.error.message }
        setFeed({ sessionId, rows, ready, lastDecision, error: lastError.message })
        load()
      })
    }
    const unsubscribe = client.onConnectionState(snapshot => {
      connection = snapshot
      seqRef.current++
      window.clearTimeout(timer)
      ready = writing = disabled = false
      lastError = undefined
      rows = []
      lastDecision = undefined
      setFeed(undefined)
      load()
    })
    const stopWake = onWake(load)
    return () => {
      mountedRef.current = false
      seqRef.current++
      decideRef.current = undefined
      unsubscribe()
      stopWake()
      window.clearTimeout(timer)
    }
  }, [sessionId, active])

  return {
    feed: active && feed?.sessionId === sessionId ? feed : undefined,
    decide: (row: TaskApproval, decision: Decision, changes?: TaskApprovalChanges) => decideRef.current?.(row, decision, changes)
  }
}
