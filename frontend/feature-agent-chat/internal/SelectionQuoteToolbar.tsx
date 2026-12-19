import { useCallback, useEffect, useState, type RefObject } from 'react'
import { QuoteIcon, SideChatIcon, useT } from '../../design-system/index.js'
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

  const dismiss = useCallback(() => {
    setSelectionDraft(null)
  }, [])

  const readSelection = useCallback(() => {
    if (!enabled) {
      setSelectionDraft(null)
      return
    }
    const next = extractSelectionQuote(containerRef.current, window.getSelection(), isSideChat)
    setSelectionDraft(next)
  }, [containerRef, enabled, isSideChat])

  useEffect(() => {
    if (!enabled) {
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

    const handleMouseUp = (event: MouseEvent) => {
      const container = containerRef.current
      if (!container) return
      const target = event.target as Node | null
      if (target && !container.contains(target)) {
        clearPending()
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

    const handleKeyUp = () => {
      scheduleRead(0)
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        clearPending()
        setSelectionDraft(null)
      }
    }

    const handleSelectionChange = () => {
      const sel = window.getSelection()
      if (!sel || sel.isCollapsed || !sel.toString().trim()) {
        clearPending()
        setSelectionDraft(null)
      }
    }

    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as Element | null
      if (target?.closest('.hb-chat__selection-bar')) return
      clearPending()
      setSelectionDraft(null)
    }

    const container = containerRef.current
    const handleScroll = () => {
      clearPending()
      setSelectionDraft(null)
    }

    document.addEventListener('mouseup', handleMouseUp)
    document.addEventListener('mousedown', handleMouseDown)
    document.addEventListener('keyup', handleKeyUp)
    document.addEventListener('keydown', handleKeyDown)
    document.addEventListener('selectionchange', handleSelectionChange)
    container?.addEventListener('scroll', handleScroll, { passive: true })

    return () => {
      clearPending()
      document.removeEventListener('mouseup', handleMouseUp)
      document.removeEventListener('mousedown', handleMouseDown)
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

  const clearBrowserSelection = () => {
    try {
      window.getSelection()?.removeAllRanges()
    } catch {
      // Ignore selection API errors in headless/stub environments
    }
    dismiss()
  }

  return (
    <div
      className="hb-chat__selection-bar"
      role="toolbar"
      aria-label={t('chat.quote')}
      style={{ top: `${top}px`, left: `${clampedLeft}px` }}
    >
      <button
        type="button"
        className="hb-chat__selection-btn"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          onQuote(selectionDraft)
          clearBrowserSelection()
        }}
      >
        <QuoteIcon size={13} aria-hidden />
        <span>{t('chat.quote')}</span>
      </button>

      {isSideChat && onQuoteToMain ? (
        <button
          type="button"
          className="hb-chat__selection-btn"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            onQuoteToMain(selectionDraft)
            clearBrowserSelection()
          }}
        >
          <QuoteIcon size={13} aria-hidden />
          <span>{t('chat.quoteToMain')}</span>
        </button>
      ) : null}

      {!isSideChat && onAskInSide ? (
        <button
          type="button"
          className="hb-chat__selection-btn"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            onAskInSide(selectionDraft)
            clearBrowserSelection()
          }}
        >
          <SideChatIcon size={13} aria-hidden />
          <span>{t('chat.askInSide')}</span>
        </button>
      ) : null}
    </div>
  )
}
