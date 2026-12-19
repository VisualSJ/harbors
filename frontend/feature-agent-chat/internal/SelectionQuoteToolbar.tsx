import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { QuoteIcon, useT } from '../../design-system/index.js'
import { extractSelectionQuote, type SelectionQuoteDraft } from './quote-helpers.js'

export interface SelectionQuoteToolbarProps {
  readonly containerRef: RefObject<HTMLElement | null>
  readonly enabled?: boolean
  readonly isSideChat?: boolean
  readonly onQuote: (draft: SelectionQuoteDraft) => void
  readonly onAskInSide?: (draft: SelectionQuoteDraft) => void
  readonly onQuoteToMain?: (draft: SelectionQuoteDraft) => void
}

const DOUBLE_CLICK_DELAY_MS = 350

export function SelectionQuoteToolbar({
  containerRef,
  enabled = true,
  isSideChat = false,
  onQuote,
  onAskInSide,
  onQuoteToMain
}: SelectionQuoteToolbarProps) {
  const t = useT()
  const [selectionDraft, setSelectionDraft] = useState<SelectionQuoteDraft | null>(null)
  const toolbarRef = useRef<HTMLDivElement | null>(null)
  const pointerInteractingRef = useRef(false)

  const dismiss = useCallback(() => {
    pointerInteractingRef.current = false
    setSelectionDraft(null)
  }, [])

  const readSelection = useCallback(() => {
    if (!enabled) {
      setSelectionDraft(null)
      return
    }
    const next = extractSelectionQuote(containerRef.current, window.getSelection(), isSideChat)
    if (next) {
      setSelectionDraft(next)
    } else if (!pointerInteractingRef.current) {
      setSelectionDraft(null)
    }
  }, [containerRef, enabled, isSideChat])

  useEffect(() => {
    if (!enabled) {
      pointerInteractingRef.current = false
      setSelectionDraft(null)
      return
    }
    let timer: ReturnType<typeof setTimeout> | null = null
    const clearPending = () => {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
    }
    const scheduleRead = (delayMs: number) => {
      clearPending()
      if (delayMs <= 0) {
        readSelection()
        return
      }
      timer = setTimeout(() => {
        timer = null
        readSelection()
      }, delayMs)
    }

    const isInsideToolbar = (target: EventTarget | null) =>
      target instanceof Element && Boolean(target.closest('.hb-chat__selection-bar'))

    const handleMouseUp = (event: MouseEvent) => {
      if (isInsideToolbar(event.target)) {
        pointerInteractingRef.current = false
        return
      }
      const container = containerRef.current
      if (!container) return
      const target = event.target as Node | null
      if (target && !container.contains(target)) {
        clearPending()
        pointerInteractingRef.current = false
        setSelectionDraft(null)
        return
      }
      // Double-click stabilization delay (~350ms) so triple-click line selection is never hijacked
      if (event.detail === 2) {
        scheduleRead(DOUBLE_CLICK_DELAY_MS)
      } else {
        scheduleRead(0)
      }
    }

    const handlePointerDown = (event: Event) => {
      if (isInsideToolbar(event.target)) {
        pointerInteractingRef.current = true
        return
      }
      clearPending()
      pointerInteractingRef.current = false
      setSelectionDraft(null)
    }

    const handleKeyUp = () => {
      scheduleRead(0)
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        clearPending()
        pointerInteractingRef.current = false
        setSelectionDraft(null)
      }
    }

    const handleSelectionChange = () => {
      if (pointerInteractingRef.current) return
      if (toolbarRef.current && toolbarRef.current.contains(document.activeElement)) return
      const sel = window.getSelection()
      if (!sel || sel.isCollapsed || !sel.toString().trim()) {
        clearPending()
        setSelectionDraft(null)
      }
    }

    const container = containerRef.current
    const handleScroll = () => {
      if (pointerInteractingRef.current) return
      clearPending()
      setSelectionDraft(null)
    }

    document.addEventListener('mouseup', handleMouseUp)
    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keyup', handleKeyUp)
    document.addEventListener('keydown', handleKeyDown)
    document.addEventListener('selectionchange', handleSelectionChange)
    container?.addEventListener('scroll', handleScroll, { passive: true })

    return () => {
      clearPending()
      document.removeEventListener('mouseup', handleMouseUp)
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keyup', handleKeyUp)
      document.removeEventListener('keydown', handleKeyDown)
      document.removeEventListener('selectionchange', handleSelectionChange)
      container?.removeEventListener('scroll', handleScroll)
    }
  }, [containerRef, enabled, readSelection])

  if (!selectionDraft || !enabled) return null

  const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1200
  const centerX = selectionDraft.rect.left + selectionDraft.rect.width / 2
  const clampedLeft = Math.max(108, Math.min(viewportWidth - 108, centerX || viewportWidth / 2))
  const preferBelow = selectionDraft.rect.top < 56
  const top = preferBelow
    ? Math.max(12, selectionDraft.rect.bottom + 8)
    : Math.max(12, selectionDraft.rect.top - 42)

  const lockPointer = (event: { preventDefault: () => void }) => {
    pointerInteractingRef.current = true
    event.preventDefault()
  }

  const consumeSnapshot = (action: (draft: SelectionQuoteDraft) => void) => {
    const snapshot = selectionDraft
    try {
      window.getSelection()?.removeAllRanges()
    } catch {
      // Ignore selection API errors in headless/stub environments
    }
    dismiss()
    action(snapshot)
  }

  return (
    <div
      ref={toolbarRef}
      className="hb-chat__selection-bar"
      role="toolbar"
      aria-label={t('chat.quote')}
      style={{ top: `${top}px`, left: `${clampedLeft}px` }}
      onPointerDown={lockPointer}
      onMouseDown={lockPointer}
    >
      <button
        type="button"
        className="hb-chat__selection-btn"
        onPointerDown={lockPointer}
        onMouseDown={lockPointer}
        onClick={() => consumeSnapshot(onQuote)}
      >
        <QuoteIcon size={13} aria-hidden />
        <span>{t('chat.quote')}</span>
      </button>

      {isSideChat && onQuoteToMain ? (
        <button
          type="button"
          className="hb-chat__selection-btn"
          onPointerDown={lockPointer}
          onMouseDown={lockPointer}
          onClick={() => consumeSnapshot(onQuoteToMain)}
        >
          <QuoteIcon size={13} aria-hidden />
          <span>{t('chat.quoteToMain')}</span>
        </button>
      ) : null}

      {!isSideChat && onAskInSide ? (
        <button
          type="button"
          className="hb-chat__selection-btn"
          onPointerDown={lockPointer}
          onMouseDown={lockPointer}
          onClick={() => consumeSnapshot(onAskInSide)}
        >
          <span>{t('chat.askInSide')}</span>
        </button>
      ) : null}
    </div>
  )
}
