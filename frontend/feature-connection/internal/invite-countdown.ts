import { useCallback, useEffect, useRef, useState } from 'react'

export const INVITE_REFRESH_THRESHOLD_MS = 15_000

export function formatInviteCountdown(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1000))
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  return `${mins}:${String(secs).padStart(2, '0')}`
}

export function useInviteCountdown(
  url: string | undefined,
  expiresAtMs?: number,
  serverTimeMs?: number
): {
  readonly remainingMs?: number
  readonly expired: boolean
  readonly expiringSoon: boolean
} {
  const [deadlineMs, setDeadlineMs] = useState<number | undefined>(() =>
    url && expiresAtMs !== undefined
      ? Date.now() + Math.max(0, expiresAtMs - (serverTimeMs ?? Date.now()))
      : undefined
  )
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    const current = Date.now()
    setNowMs(current)
    if (!url || expiresAtMs === undefined) {
      setDeadlineMs(undefined)
      return
    }
    const remaining = Math.max(0, expiresAtMs - (serverTimeMs ?? current))
    setDeadlineMs(current + remaining)
  }, [url, expiresAtMs, serverTimeMs])

  useEffect(() => {
    if (deadlineMs === undefined) return
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [deadlineMs])

  if (deadlineMs === undefined) {
    return { remainingMs: undefined, expired: false, expiringSoon: false }
  }
  const remainingMs = Math.max(0, deadlineMs - nowMs)
  return {
    remainingMs,
    expired: remainingMs <= 0,
    expiringSoon: remainingMs > 0 && remainingMs <= INVITE_REFRESH_THRESHOLD_MS
  }
}

export type RefreshCopyState = 'idle' | 'working' | 'copied' | 'failed'

export function useRefreshAndCopy(onRefresh?: () => Promise<string | undefined>): {
  readonly state: RefreshCopyState
  readonly refreshAndCopy: () => Promise<void>
} {
  const [state, setState] = useState<RefreshCopyState>('idle')
  const timerRef = useRef<number | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    }
  }, [])

  const refreshAndCopy = useCallback(async () => {
    if (!onRefresh || state === 'working') return
    setState('working')
    try {
      const nextUrl = await onRefresh()
      if (!nextUrl) {
        if (mountedRef.current) setState('failed')
        return
      }
      await navigator.clipboard.writeText(nextUrl)
      if (mountedRef.current) setState('copied')
    } catch {
      if (mountedRef.current) setState('failed')
    } finally {
      if (mountedRef.current) {
        if (timerRef.current !== null) window.clearTimeout(timerRef.current)
        timerRef.current = window.setTimeout(() => {
          if (mountedRef.current) setState('idle')
        }, 1800)
      }
    }
  }, [onRefresh, state])

  return { state, refreshAndCopy }
}
