// @vitest-environment happy-dom
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BotRecord, SessionRecord } from '@harbor/contracts'
import type { OpenSessionOutcome, PageNavigationOpenOptions, PageSelection } from '../../../../frontend/plugin-api/index.js'
import { usePageHistory } from '../../../../frontend/app-shell/internal/page-history.js'
import { useSessionNavigation } from '../../../../frontend/app-shell/internal/session-navigation.js'
import type { PagePlugin } from '../../../../frontend/app-shell/internal/PluginPage.js'
import { useTerminalsStore } from '../../../../frontend/state-terminals/index.js'
import { WorkbenchHost, type PanelDefinition, type Resource, type WorkbenchPlugin } from '../../../../frontend/workbench/internal/host.js'

const makeSession = (overrides: Partial<SessionRecord> = {}): SessionRecord => ({
  sessionId: 'sess_1',
  workspaceId: 'ws_1',
  cwd: '/tmp/ws_1',
  title: 'Chat 1',
  agentKind: 'codex',
  agentMode: 'structured',
  runtimeKind: 'structured',
  sessionKind: 'agent',
  status: 'idle',
  cols: 80,
  rows: 24,
  createdAtMs: 1_000,
  updatedAtMs: 1_000,
  ...overrides
})

const fakePage: PagePlugin = {
  id: 'harbor.tasks',
  label: 'nav.tasks',
  panels: [],
  page: {
    Entry: () => null,
    View: () => null
  }
}

const chatPanel: PanelDefinition = {
  id: 'chat',
  kind: 'structured',
  commandId: 'chat.open',
  menu: { id: 'chat.menu', label: 'tools.sessions' },
  load: async () => () => null
}
const chatPlugin: WorkbenchPlugin = { id: 'chat-plugin', label: 'tools.sessions', panels: [chatPanel] }

