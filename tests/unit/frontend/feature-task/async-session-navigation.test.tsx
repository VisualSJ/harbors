// @vitest-environment happy-dom
import { act, Suspense, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarborError, err, ok, type Result, type SessionRecord } from '@harbor/contracts'
import { createTaskService } from '../../../../core/dist/index.js'
import { taskPlugin } from '../../../../frontend/feature-task/index.js'
import { PageShellSlotsContext, type PageShellSlots } from '../../../../frontend/plugin-api/index.js'
import { sharedProtocolClient as client } from '../../../../frontend/protocol-client/index.js'
import { usePageHistory } from '../../../../frontend/app-shell/internal/page-history.js'
import { useSessionNavigation } from '../../../../frontend/app-shell/internal/session-navigation.js'
import { useTerminalsStore } from '../../../../frontend/state-terminals/index.js'
import { WorkbenchHost, type PanelDefinition, type Resource, type WorkbenchPlugin } from '../../../../frontend/workbench/internal/host.js'

const chatPanel: PanelDefinition = {
  id: 'chat',
  kind: 'structured',
  commandId: 'chat.open',
  menu: { id: 'chat.menu', label: 'tools.sessions' },
  load: async () => () => null
}
const chatPlugin: WorkbenchPlugin = { id: 'chat-plugin', label: 'tools.sessions', panels: [chatPanel] }

