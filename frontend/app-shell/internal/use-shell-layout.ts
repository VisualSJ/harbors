import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useOverlayHistory } from '../../design-system/index.js'

const preference = 'harbor.sidebar.sessions'

export function useShellLayout() {
  const [overlaySessions, setOverlay] = useState(() => window.innerWidth <= 960)
  const [sessionsOpen, setSessionsOpen] = useState(() =>
    window.innerWidth > 960 && localStorage.getItem(preference) !== 'closed')
  useEffect(() => {
    const media = window.matchMedia('(max-width: 960px)')
    function resize() {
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
    if (!overlaySessions) localStorage.setItem(preference, open ? 'open' : 'closed')
    setSessionsOpen(open)
  }
  return { sessionsOpen, overlaySessions, setSessionsOpen, showSessions,
    toggleSessions: () => showSessions(!sessionsOpen) }
}

// Browsing a different tree never changes the route or the focused document.
export function useExplorerState(connection: string, page: string | undefined, scope: string | undefined) {
  const [browse, setBrowse] = useState<string>()
  const [expanded, setExpanded] = useState<ReadonlyMap<string, boolean>>(new Map())
  const scroll = useRef(new Map<string, number>())
  useLayoutEffect(() => {
    scroll.current.clear()
    setExpanded(new Map())
  }, [connection])
  useLayoutEffect(() => {
    setBrowse(undefined)
    if (scope && !page) setExpanded(old => new Map(old).set(scope, true))
  }, [connection, scope, page])
  function expand(key: string, open: boolean) {
    setExpanded(old => new Map(old).set(key, open))
  }
  return { browse, setBrowse, expand, scroll: scroll.current,
    isExpanded: (key: string) => expanded.get(key) ?? (key === scope) }
}