afterEach(() => {
  useTerminalsStore.getState().reset()
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('WorkbenchHost.openSessionOutcome', () => {
  it('distinguishes host_not_ready, not_found, and opened outcomes', () => {
    const host = new WorkbenchHost()
    host.start(chatPlugin)
    // Before sync(), host is offline -> host_not_ready
    expect(host.openSessionOutcome('sess_1')).toEqual({
      status: 'unavailable',
      reason: 'host_not_ready'
    })
    const resource: Resource = {
      kind: 'structured',
      workspaceId: 'ws_1',
      sessionId: 'sess_1',
      title: 'Chat 1'
    }
    host.sync('daemon-1', [resource])
    expect(host.openSessionOutcome('sess_missing')).toEqual({
      status: 'unavailable',
      reason: 'not_found'
    })
    expect(host.openSessionOutcome('sess_1')).toEqual({ status: 'opened' })
    host.sync(null, [])
    expect(host.openSessionOutcome('sess_1')).toEqual({
      status: 'unavailable',
      reason: 'host_not_ready'
    })
  })
})

describe('useSessionNavigation & usePageHistory', () => {
  it('avoids T0 stale closure and fulfills pending page open when session arrives out of order', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = new WorkbenchHost()
    host.start(chatPlugin)
    host.sync('daemon-1', [])

    let capturedOpenNav!: (target: PageSelection, options?: PageNavigationOpenOptions) => OpenSessionOutcome
    let pushResource!: (session: SessionRecord) => void
    let setWaitingState!: (w: boolean) => void
    let latestSelection: PageSelection | undefined
    let latestPending: string | null = null

    function Harness() {
      const [resources, setResources] = useState<readonly Resource[]>([])
      const [sessionsById, setSessionsById] = useState<ReadonlyMap<string, SessionRecord>>(() => new Map())
      const [waiting, setWaiting] = useState(true)
      const pageHistory = usePageHistory('daemon-1', fakePage)
      const nav = useSessionNavigation({
        connectionKey: 'daemon-1',
        waiting,
        resources,
        sessionsById,
        botsBySession: new Map(),
        activeBotId: null,
        localNodeId: 'local',
        isHostOffline: () => false,
        sessionCatalogState: id => id === 'missing_remote' ? 'failed' : 'loading',
        openWorkbenchSession: host.openSessionOutcome,
        pageHistoryOpen: pageHistory.open,
        onMarkPushNavigation: () => {},
        onSetActivePageNull: () => {},
        onSetActiveBot: () => {},
        onSetActiveWorkspace: () => {},
        onInspectSession: () => {}
      })
      if (!capturedOpenNav) capturedOpenNav = nav.openPageNavigation
      pushResource = (session) => {
        useTerminalsStore.getState().applySessionEvent({ type: 'session.created', session })
        const nextResources: Resource[] = [
          ...resources,
          { kind: 'structured', workspaceId: session.workspaceId, sessionId: session.sessionId, title: session.title ?? '' }
        ]
        host.sync('daemon-1', nextResources)
        setResources(nextResources)
        setSessionsById((prev) => new Map(prev).set(session.sessionId, session))
      }
      setWaitingState = setWaiting
      latestSelection = pageHistory.frame?.selection
      latestPending = nav.pendingSessionId
      return null
    }

    const root = createRoot(document.body.appendChild(document.createElement('div')))
    try {
      await act(async () => root.render(<Harness />))
      const settled = vi.fn()

      for (const [sessionId, reason] of [['missing_remote', 'catalog_failed'], ['loading_remote', 'host_not_ready']] as const) {
        await act(async () => {
          expect(capturedOpenNav({ id: 'task_1', host: '', sessionId })).toEqual({ status: 'unavailable', reason })
        })
      }
      // Call the T0-captured navigation.open BEFORE sess_late exists and while waiting === true
      let initialOutcome!: OpenSessionOutcome
      await act(async () => {
        initialOutcome = capturedOpenNav(
          { id: 'task_1', host: '', sessionId: 'sess_late' },
          { waitIfPending: true, onSettled: settled }
        )
      })
      expect(initialOutcome).toEqual({ status: 'pending' })
      expect(latestPending).toBe('sess_late')
      expect(settled).not.toHaveBeenCalled()

      // Session arrives while still waiting -> stays pending
      await act(async () => {
        pushResource(makeSession({ sessionId: 'sess_late', title: 'Late session' }))
      })
      expect(latestPending).toBe('sess_late')
      expect(settled).not.toHaveBeenCalled()

      // Waiting clears -> opens automatically and settles with opened
      await act(async () => {
        setWaitingState(false)
      })
      expect(latestPending).toBeNull()
      expect(settled).toHaveBeenCalledWith({ status: 'opened' })
      expect(latestSelection).toEqual({ id: 'task_1', host: '', sessionId: 'sess_late' })
    } finally {
      act(() => root.unmount())
    }
  })

  it('returns inspected for archived or uncertain sessions without marking unavailable', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = new WorkbenchHost()
    host.start(chatPlugin)
    host.sync('daemon-1', [])
    const inspected = vi.fn()
    const archived = makeSession({ sessionId: 'sess_arch', management: 'archived' })
    const uncertain = makeSession({ sessionId: 'sess_unc', dispatchStatus: 'uncertain' })
    useTerminalsStore.getState().applySessionEvent({ type: 'session.created', session: archived })
    useTerminalsStore.getState().applySessionEvent({ type: 'session.created', session: uncertain })

    let openNav!: (target: PageSelection, options?: PageNavigationOpenOptions) => OpenSessionOutcome
    let openWs!: (id: string) => OpenSessionOutcome

    function Harness() {
      const pageHistory = usePageHistory('daemon-1', fakePage)
      const nav = useSessionNavigation({
        connectionKey: 'daemon-1',
        waiting: false,
        resources: [],
        sessionsById: new Map([
          [archived.sessionId, archived],
          [uncertain.sessionId, uncertain]
        ]),
        botsBySession: new Map(),
        activeBotId: null,
        localNodeId: 'local',
        isHostOffline: () => false,
        openWorkbenchSession: host.openSessionOutcome,
        pageHistoryOpen: pageHistory.open,
        onMarkPushNavigation: () => {},
        onSetActivePageNull: () => {},
        onSetActiveBot: () => {},
        onSetActiveWorkspace: () => {},
        onInspectSession: inspected
      })
      openNav = nav.openPageNavigation
      openWs = (id) => nav.requestOpenSession(id, { mode: 'workspace', waitIfPending: false })
      return null
    }

    const root = createRoot(document.body.appendChild(document.createElement('div')))
    try {
      await act(async () => root.render(<Harness />))
      expect(openNav({ id: 't1', host: '', sessionId: 'sess_arch' })).toEqual({ status: 'inspected' })
      expect(openWs('sess_unc')).toEqual({ status: 'inspected' })
      expect(inspected).toHaveBeenNthCalledWith(1, 'sess_arch')
      expect(inspected).toHaveBeenNthCalledWith(2, 'sess_unc')
    } finally {
      act(() => root.unmount())
    }
  })

  it('expires pending open on timeout so focusedScope is never deadlocked', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.useFakeTimers()
    const host = new WorkbenchHost()
    host.start(chatPlugin)
    host.sync('daemon-1', [])
    const settled = vi.fn()
    let openNav!: (target: PageSelection, options?: PageNavigationOpenOptions) => OpenSessionOutcome
    let latestPending: string | null = null

    function Harness() {
      const pageHistory = usePageHistory('daemon-1', fakePage)
      const nav = useSessionNavigation({
        connectionKey: 'daemon-1',
        waiting: false,
        resources: [],
        sessionsById: new Map(),
        botsBySession: new Map(),
        activeBotId: null,
        localNodeId: 'local',
        isHostOffline: () => false,
        openWorkbenchSession: host.openSessionOutcome,
        pageHistoryOpen: pageHistory.open,
        onMarkPushNavigation: () => {},
        onSetActivePageNull: () => {},
        onSetActiveBot: () => {},
        onSetActiveWorkspace: () => {},
        onInspectSession: () => {},
        timeoutMs: 50
      })
      openNav = nav.openPageNavigation
      latestPending = nav.pendingSessionId
      return null
    }

    const root = createRoot(document.body.appendChild(document.createElement('div')))
    try {
      await act(async () => root.render(<Harness />))
      await act(async () => {
        const res = openNav(
          { id: 't1', host: '', sessionId: 'sess_never' },
          { waitIfPending: true, onSettled: settled }
        )
        expect(res).toEqual({ status: 'pending' })
      })
      expect(latestPending).toBe('sess_never')

      await act(async () => {
        vi.advanceTimersByTime(60)
      })
      expect(latestPending).toBeNull()
      expect(settled).toHaveBeenCalledWith({ status: 'unavailable', reason: 'host_not_ready' })
    } finally {
      act(() => root.unmount())
    }
  })

  it('switches workspace cleanly when promoting a side chat via stale T0 requestOpenSession callback', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = new WorkbenchHost()
    host.start(chatPlugin)
    const sideSession = makeSession({
      sessionId: 'sess_side_1',
      workspaceId: 'ws_proj_9',
      sideOfSessionId: 'sess_parent_1'
    })
    useTerminalsStore.getState().applySessionEvent({ type: 'session.created', session: sideSession })
    const resource: Resource = {
      kind: 'structured',
      workspaceId: 'ws_proj_9',
      sessionId: 'sess_side_1',
      title: 'Side chat'
    }
    host.sync('daemon-1', [resource])

    const setActiveBot = vi.fn()
    const setActiveWorkspace = vi.fn()
    const setActivePageNull = vi.fn()
    let capturedRequestOpen!: (id: string) => OpenSessionOutcome

    function Harness() {
      const pageHistory = usePageHistory('daemon-1', null)
      const nav = useSessionNavigation({
        connectionKey: 'daemon-1',
        waiting: false,
        resources: [resource],
        sessionsById: new Map([[sideSession.sessionId, sideSession]]),
        botsBySession: new Map<string, BotRecord>(),
        activeBotId: null,
        localNodeId: 'local',
        isHostOffline: () => false,
        openWorkbenchSession: host.openSessionOutcome,
        pageHistoryOpen: pageHistory.open,
        onMarkPushNavigation: () => {},
        onSetActivePageNull: setActivePageNull,
        onSetActiveBot: setActiveBot,
        onSetActiveWorkspace: setActiveWorkspace,
        onInspectSession: () => {}
      })
      if (!capturedRequestOpen) {
        capturedRequestOpen = (id) => nav.requestOpenSession(id, { mode: 'workspace', waitIfPending: true })
      }
      return null
    }

    const root = createRoot(document.body.appendChild(document.createElement('div')))
    try {
      await act(async () => root.render(<Harness />))
      const promoted: SessionRecord = { ...sideSession, sideOfSessionId: undefined }
      useTerminalsStore.getState().applySessionEvent({ type: 'session.updated', session: promoted })

      let outcome!: OpenSessionOutcome
      await act(async () => {
        outcome = capturedRequestOpen(promoted.sessionId)
      })
      expect(outcome).toEqual({ status: 'opened' })
      expect(setActivePageNull).toHaveBeenCalledTimes(1)
      expect(setActiveBot).toHaveBeenCalledWith(null)
      expect(setActiveWorkspace).toHaveBeenCalledWith('ws_proj_9')
    } finally {
      act(() => root.unmount())
    }
  })

  it('uses latest frame depth and selection inside usePageHistory even when called from a stale reference', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    let capturedOpen!: (
      selection: PageSelection,
      openSession: (id: string) => OpenSessionOutcome,
      replace?: boolean
    ) => OpenSessionOutcome
    let latestDepth = 0
    let latestSelection: PageSelection | undefined

    function Harness() {
      const history = usePageHistory('daemon-1', fakePage)
      if (!capturedOpen) capturedOpen = history.open
      latestDepth = history.frame?.depth ?? 0
      latestSelection = history.frame?.selection
      return null
    }

    const root = createRoot(document.body.appendChild(document.createElement('div')))
    try {
      await act(async () => root.render(<Harness />))
      await act(async () => {
        capturedOpen({ id: 't1', host: '' }, () => ({ status: 'opened' }))
      })
      expect(latestDepth).toBe(1)
      await act(async () => {
        capturedOpen({ id: 't2', host: '' }, () => ({ status: 'opened' }))
      })
      expect(latestDepth).toBe(2)
      expect(latestSelection).toEqual({ id: 't2', host: '' })
      await act(async () => {
        capturedOpen({ id: 't3', host: '' }, () => ({ status: 'opened' }), true)
      })
      expect(latestDepth).toBe(2)
      expect(latestSelection).toEqual({ id: 't3', host: '' })
    } finally {
      act(() => root.unmount())
    }
  })
})
