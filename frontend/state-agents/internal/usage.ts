import type { RequestResults } from '@harbor/contracts'
import { useEffect, useRef, useState } from 'react'
import { foreground, onWake, sharedProtocolClient as client } from '../../protocol-client/index.js'

type Usage = RequestResults['agent.usage']
type Snapshot = { key: string; data?: Usage; error?: string }

export function useAgentUsage(host: string, startDay: number, days: number, dayStartsMs: number[] | undefined, agentKind?: string) {
  const key = JSON.stringify([host, startDay, days, dayStartsMs, agentKind])
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const seqRef = useRef(0)
  const mountedRef = useRef(false)
  const targetRef = useRef(key)
  targetRef.current = key
  useEffect(() => {
    mountedRef.current = true
    let timer: number | undefined
    let controller: AbortController | undefined
    let running = false
    function load() {
      if (running || !foreground() || client.getConnectionSnapshot().state !== 'connected') return
      running = true
      window.clearTimeout(timer)
      const seq = ++seqRef.current
      controller?.abort()
      controller = new AbortController()
      const valid = () => mountedRef.current && targetRef.current === key && seqRef.current === seq
      const params = { startDay, days, dayStartsMs, ...(agentKind ? { agentKind } : {}) }
      const options = { signal: controller.signal }
      const request = host
        ? client.callHost<Usage>(host, 'agent.usage', params, undefined, options)
        : client.request('agent.usage', params, options)
      void request.then(result => {
        if (!valid()) return
        if (!result.ok || !Array.isArray(result.value.rows) || !Number.isSafeInteger(result.value.sessions)) {
          setSnapshot({ key, error: result.ok ? 'INVALID_RESPONSE' : result.error.code })
          return
        }
        setSnapshot({ key, data: result.value })
        timer = window.setTimeout(load, result.value.backfilling ? 1500 : 60000)
      }).catch(() => { if (valid()) setSnapshot({ key, error: 'UNAVAILABLE' }) }).finally(() => {
        if (valid()) running = false
      })
    }
    const unsubscribe = client.onConnectionState(() => {
      seqRef.current++
      controller?.abort()
      window.clearTimeout(timer)
      running = false
      setSnapshot(undefined)
      load()
    })
    const stopWake = onWake(load, () => client.getConnectionSnapshot().state === 'connected')
    return () => {
      mountedRef.current = false
      seqRef.current++
      unsubscribe()
      stopWake()
      controller?.abort()
      window.clearTimeout(timer)
    }
  }, [key, host, startDay, days, dayStartsMs, agentKind])
  return snapshot?.key === key ? snapshot : undefined
}
