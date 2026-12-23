import { randomUuid } from '@harbor/contracts'
import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { claimOverlayFrameForNavigation } from '../../design-system/index.js'
import type { OpenSessionOutcome, PageSelection } from '../../plugin-api/index.js'
import type { PagePlugin } from './PluginPage.js'

interface Frame {
  page: PagePlugin
  key: string
  view: string
  selection: PageSelection
  depth: number
}

// Only opaque, tab-local handles enter the URL. Retire them with the authenticated
// connection or plugin instance, including handles still in browser forward history.
export function usePageHistory(connection: string, active: PagePlugin | null) {
  const frames = useRef(new Map<string, Frame>())
  const [current, select] = useState<Frame>()
  const currentRef = useRef<Frame | undefined>(current)
  const activeRef = useRef(active)
  const connectionRef = useRef(connection)
  activeRef.current = active
  connectionRef.current = connection

  const activeFrame = (candidate: Frame | undefined) =>
    candidate?.page === activeRef.current && candidate.key === connectionRef.current ? candidate : undefined

  const frame = activeFrame(current)
  currentRef.current = current

  const setFrame = useCallback((next: Frame | undefined) => {
    currentRef.current = next
    select(next)
  }, [])

  useLayoutEffect(() => {
    frames.current.clear()
    setFrame(undefined)
  }, [connection, setFrame])

  const retireMissing = useCallback((pages: readonly PagePlugin[]) => {
    for (const [id, item] of frames.current) {
      if (!pages.includes(item.page)) frames.current.delete(id)
    }
    if (currentRef.current && !pages.includes(currentRef.current.page)) setFrame(undefined)
  }, [setFrame])

  const restore = useCallback(
    (page: PagePlugin, view: string | undefined, openSession: (id: string) => OpenSessionOutcome) => {
      const item = view && frames.current.get(view)
      if (!item || item.page !== page || item.key !== connectionRef.current) return setFrame(undefined)
      const { sessionId } = item.selection
      if (sessionId && openSession(sessionId).status !== 'opened') {
        setFrame({ ...item, selection: { ...item.selection, sessionId: undefined } })
      } else {
        setFrame(item)
      }
    },
    [setFrame]
  )

  const open = useCallback(
    (
      selection: PageSelection,
      openSession: (id: string) => OpenSessionOutcome,
      replace = false
    ): OpenSessionOutcome => {
      const currentActive = activeRef.current
      const currentConnection = connectionRef.current
      if (!currentActive || !currentConnection) {
        return { status: 'unavailable', reason: 'host_not_ready' }
      }
      const liveFrame = activeFrame(currentRef.current)
      const previous = liveFrame?.selection
      if (
        previous &&
        previous.id === selection.id &&
        previous.host === selection.host &&
        previous.sessionId === selection.sessionId
      ) {
        return { status: 'opened' }
      }
      if (selection.sessionId) {
        const outcome = openSession(selection.sessionId)
        if (outcome.status !== 'opened') return outcome
      }
      const view = randomUuid()
      const depth = replace ? (liveFrame?.depth ?? 0) : (liveFrame?.depth ?? 0) + 1
      const next = { page: currentActive, key: currentConnection, view, selection, depth }
      frames.current.set(view, next)
      setFrame(next)
      return { status: 'opened' }
    },
    [setFrame]
  )

  const back = useCallback((steps = 1) => {
    const liveFrame = activeFrame(currentRef.current)
    if (!liveFrame) return
    const overlay = claimOverlayFrameForNavigation()
    window.history.go(-Math.min(steps, liveFrame.depth) - Number(overlay))
  }, [])

  const reset = useCallback(() => setFrame(undefined), [setFrame])

  return { frame, retireMissing, restore, open, back, reset }
}
