import { useCallback, useEffect, useRef, useState } from 'react'

const AUTO_SCROLL_THRESHOLD_PX = 48

export function useChatScroll(
  visible: boolean,
  lastSeq: number | undefined,
  optimisticSignal?: string | number
) {
  const [showJumpButton, setShowJumpButton] = useState(false)
  const feedRef = useRef<HTMLDivElement | null>(null)
  const isPinnedRef = useRef(true)

  // A hidden tab must not read zero geometry or overwrite its scroll position.
  useEffect(() => {
    const el = feedRef.current
    if (!visible || !el || !isPinnedRef.current) return
    el.scrollTop = el.scrollHeight
  }, [visible, lastSeq, optimisticSignal])

  const handleFeedScroll = useCallback(() => {
    const el = feedRef.current
    if (!visible || !el || el.clientHeight === 0) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    const nearBottom = distanceFromBottom < AUTO_SCROLL_THRESHOLD_PX
    isPinnedRef.current = nearBottom
    setShowJumpButton(!nearBottom)
  }, [visible])

  const handleJumpToLatest = useCallback(() => {
    const el = feedRef.current
    if (!el) return
    isPinnedRef.current = true
    setShowJumpButton(false)
    el.scrollTo({ top: el.scrollHeight, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' })
  }, [])

  const pinToBottom = useCallback(() => {
    isPinnedRef.current = true
    setShowJumpButton(false)
    const el = feedRef.current
    if (visible && el) {
      el.scrollTop = el.scrollHeight
    }
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        const nextEl = feedRef.current
        if (visible && nextEl && isPinnedRef.current) {
          nextEl.scrollTop = nextEl.scrollHeight
        }
      })
    }
  }, [visible])

  const unpin = useCallback(() => {
    isPinnedRef.current = false
    setShowJumpButton(true)
  }, [])

  return {
    feedRef,
    showJumpButton,
    handleFeedScroll,
    handleJumpToLatest,
    pinToBottom,
    unpin
  }
}
