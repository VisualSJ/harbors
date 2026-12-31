import { useCallback, useLayoutEffect, useRef, useState } from 'react'

// scrollTop may be fractional, while scrollHeight and clientHeight are integers.
const atEnd = (el: HTMLElement) => el.scrollHeight - el.clientHeight - el.scrollTop <= 1

export function useChatScroll(visible: boolean, sessionId: string | null, mode?: string) {
  const [showJumpButton, setShowJumpButton] = useState(false)
  const feedRef = useRef<HTMLDivElement | null>(null)
  const following = useRef(true)
  const followsTail = useCallback(() => following.current, [])
  const lastTop = useRef(0)

  const unpin = useCallback(() => {
    following.current = false
    setShowJumpButton(true)
  }, [])

  const follow = useCallback(() => {
    following.current = true
    setShowJumpButton(false)
  }, [])

  const handleFeedScroll = useCallback(() => {
    const el = feedRef.current
    if (!visible || !el?.clientHeight) return
    // A delayed scroll event from our own write can arrive after more text.
    // Only movement away from the end should cancel following.
    if (atEnd(el)) follow()
    else if (el.scrollTop < lastTop.current) unpin()
    lastTop.current = el.scrollTop
  }, [visible, follow, unpin])

  const pinToBottom = useCallback(() => {
    follow()
    const el = feedRef.current
    if (visible && el?.clientHeight) {
      el.scrollTop = el.scrollHeight
      lastTop.current = el.scrollTop
    }
  }, [visible, follow])

  useLayoutEffect(() => {
    lastTop.current = 0
    follow()
  }, [sessionId, follow])

  useLayoutEffect(() => {
    const el = feedRef.current
    if (!visible || !el) return
    function align() {
      if (!el?.clientHeight || !following.current) return
      // Native scrollbar movement can precede delivery of the scroll event.
      if (el.scrollTop < lastTop.current && !atEnd(el)) {
        unpin()
        lastTop.current = el.scrollTop
        return
      }
      if (!atEnd(el)) el.scrollTop = el.scrollHeight
      lastTop.current = el.scrollTop
    }
    if (following.current) pinToBottom()
    const observer = new ResizeObserver(align)
    observer.observe(el)
    if (el.firstElementChild) observer.observe(el.firstElementChild)
    return () => observer.disconnect()
  }, [visible, sessionId, mode, pinToBottom, unpin])

  return { followsTail, feedRef, showJumpButton, handleFeedScroll, handleJumpToLatest: pinToBottom, pinToBottom, unpin }
}
