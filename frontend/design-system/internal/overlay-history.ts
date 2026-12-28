import { useEffect, useRef } from 'react'

interface OverlayEntry {
  readonly id: string
  onBack: () => boolean
  closedByPopstate: boolean
  claimedByNavigation: boolean
}

let overlaySeq = 0
let suppressedPopCount = 0
const overlayStack: OverlayEntry[] = []

function currentUrl(): string {
  if (typeof window === 'undefined') return '/'
  return window.location.protocol === 'about:' ? window.location.href : window.location.pathname + window.location.search + window.location.hash
}

function topOverlayIdInHistory(): string | undefined {
  if (typeof window === 'undefined') return undefined
  const st = window.history.state as { hbOverlay?: unknown } | null
  return typeof st?.hbOverlay === 'string' ? st.hbOverlay : undefined
}

export function hasActiveOverlays(): boolean {
  return overlayStack.length > 0
}

/**
 * Called by route navigation when jumping directly to a new route while an overlay
 * (e.g. Settings link) is open. Claims the top overlay history frame
 * so the route can replaceState onto it atomically without leaving a ghost frame or
 * racing with history.back().
 */
export function claimOverlayFrameForNavigation(): boolean {
  if (typeof window === 'undefined' || overlayStack.length === 0) return false
  const topHistoryId = topOverlayIdInHistory()
  const matched = overlayStack.some((entry) => entry.id === topHistoryId)
  if (!matched) return false
  for (const entry of overlayStack) {
    entry.claimedByNavigation = true
  }
  return true
}

/**
 * Must be checked first on window `popstate`. Returns `true` when the popstate event
 * was consumed either by closing/guarding an active overlay or by unwinding a
 * programmatic `history.back()` after the user closed an overlay via button/Esc.
 */
export function consumeOverlayPopstate(): boolean {
  if (suppressedPopCount > 0) {
    suppressedPopCount--
    return true
  }
  if (overlayStack.length === 0) return false
  const top = overlayStack[overlayStack.length - 1]!
  const closed = top.onBack()
  if (closed) {
    top.closedByPopstate = true
    overlayStack.pop()
  } else if (typeof window !== 'undefined') {
    // Re-push the overlay guard frame (e.g. unsaved settings discard confirmation)
    // so the browser stays on the overlay while the user decides.
    const nextState =
      window.history.state && typeof window.history.state === 'object'
        ? { ...(window.history.state as Record<string, unknown>), hbOverlay: top.id }
        : { hbOverlay: top.id }
    window.history.pushState(nextState, '', currentUrl())
  }
  return true
}

export function resetOverlayHistoryForTest(): void {
  overlayStack.length = 0
  suppressedPopCount = 0
  overlaySeq = 0
}

/**
 * Registers a dismissible UI overlay (Settings Center, narrow subpage, Lightbox,
 * mobile drawer) on the browser history stack so Back / swipe-back
 * closes the top overlay first, and programmatic closes (`×` / `Esc`) unwind the
 * temporary history entry cleanly without leaving empty back frames.
 */
export function useOverlayHistory(open: boolean, onBack: () => boolean): void {
  const onBackRef = useRef(onBack)
  onBackRef.current = onBack

  useEffect(() => {
    if (!open || typeof window === 'undefined') return
    const id = `hb-ov-${++overlaySeq}`
    const entry: OverlayEntry = {
      id,
      onBack: () => onBackRef.current(),
      closedByPopstate: false,
      claimedByNavigation: false
    }
    overlayStack.push(entry)
    const baseState =
      window.history.state && typeof window.history.state === 'object'
        ? (window.history.state as Record<string, unknown>)
        : {}
    window.history.pushState({ ...baseState, hbOverlay: id }, '', currentUrl())

    return () => {
      const idx = overlayStack.indexOf(entry)
      if (idx !== -1) overlayStack.splice(idx, 1)
      if (!entry.closedByPopstate && !entry.claimedByNavigation && topOverlayIdInHistory() === id) {
        suppressedPopCount++
        window.history.back()
      }
    }
  }, [open])
}
