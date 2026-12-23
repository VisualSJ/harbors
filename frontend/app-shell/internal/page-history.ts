import { randomUuid } from '@harbor/contracts'
import { useLayoutEffect, useRef, useState } from 'react'
import { claimOverlayFrameForNavigation } from '../../design-system/index.js'
import type { PageSelection } from '../../plugin-api/index.js'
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
  const frame = current?.page === active && current.key === connection ? current : undefined

  useLayoutEffect(() => {
    frames.current.clear()
    select(undefined)
  }, [connection])

  function retireMissing(pages: readonly PagePlugin[]) {
    for (const [id, item] of frames.current) {
      if (!pages.includes(item.page)) frames.current.delete(id)
    }
    if (current && !pages.includes(current.page)) select(undefined)
  }

  function restore(page: PagePlugin, view: string | undefined, openSession: (id: string) => boolean) {
    const item = view && frames.current.get(view)
    if (!item || item.page !== page || item.key !== connection) return select(undefined)
    const { sessionId } = item.selection
    if (sessionId && !openSession(sessionId)) {
      select({ ...item, selection: { ...item.selection, sessionId: undefined } })
    } else select(item)
  }

  function open(selection: PageSelection, openSession: (id: string) => boolean, replace = false) {
    if (!active || !connection) return false
    const previous = frame?.selection
    if (previous && previous.id === selection.id && previous.host === selection.host &&
        previous.sessionId === selection.sessionId) return true
    if (selection.sessionId && !openSession(selection.sessionId)) return false
    const view = randomUuid()
    const depth = replace ? (frame?.depth ?? 0) : (frame?.depth ?? 0) + 1
    const next = { page: active, key: connection, view, selection, depth }
    frames.current.set(view, next)
    select(next)
    return true
  }

  function back(steps = 1) {
    if (!frame) return
    const overlay = claimOverlayFrameForNavigation()
    window.history.go(-Math.min(steps, frame.depth) - Number(overlay))
  }

  return { frame, retireMissing, restore, open, back, reset: () => select(undefined) }
}
