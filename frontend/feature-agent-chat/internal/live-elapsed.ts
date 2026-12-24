import { useEffect, useRef, useState } from 'react'

export function formatLiveWholeSeconds(elapsedMs: number): string {
  const totalSecs = Math.max(0, Math.floor(elapsedMs / 1000))
  if (totalSecs < 60) return `${totalSecs}s`
  const mins = Math.floor(totalSecs / 60)
  const rem = totalSecs % 60
  return `${mins}m ${rem}s`
}

function resolveClampedAnchor(startedAtMs: number | undefined, nowMs: number): number {
  if (startedAtMs !== undefined && Number.isFinite(startedAtMs)) {
    return Math.min(startedAtMs, nowMs)
  }
  return nowMs
}

/**
 * Live 1-second elapsed timer that mounts an interval ONLY while `active` is true.
 * - Clamps clock skew so negative elapsed values never occur even if remote host clock is ahead.
 * - Cleans up `setInterval` immediately when `active` becomes false or component unmounts.
 * - Preserves the final live elapsed reading when transitioning `true -> false` as a fallback
 *   when settled event end timestamps are absent, while keeping historical inactive mounts at `0`
 *   with zero timer overhead.
 */
export function useLiveElapsedMs(active: boolean, startedAtMs: number | undefined): number {
  const validStart =
    startedAtMs !== undefined && Number.isFinite(startedAtMs) ? startedAtMs : undefined
  const anchorRef = useRef<number | undefined>(
    active ? resolveClampedAnchor(validStart, Date.now()) : undefined
  )
  const wasActiveRef = useRef(active)
  const [elapsedMs, setElapsedMs] = useState<number>(() =>
    anchorRef.current !== undefined ? Math.max(0, Date.now() - anchorRef.current) : 0
  )

  useEffect(() => {
    if (!active) {
      if (wasActiveRef.current && anchorRef.current !== undefined) {
        wasActiveRef.current = false
        const finalElapsed = Math.max(0, Date.now() - anchorRef.current)
        setElapsedMs((prev) => Math.max(prev, finalElapsed))
      }
      return
    }

    const now = Date.now()
    if (!wasActiveRef.current || anchorRef.current === undefined) {
      anchorRef.current = resolveClampedAnchor(validStart, now)
      wasActiveRef.current = true
    } else if (validStart !== undefined && validStart < anchorRef.current) {
      anchorRef.current = validStart
    }

    setElapsedMs(Math.max(0, now - anchorRef.current))

    const timerId = globalThis.setInterval(() => {
      const anchor = anchorRef.current
      if (anchor === undefined) return
      setElapsedMs(Math.max(0, Date.now() - anchor))
    }, 1000)

    return () => {
      globalThis.clearInterval(timerId)
    }
  }, [active, validStart])

  return elapsedMs
}

function computeRemainingWholeSeconds(targetAtMs: number | undefined, nowMs: number): number {
  if (targetAtMs === undefined || !Number.isFinite(targetAtMs)) return 0
  return Math.max(0, Math.ceil((targetAtMs - nowMs) / 1000))
}

/**
 * Live 1-second countdown hook that mounts a timer ONLY while `active` is true and `targetAtMs` is finite.
 */
export function useLiveCountdownSeconds(active: boolean, targetAtMs: number | undefined): number {
  const [seconds, setSeconds] = useState<number>(() =>
    active ? computeRemainingWholeSeconds(targetAtMs, Date.now()) : 0
  )

  useEffect(() => {
    if (!active || targetAtMs === undefined || !Number.isFinite(targetAtMs)) {
      setSeconds(0)
      return
    }

    const update = () => {
      setSeconds(computeRemainingWholeSeconds(targetAtMs, Date.now()))
    }
    update()

    const timerId = globalThis.setInterval(update, 500)
    return () => {
      globalThis.clearInterval(timerId)
    }
  }, [active, targetAtMs])

  return seconds
}
