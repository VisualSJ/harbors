import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useOverlayHistory } from '../../design-system/index.js'

const preference = 'harbor.sidebar.sessions'

export function useShellLayout() {
  const [focusMode, setFocusMode] = useState(false)
  const [overlaySessions, setOverlay] = useState(() => window.innerWidth <= 960)
  const [sessionsOpen, setSessionsOpen] = useState(() =>
    window.innerWidth > 960 && localStorage.getItem(preference) !== 'closed')
  useEffect(() => {
    const media = window.matchMedia('(max-width: 960px)')
    function resize() {
      setFocusMode(false)
      setOverlay(media.matches)
      setSessionsOpen(!media.matches && localStorage.getItem(preference) !== 'closed')
    }
    media.addEventListener('change', resize)
    return () => media.removeEventListener('change', resize)
  }, [])
  useOverlayHistory(overlaySessions && sessionsOpen, () => {
    setSessionsOpen(false)
    return true
  })
  function showSessions(open = true) {
    setFocusMode(false)
    if (!overlaySessions) localStorage.setItem(preference, open ? 'open' : 'closed')
    setSessionsOpen(open)
  }
  return { focusMode, toggleFocus: () => setFocusMode(value => !value), sessionsOpen, overlaySessions, setSessionsOpen, showSessions,
    toggleSessions: () => showSessions(!sessionsOpen) }
}

// Browsing a different tree never changes the route or the focused document.
export function useExplorerState(connection: string, page: string | undefined, scope: string | undefined) {
  const [browse, setBrowse] = useState<string>()
  const [manual, setManual] = useState<ReadonlySet<string>>(new Set())
  const [collapsed, setCollapsed] = useState<string>()
  const scroll = useRef(new Map<string, number>())
  useLayoutEffect(() => {
    scroll.current.clear()
    setManual(new Set())
  }, [connection])
  const [reveal, setReveal] = useState(0)
  const align = () => {
    setReveal(value => value + 1)
    setBrowse(undefined)
    setCollapsed(undefined)
  }
  useLayoutEffect(align, [connection, scope, page])
  function expand(key: string, open: boolean, active: boolean) {
    setManual(old => {
      const next = new Set(old)
      if (open) next.add(key)
      else next.delete(key)
      return next
    })
    if (active) setCollapsed(open ? undefined : key)
  }
  return { align, reveal, browse, setBrowse, expand, scroll: scroll.current,
    isExpanded: (key: string, active: boolean) => manual.has(key) || (active && key !== collapsed) }
}