const makeBotSession = (sessionId: string, title: string, overrides: Partial<SessionRecord> = {}): SessionRecord => ({
  sessionId,
  workspaceId: '__harbor_bots__',
  botId: 'bot_1',
  cwd: '/tmp/bot',
  title,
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

afterEach(() => {
  useTerminalsStore.getState().reset()
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('TaskCenter async session navigation & snapshot integrity', () => {
  it('links a new Bot session alongside an ended one without navigating or dispatching', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const dir = mkdtempSync(join(tmpdir(), 'task-async-nav-'))
    const db = createTaskService(join(dir, 'tasks.db'))
    const root = createRoot(document.body.appendChild(document.createElement('div')))
    const host = new WorkbenchHost()
    host.start(chatPlugin)
    host.sync('daemon-1', [])

    try {
      const connectedSnap = { state: 'connected' as const, wsUrl: '', error: null, serverInfo: null }
      vi.spyOn(client, 'getConnectionSnapshot').mockReturnValue(connectedSnap)
      vi.spyOn(client, 'onConnectionState').mockImplementation((cb) => {
        cb(connectedSnap)
        return () => {}
      })
      const linkCommands: Array<{ sessionId?: string; sessionSnapshot?: Record<string, unknown> }> = []
      vi.spyOn(client, 'callHost').mockImplementation(async (_host, method, p: any) => {
        if (method === 'task.list') return { ok: true, value: structuredClone(db.list()) }
        if (p.action === 'link') {
          linkCommands.push({ sessionId: p.sessionId, sessionSnapshot: p.sessionSnapshot })
        }
        return { ok: true, value: structuredClone(db.command(p)) }
      })

      const createdTask = db.command({
        action: 'create',
        fields: { title: 'Investigate warning banner', planned: new Date().toLocaleDateString('sv-SE') }
      })

      const ended = makeBotSession('sess_ended', 'Previous investigation', { status: 'exited' })
      db.command({ action: 'link', id: createdTask.id, version: createdTask.version, sessionId: ended.sessionId })

      let resolveCreate!: (res: Result<SessionRecord>) => void
      let latestPageSession: string | undefined

      const { View } = taskPlugin.page
      function ShellHarness() {
        const [resources, setResources] = useState<readonly Resource[]>([])
        const [sessionsById, setSessionsById] = useState<ReadonlyMap<string, SessionRecord>>(() => new Map([[ended.sessionId, ended]]))
        const pageHistory = usePageHistory('daemon-1', taskPlugin)
        const nav = useSessionNavigation({
          connectionKey: 'daemon-1',
          waiting: false,
          resources,
          sessionsById,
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
          onInspectSession: () => {}
        })
        latestPageSession = pageHistory.frame?.selection.sessionId

        const slots: PageShellSlots = {
          active: true,
          overlay: false,
          sidebarHeader: null,
          sidebarBody: null,
          topbarTitle: null,
          topbarActions: null,
          navigation: {
            selection: pageHistory.frame?.selection,
            depth: pageHistory.frame?.depth ?? 0,
            open: nav.openPageNavigation,
            clear: () => {
              nav.cancelPendingSession()
              pageHistory.reset()
            },
            back: (steps) => {
              nav.cancelPendingSession()
              pageHistory.back(steps)
            }
          }
        }

        const taskSessions = [...sessionsById.values()].map((s) => ({
          id: s.sessionId,
          host: '',
          title: s.title ?? s.sessionId,
          scopeName: 'Steward',
          kind: 'bot' as const,
          updatedAtMs: s.updatedAtMs,
          mirror: { state: s.status === 'exited' ? 'exited' as const : 'idle' as const }
        }))

        return (
          <PageShellSlotsContext.Provider value={slots}>
            <Suspense>
              <View
                active
                assignees={[{ id: 'bot_1', name: 'Steward', host: '' }]}
                sessions={taskSessions}
                onCreateSession={() =>
                  new Promise<Result<SessionRecord>>((resolve) => {
                    resolveCreate = (res) => {
                      if (res.ok) {
                        const s = res.value
                        useTerminalsStore.getState().applySessionEvent({ type: 'session.created', session: s })
                        const nextResources: Resource[] = [
                          ...resources,
                          { kind: 'structured', workspaceId: s.workspaceId, sessionId: s.sessionId, title: s.title ?? '' }
                        ]
                        host.sync('daemon-1', nextResources)
                        setResources(nextResources)
                        setSessionsById((prev) => new Map(prev).set(s.sessionId, s))
                      }
                      resolve(res)
                    }
                  })
                }
              />
            </Suspense>
          </PageShellSlotsContext.Provider>
        )
      }

      await act(async () => {
        await import('../../../../frontend/feature-task/internal/TaskCenter.js')
        root.render(<ShellHarness />)
      })

      expect(document.querySelector('.task-session-item')?.textContent).toMatch(/已结束|Ended/)
      expect(document.querySelector('.task-session-item__send')).toBeNull()
      // Click "+ 新建会话" and pick Bot "Steward"
      const newSessionBtn = document.querySelector<HTMLButtonElement>(
        ':is(button, v-button)[aria-label="新建会话"], :is(button, v-button)[aria-label="New session"]'
      )!
      await act(async () => newSessionBtn.click())
      const botOption = [...document.querySelectorAll<HTMLButtonElement>('.task-new-session__item')].find((b) =>
        b.textContent?.includes('Steward')
      )!
      await act(async () => botOption.click())

      expect(document.querySelector('.task-page[data-plugin-busy]')).not.toBeNull()

      // Resolve create asynchronously AFTER a re-render boundary
      const newSess = makeBotSession('sess_bot_new_1', 'Investigate warning banner')
      await act(async () => {
        resolveCreate(ok(newSess))
        await Promise.resolve()
        await Promise.resolve()
      })

      // Must NOT show warning banner and must stay on task detail without auto-jumping into session or implicit start
      expect(document.body.textContent).not.toMatch(/会话不可用|Session unavailable/)
      expect(latestPageSession).toBeUndefined()

      // Must persist sessionSnapshot on link command and NEVER fire an implicit start command
      expect(linkCommands).toHaveLength(1)
      expect(linkCommands[0]).toMatchObject({
        sessionId: 'sess_bot_new_1',
        sessionSnapshot: expect.objectContaining({
          kind: 'bot',
          scopeName: 'Steward',
          title: 'Investigate warning banner',
          lastState: 'idle'
        })
      })
      expect(db.list()[0]?.id).toBe(createdTask.id)
      expect(db.list()[0]?.sessionIds).toEqual([ended.sessionId, newSess.sessionId])
      expect(db.list()[0]?.history.map((h) => h.action)).toEqual(['create', 'link', 'link'])
    } finally {
      act(() => root.unmount())
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('surfaces real error message when onCreateSession fails and does not warn when opening archived session (inspected)', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const dir = mkdtempSync(join(tmpdir(), 'task-async-err-'))
    const db = createTaskService(join(dir, 'tasks.db'))
    const root = createRoot(document.body.appendChild(document.createElement('div')))
    const host = new WorkbenchHost()
    host.start(chatPlugin)
    host.sync('daemon-1', [])
    const inspected = vi.fn()

    try {
      const connectedSnap = { state: 'connected' as const, wsUrl: '', error: null, serverInfo: null }
      vi.spyOn(client, 'getConnectionSnapshot').mockReturnValue(connectedSnap)
      vi.spyOn(client, 'onConnectionState').mockImplementation((cb) => {
        cb(connectedSnap)
        return () => {}
      })
      vi.spyOn(client, 'callHost').mockImplementation(async (_host, method, p: any) => {
        if (method === 'task.list') return { ok: true, value: structuredClone(db.list()) }
        return { ok: true, value: structuredClone(db.command(p)) }
      })

      const archivedSess = makeBotSession('sess_arch_1', 'Archived Chat', { management: 'archived' })
      useTerminalsStore.getState().applySessionEvent({ type: 'session.created', session: archivedSess })

      db.command({
        action: 'create',
        fields: {
          title: 'Task with archived link',
          planned: new Date().toLocaleDateString('sv-SE'),
          sessionIds: ['sess_arch_1'],
          sessionRefs: {
            sess_arch_1: { kind: 'bot', scopeName: 'Steward', title: 'Archived Chat', lastState: 'idle' }
          }
        }
      })

      const { View } = taskPlugin.page
      function Harness() {
        const pageHistory = usePageHistory('daemon-1', taskPlugin)
        const nav = useSessionNavigation({
          connectionKey: 'daemon-1',
          waiting: false,
          resources: [],
          sessionsById: new Map([[archivedSess.sessionId, archivedSess]]),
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
        const slots: PageShellSlots = {
          active: true,
          overlay: false,
          sidebarHeader: null,
          sidebarBody: null,
          topbarTitle: null,
          topbarActions: null,
          navigation: {
            selection: pageHistory.frame?.selection,
            depth: pageHistory.frame?.depth ?? 0,
            open: nav.openPageNavigation,
            clear: () => pageHistory.reset(),
            back: (steps) => pageHistory.back(steps)
          }
        }
        return (
          <PageShellSlotsContext.Provider value={slots}>
            <Suspense>
              <View
                active
                assignees={[{ id: 'bot_1', name: 'Steward', host: '' }]}
                sessions={[
                  {
                    id: 'sess_arch_1',
                    host: '',
                    title: 'Archived Chat',
                    scopeName: 'Steward',
                    kind: 'bot',
                    updatedAtMs: 1_000,
                    mirror: { state: 'idle' }
                  }
                ]}
                onCreateSession={async () => err(createHarborError('UNAVAILABLE', '目标主机离线，无法新建会话'))}
              />
            </Suspense>
          </PageShellSlotsContext.Provider>
        )
      }

      await act(async () => {
        await import('../../../../frontend/feature-task/internal/TaskCenter.js')
        root.render(<Harness />)
      })

      // Clicking archived session opens details modal (inspected) without warning banner
      const sessionBtn = document.querySelector<HTMLButtonElement>('[data-task-target="session:sess_arch_1"]')!
      await act(async () => sessionBtn.click())
      expect(inspected).toHaveBeenCalledWith('sess_arch_1')
      expect(document.body.textContent).not.toMatch(/会话不可用|Session unavailable/)

      // Failing onCreateSession surfaces actual error message
      const newSessionBtn = document.querySelector<HTMLButtonElement>(
        ':is(button, v-button)[aria-label="新建会话"], :is(button, v-button)[aria-label="New session"]'
      )!
      await act(async () => newSessionBtn.click())
      const botOption = [...document.querySelectorAll<HTMLButtonElement>('.task-new-session__item')].find((b) =>
        b.textContent?.includes('Steward')
      )!
      await act(async () => botOption.click())
      expect(document.body.textContent).toContain('目标主机离线，无法新建会话')
    } finally {
      act(() => root.unmount())
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does not overwrite selection when user switches task while complete RPC is in flight', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const dir = mkdtempSync(join(tmpdir(), 'task-async-advance-'))
    const db = createTaskService(join(dir, 'tasks.db'))
    const root = createRoot(document.body.appendChild(document.createElement('div')))

    try {
      const connectedSnap = { state: 'connected' as const, wsUrl: '', error: null, serverInfo: null }
      vi.spyOn(client, 'getConnectionSnapshot').mockReturnValue(connectedSnap)
      vi.spyOn(client, 'onConnectionState').mockImplementation((cb) => {
        cb(connectedSnap)
        return () => {}
      })

      const t1 = db.command({ action: 'create', fields: { title: 'Task Alpha', planned: new Date().toLocaleDateString('sv-SE') } })
      const t2 = db.command({ action: 'create', fields: { title: 'Task Beta', planned: new Date().toLocaleDateString('sv-SE') } })
      const t3 = db.command({ action: 'create', fields: { title: 'Task Gamma', planned: new Date().toLocaleDateString('sv-SE') } })

      let resolveComplete!: () => void
      vi.spyOn(client, 'callHost').mockImplementation(async (_host, method, p: any) => {
        if (method === 'task.list') return { ok: true, value: structuredClone(db.list()) }
        if (p.action === 'complete') {
          await new Promise<void>((resolve) => {
            resolveComplete = resolve
          })
        }
        return { ok: true, value: structuredClone(db.command(p)) }
      })

      const { View } = taskPlugin.page
      await act(async () => {
        await import('../../../../frontend/feature-task/internal/TaskCenter.js')
        root.render(
          <Suspense>
            <View active />
          </Suspense>
        )
      })

      // Explicitly select t1
      await act(async () => {
        document.querySelector<HTMLButtonElement>(`[data-task-id=":${t1.id}"]`)!.click()
      })
      expect(document.querySelector(`[data-task-expanded=":${t1.id}"]`)).not.toBeNull()

      // Start completing t1 from the expanded card (stays in flight)
      const completeBtn = document.querySelector<HTMLButtonElement>(
        `[data-task-expanded=":${t1.id}"] .task-checkbox`
      )!
      await act(async () => {
        completeBtn.click()
      })

      // While complete is in flight, user switches to t3
      await act(async () => {
        document.querySelector<HTMLButtonElement>(`[data-task-id=":${t3.id}"]`)!.click()
      })
      expect(document.querySelector(`[data-task-expanded=":${t3.id}"]`)).not.toBeNull()

      // Now complete RPC resolves -> must keep t3 selected, NOT jump to t2!
      await act(async () => {
        resolveComplete()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(document.querySelector(`[data-task-expanded=":${t3.id}"]`)).not.toBeNull()
      expect(t2.id).toBeTruthy()
    } finally {
      act(() => root.unmount())
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('waits for out-of-order session.created after create-and-start before opening session without warning', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const dir = mkdtempSync(join(tmpdir(), 'task-async-start-'))
    const db = createTaskService(join(dir, 'tasks.db'))
    const root = createRoot(document.body.appendChild(document.createElement('div')))
    const host = new WorkbenchHost()
    host.start(chatPlugin)
    host.sync('daemon-1', [])

    try {
      const connectedSnap = { state: 'connected' as const, wsUrl: '', error: null, serverInfo: null }
      vi.spyOn(client, 'getConnectionSnapshot').mockReturnValue(connectedSnap)
      vi.spyOn(client, 'onConnectionState').mockImplementation((cb) => {
        cb(connectedSnap)
        return () => {}
      })
      vi.spyOn(client, 'callHost').mockImplementation(async (_host, method, p: any) => {
        if (method === 'task.list') return { ok: true, value: structuredClone(db.list()) }
        const result = structuredClone(db.command(p))
        if (p.action === 'start') {
          // Simulate server launching Bot session and returning sessionIds before WS session.created arrives
          result.sessionIds = ['sess_bot_started_1']
        }
        return { ok: true, value: result }
      })

      let deliverLateSession!: () => void
      let latestPageSession: string | undefined

      const { View } = taskPlugin.page
      const sidebarBodyEl = document.body.appendChild(document.createElement('div'))
      const topbarActionsEl = document.body.appendChild(document.createElement('div'))
      function StartHarness() {
        const [resources, setResources] = useState<readonly Resource[]>([])
        const [sessionsById, setSessionsById] = useState<ReadonlyMap<string, SessionRecord>>(() => new Map())
        const pageHistory = usePageHistory('daemon-1', taskPlugin)
        const nav = useSessionNavigation({
          connectionKey: 'daemon-1',
          waiting: false,
          resources,
          sessionsById,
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
          onInspectSession: () => {}
        })
        latestPageSession = pageHistory.frame?.selection.sessionId
        deliverLateSession = () => {
          const s = makeBotSession('sess_bot_started_1', 'Auto-started Bot task')
          useTerminalsStore.getState().applySessionEvent({ type: 'session.created', session: s })
          const nextResources: Resource[] = [
            { kind: 'structured', workspaceId: s.workspaceId, sessionId: s.sessionId, title: s.title ?? '' }
          ]
          host.sync('daemon-1', nextResources)
          setResources(nextResources)
          setSessionsById(new Map([[s.sessionId, s]]))
        }

        const slots: PageShellSlots = {
          active: true,
          overlay: false,
          sidebarHeader: null,
          sidebarBody: sidebarBodyEl,
          topbarTitle: null,
          topbarActions: topbarActionsEl,
          navigation: {
            selection: pageHistory.frame?.selection,
            depth: pageHistory.frame?.depth ?? 0,
            open: nav.openPageNavigation,
            clear: () => {
              nav.cancelPendingSession()
              pageHistory.reset()
            },
            back: (steps) => {
              nav.cancelPendingSession()
              pageHistory.back(steps)
            }
          }
        }

        return (
          <PageShellSlotsContext.Provider value={slots}>
            <Suspense>
              <View active assignees={[{ id: 'bot_1', name: 'Steward', host: '' }]} />
            </Suspense>
          </PageShellSlotsContext.Provider>
        )
      }

      const seedTask = db.command({
        action: 'create',
        fields: {
          title: 'Auto-started Bot task',
          assigneeBotId: 'bot_1',
          planned: new Date().toLocaleDateString('sv-SE')
        }
      })

      await act(async () => {
        await import('../../../../frontend/feature-task/internal/TaskCenter.js')
        root.render(<StartHarness />)
      })

      // Select seed Bot-assigned task and duplicate it so create card has assigneeBotId pre-filled
      await act(async () => {
        document.querySelector<HTMLButtonElement>(`[data-task-id=":${seedTask.id}"]`)!.click()
      })
      const menuTrigger = document.querySelector<HTMLButtonElement>(
        ':is(button, v-button)[aria-label="任务操作"], :is(button, v-button)[aria-label="Task actions"]'
      )!
      await act(async () => {
        menuTrigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
        menuTrigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      })
      const dupItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
        /复制当前任务|Duplicate task/.test(el.textContent ?? '')
      )!
      await act(async () => dupItem.click())

      const createAndStartBtn = [...document.querySelectorAll<HTMLButtonElement>('.task-inline-card--create :is(button, v-button)')].find((b) =>
        /创建并执行|Create & run/.test(b.textContent ?? b.getAttribute('aria-label') ?? '')
      )
      expect(createAndStartBtn).toBeTruthy()
      await act(async () => createAndStartBtn!.click())

      // Stays in TaskCenter without auto-jumping into firstSession even after WS session.created arrives
      expect(document.body.textContent).not.toMatch(/会话不可用|Session unavailable/)
      expect(latestPageSession).toBeUndefined()

      await act(async () => {
        deliverLateSession()
      })
      expect(latestPageSession).toBeUndefined()
      expect(document.body.textContent).not.toMatch(/会话不可用|Session unavailable/)
    } finally {
      act(() => root.unmount())
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
