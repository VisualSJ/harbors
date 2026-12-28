import type { HubInviteResult, HubManageParams, HubStatus } from '@harbor/contracts'
import { useCallback, useEffect, useRef, useState } from 'react'
import { connectionService } from './rpc.js'

export interface HubStatusController {
  readonly status?: HubStatus
  readonly activeInvite?: HubInviteResult
  readonly error: string
  readonly busy: boolean
  runManage(params: HubManageParams): Promise<boolean>
  refreshInvite(hubId: string): Promise<string | undefined>
  clearActiveInvite(): void
}

export function useHubStatusController(enabled: boolean, host = ''): HubStatusController {
  const [status, setStatus] = useState<HubStatus>()
  const [statusHost, setStatusHost] = useState(host)
  const [activeInvite, setActiveInvite] = useState<HubInviteResult>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const mountedRef = useRef(true)
  const hostRef = useRef(host)
  hostRef.current = host
  const revision = useRef(0)
  const pending = useRef<{ refresh: boolean } | undefined>(undefined)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const syncActiveInviteWithStatus = useCallback((next: HubStatus) => {
    setActiveInvite((prev) => {
      if (!prev || next.accessEnabled?.device === false) return undefined
      if (prev.hubId === 'lan') {
        if (!next.allowLan || (next.lanInterfaces && !next.lanInviteExpiresAtMs)) return undefined
        const expiry = next.lanInviteExpiresAtMs
        return next.lanInviteUrl || (expiry !== undefined && expiry !== prev.expiresAtMs)
          ? undefined
          : prev
      }
      if (prev.hubId === 'official') {
        if (!next.allowOfficial || !next.officialOnline) return undefined
        const expiry = next.officialInviteExpiresAtMs
        return next.officialInviteUrl || (expiry !== undefined && expiry !== prev.expiresAtMs)
          ? undefined
          : prev
      }
      const upstream = next.upstreams.find((u) => u.hubId === prev.hubId)
      if (!upstream || !upstream.enabled || !upstream.online) return undefined
      return prev
    })
  }, [])

  const refresh = useCallback(async () => {
    if (!enabled) return
    const targetHost = host
    const ver = ++revision.current
    const res = await connectionService.hubStatus(targetHost)
    if (!mountedRef.current || ver !== revision.current || hostRef.current !== targetHost) return
    if (res.ok) {
      setStatusHost(targetHost)
      setStatus(res.value)
      syncActiveInviteWithStatus(res.value)
      setError('')
    } else {
      // A path change may have triggered this read. Keep the form, not a stale route.
      setStatus(prev => prev?.connectionPath ? { ...prev, connectionPath: undefined } : prev)
      setError(res.error.message)
    }
  }, [enabled, host, syncActiveInviteWithStatus])

  useEffect(() => {
    setActiveInvite(undefined)
    setError('')
  }, [host])

  useEffect(() => {
    if (!enabled) {
      setStatus(undefined)
      setActiveInvite(undefined)
      setError('')
      return
    }
    setBusy(false)
    const unsubscribe = connectionService.onHubChanged(() => {
      // hub.changed can precede the manage response, which alone contains the pairing URL.
      if (pending.current) pending.current.refresh = true
      else void refresh()
    }, host)
    void refresh()
    return () => {
      revision.current++
      pending.current = undefined
      unsubscribe()
    }
  }, [enabled, host, refresh])

  const manage = useCallback(
    async (params: HubManageParams) => {
      const targetHost = host
      const ver = ++revision.current
      const request = { refresh: false }
      pending.current = request
      setBusy(true)
      setError('')
      try {
        const res = await connectionService.hubManage(params, targetHost)
        if (!mountedRef.current || ver !== revision.current || hostRef.current !== targetHost) return
        if (!res.ok) {
          setError(res.error.message)
          return
        }
        setStatusHost(targetHost)
        setStatus(res.value)
        if (params.action === 'setInviteHost' && params.kind === 'device') {
          setActiveInvite(prev => prev?.hubId === 'lan' ? undefined : prev)
        } else if (res.value.invite) setActiveInvite(res.value.invite)
        else syncActiveInviteWithStatus(res.value)
        return res.value
      } finally {
        if (pending.current === request) {
          pending.current = undefined
          if (mountedRef.current) setBusy(false)
          if (request.refresh && mountedRef.current && hostRef.current === targetHost) {
            void refresh()
          }
        }
      }
    },
    [host, refresh, syncActiveInviteWithStatus]
  )

  const runManage = useCallback(
    async (params: HubManageParams) => {
      const regenerate = params.action === 'setInviteHost' && params.kind === 'device' &&
        activeInvite?.hubId === 'lan'
      const result = await manage(params)
      if (result && regenerate && result.allowLan && result.accessEnabled?.device) {
        // Only an explicit createInvite response may carry a pairing secret.
        await manage({ action: 'createInvite', hubId: 'lan', kind: 'device' })
      }
      return Boolean(result)
    },
    [manage, activeInvite?.hubId]
  )

  const refreshInvite = useCallback(
    async (hubId: string) =>
      (await manage({ action: 'createInvite', hubId, kind: 'device' }))?.invite?.url,
    [manage]
  )

  return {
    status: statusHost === host ? status : undefined,
    activeInvite: statusHost === host ? activeInvite : undefined,
    error,
    busy,
    runManage,
    refreshInvite,
    clearActiveInvite: () => setActiveInvite(undefined)
  }
}
