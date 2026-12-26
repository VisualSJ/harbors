import { useEffect, useLayoutEffect, useRef, useState } from 'react'

export function useShellLayout() {
  const [focusMode, setFocusMode] = useState(false)
  const [overlaySessions, setOverlay] = useState(() => window.innerWidth <= 960)
  const [drawerOpen, setSessionsOpen] = useState(false)
  const sessionsOpen = !overlaySessions || drawerOpen
  useEffect(() => {
    const media = window.matchMedia('(max-width: 960px)')
    function resize() {
      setFocusMode(false)
      setOverlay(media.matches)
      setSessionsOpen(false)
    }
    media.addEventListener('change', resize)
    return () => media.removeEventListener('change', resize)
  }, [])
  function showSessions(open = true) {
    setFocusMode(false)
    if (overlaySessions) setSessionsOpen(open)
  }
  return { focusMode, toggleFocus: () => setFocusMode(value => !value), sessionsOpen, overlaySessions, setSessionsOpen, showSessions,
    toggleSessions: () => showSessions(!sessionsOpen) }
}

// Browsing a different tree never changes the route or the focused document.
export function useExplorerState(connection: string, page: string | undefined, scope: string | undefined) {
  const [browse, setBrowse] = useState<string>()
  const [manual, setManual] = useState<ReadonlySet<string>>(new Set())
  const scroll = useRef(new Map<string, number>())
  useLayoutEffect(() => {
    scroll.current.clear()
    setManual(new Set())
  }, [connection])
  const [reveal, setReveal] = useState(0)
  const align = () => {
    setReveal(value => value + 1)
    setBrowse(undefined)
  }
  useLayoutEffect(align, [connection, scope, page])
  function expand(key: string, open: boolean) {
    setManual(old => {
      const next = new Set(old)
      if (open) next.add(key)
      else next.delete(key)
      return next
    })
  }
  return { align, reveal, browse, setBrowse, expand, scroll: scroll.current,
    isExpanded: (key: string) => manual.has(key) }
}
