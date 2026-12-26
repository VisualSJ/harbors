// @vitest-environment happy-dom
import { act, Suspense, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { it, expect, vi, onTestFinished } from 'vitest'
import { ok, type SessionRecord } from '@harbor/contracts'
import { taskPlugin } from '../../../../frontend/feature-task/index.js'
import { sharedProtocolClient as client } from '../../../../frontend/protocol-client/index.js'
import { createTaskService } from '../../../../core/dist/index.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

it('runs right-pane quick create, detail checklist, inline subtask & comment, and undo-complete workflow', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'manual-ui-'))
  const db = createTaskService(join(dir, 'tasks.db'))
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  onTestFinished(() => {
    act(() => root.unmount())
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const actions: string[] = []
  const connectedSnap = { state: 'connected' as const, wsUrl: '', error: null, serverInfo: null }
  vi.spyOn(client, 'getConnectionSnapshot').mockReturnValue(connectedSnap)
  vi.spyOn(client, 'onConnectionState').mockImplementation((cb) => {
    cb(connectedSnap)
    return () => {}
  })
  vi.spyOn(client, 'callHost').mockImplementation(async (host, method, p: any) => {
    expect(host).toBe('')
    if (method === 'task.list') return { ok: true, value: structuredClone(db.list()) }
    expect(method).toBe('task.change')
    actions.push(p.action)
    return { ok: true, value: structuredClone(db.command(p)) }
  })
  const { Entry, View } = taskPlugin.page
  function App() {
    const [active, open] = useState(false)
    const [count, setCount] = useState<number>()
    return (
      <>
        <Entry attentionCount={count} active={active} onSelect={() => open(true)} />
        {active && (
          <Suspense>
            <View active onAttentionChange={setCount} />
          </Suspense>
        )}
      </>
    )
  }
  await act(async () => root.render(<App />))
  const click = async (label: RegExp) => {
    const buttons = [...document.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')]
    const btn = buttons
      .filter((b) => label.test(b.getAttribute('aria-label') || b.textContent?.trim() || ''))
      .at(-1)
    if (!btn || btn.disabled) throw Error(String(label) + ' ' + document.body.textContent?.slice(-550))
    await act(async () => btn.click())
  }
  async function type(selector: string, text: string) {
    const el = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)
    if (!el) throw Error(selector + ' ' + document.body.textContent?.slice(-400))
    await act(async () => {
      const control = el.shadowRoot?.querySelector('input') ?? el
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(control), 'value')!.set!.call(control, text)
      control.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

  await act(async () => document.querySelector<HTMLButtonElement>('.task-entry')!.click())
  await act(async () => {
    await import('../../../../frontend/feature-task/internal/TaskCenter.js')
  })

  // Zero category dropdown switcher or top subfilter bar
  expect(document.querySelector('.task-list-switcher')).toBeNull()
  expect(document.querySelector('.task-subfilters')).toBeNull()

  // 1-second create card defaults to Today planned date and selects newly created task on Enter
  await click(/新建任务|New task/)
  const titleInput = document.querySelector<HTMLInputElement>('.task-inline-card--create .task-inline-card__title')!
  await type('.task-inline-card--create .task-inline-card__title', 'Synthetic')
  expect(document.querySelector('.task-tree__draft-title')?.textContent).toBe('Synthetic')
  await act(async () => {
    titleInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  expect(db.list()[0]).toMatchObject({
    title: 'Synthetic',
    planned: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    status: 'todo',
    due: null
  })
  expect(document.querySelector('[data-group="todo"] .task-tree__group-title small')?.textContent).toBe('1')

  const createdUid = db.list()[0]!.id
  const taskAttr = `:${createdUid}`
  expect(document.querySelector(`[data-task-expanded="${taskAttr}"]`)).not.toBeNull()

  // Verify instant design-system Tooltip renders on attribute bar icon focus and auto-hides when Popover opens
  const deadlineBtn = document.querySelector<HTMLButtonElement>(
    `[data-task-expanded="${taskAttr}"] v-button[aria-label="截止日期"], [data-task-expanded="${taskAttr}"] v-button[aria-label="Deadline"]`
  )!
  expect(deadlineBtn.getAttribute('title')).toBeNull()
  await act(async () => {
    deadlineBtn.focus()
    deadlineBtn.dispatchEvent(new FocusEvent('focus', { bubbles: true }))
  })
  expect(document.querySelector('v-popup[open] > .hb-tooltip__content')?.textContent).toMatch(/截止日期|Deadline/)

  await act(async () => {
    deadlineBtn.click()
  })
  expect(document.querySelector('.hb-popover__content.task-date-popover')).not.toBeNull()
  expect(document.querySelector('v-popup[open] > .hb-tooltip__content')).toBeNull()
  await act(async () => {
    document
      .querySelector('.hb-popover__content.task-date-popover')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })

  await click(/检查清单|Checklist/)
  await type('.task-checklist__input', 'Verify tokens')
  await act(async () => {
    document.querySelector<HTMLInputElement>('.task-checklist__input')!.dispatchEvent(new Event('blur', { bubbles: true }))
  })
  await act(async () => {
    document.querySelector<HTMLButtonElement>('.task-checklist__box')!.click()
  })
  expect(db.list()[0]?.acceptance).toBe('- [x] Verify tokens')

  // Start working directly from the unified detail card & post an inline note via progressive "+ 备注" disclosure
  await click(/开始推进|^Start$/)
  expect(db.list()[0]?.status).toBe('in_progress')
  expect(document.querySelector('.task-entry[aria-current=page] .hb-badge')?.textContent).toBe('1')

  // Empty Subtasks and Notes inputs do not clutter the page until clicked in the progressive add bar
  expect(document.querySelector('.task-subtasks-section')).toBeNull()
  expect(document.querySelector('.task-comment-inline')).toBeNull()

  await click(/添加备注|Add note/)
  await type('.task-comment-inline textarea', 'progress note')
  await act(async () => {
    document.querySelector<HTMLFormElement>('.task-comment-inline')!.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true })
    )
  })
  expect(document.querySelector('.task-comment-inline')).toBeNull()
  expect(document.querySelector('.task-notes-section')?.textContent).toContain('progress note')

  // Complete directly via left-tree checkbox -> shows bottom Closed & Archived bar & Undo toast -> click Undo reopens task
  await act(async () => {
    document.querySelector<HTMLButtonElement>('.task-tree .task-checkbox')!.click()
  })
  expect(db.list()[0]?.status).toBe('done')
  expect(document.querySelector('[data-archive-entry="true"]')).not.toBeNull()
  expect(document.querySelector('[data-archive-quick="true"]')).toBeNull()
  expect(document.querySelector('.task-entry .hb-badge')).toBeNull()
  expect(document.querySelector('.task-undo-toast')).not.toBeNull()

  await act(async () => {
    document.querySelector<HTMLButtonElement>('.task-undo-toast :is(button, v-button)')!.click()
  })
  expect(db.list()[0]?.status).toBe('todo')
  expect(actions).toEqual(['create', 'edit', 'start', 'comment', 'complete', 'reopen'])

  // Continuous create (Ctrl+Enter) and draft preservation when clicking an existing task in the left tree
  await click(/新建任务|New task/)
  const draft = document.querySelector<HTMLInputElement>('.task-inline-card--create .task-inline-card__title')!
  await type('.task-inline-card--create .task-inline-card__title', 'First')
  await act(async () => {
    draft.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }))
  })
  expect(draft.value).toBe('')
  expect(db.list().some((row) => row.title === 'First')).toBe(true)

  await type('.task-inline-card--create .task-inline-card__title', 'Next draft')
  await act(async () => document.querySelector<HTMLButtonElement>(`.task-tree [data-task-id="${taskAttr}"]`)!.click())
  expect(document.querySelector(`[data-task-expanded="${taskAttr}"]`)).not.toBeNull()
  await click(/新建任务|New task/)
  expect(document.querySelector<HTMLInputElement>('.task-inline-card--create .task-inline-card__title')?.value).toBe('Next draft')
})

it('flushes dirty inline description before explicit Launch Bot and sends full prompt on explicit Send to Session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'manual-launch-ui-'))
  const db = createTaskService(join(dir, 'tasks.db'))
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  onTestFinished(() => {
    act(() => root.unmount())
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const calls: { action: string; fields?: Record<string, unknown> }[] = []
  const connectedSnap = { state: 'connected' as const, wsUrl: '', error: null, serverInfo: null }
  vi.spyOn(client, 'getConnectionSnapshot').mockReturnValue(connectedSnap)
  vi.spyOn(client, 'onConnectionState').mockImplementation((cb) => {
    cb(connectedSnap)
    return () => {}
  })
  vi.spyOn(client, 'callHost').mockImplementation(async (_host, method, p: any) => {
    if (method === 'task.list') return { ok: true, value: structuredClone(db.list()) }
    calls.push({ action: p.action, ...(p.fields ? { fields: p.fields } : {}) })
    return { ok: true, value: structuredClone(db.command(p)) }
  })
  const sendTurnSpy = vi.spyOn(client, 'sendAgentTurn').mockResolvedValue({ ok: true, value: {} })

  const { View } = taskPlugin.page
  const assignees = [{ id: 'bot_1', name: 'Steward', host: '' }]
  const sessions = [
    {
      id: 'sess_proj_1',
      host: '',
      title: 'Auth refactor',
      scopeName: 'harbors',
      kind: 'project' as const,
      updatedAtMs: Date.now(),
      mirror: { state: 'idle' as const }
    }
  ]

  const created = db.command({
    action: 'create',
    fields: {
      title: 'Audit auth',
      assigneeBotId: 'bot_1',
      planned: new Date().toLocaleDateString('sv-SE')
    }
  })

  await act(async () => {
    await import('../../../../frontend/feature-task/internal/TaskCenter.js')
    root.render(
      <Suspense>
        <View active assignees={assignees} sessions={sessions} />
      </Suspense>
    )
  })
  await act(async () => {
    document.querySelector<HTMLButtonElement>(`[data-task-id=":${created.id}"]`)!.click()
  })

  const notes = document.querySelector<HTMLTextAreaElement>('.task-inline-card--expanded .task-inline-card__notes')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(notes), 'value')!.set!.call(notes, 'Verify JWT scopes')
    notes.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const startBtn = document.querySelector<HTMLButtonElement>('.task-inline-card__start :is(button, v-button)')!
  await act(async () => {
    startBtn.click()
  })

  expect(calls.map((c) => c.action)).toEqual(['edit', 'start'])
  expect(db.list()[0]).toMatchObject({
    description: 'Verify JWT scopes',
    status: 'in_progress'
  })

  const linkTrigger = document.querySelector<HTMLButtonElement>(
    '.task-inline-card--expanded :is(button, v-button)[aria-label="关联会话"], .task-inline-card--expanded :is(button, v-button)[aria-label="Link session"]'
  )!
  await act(async () => {
    linkTrigger.click()
  })
  const sessionOpt = document.querySelector<HTMLButtonElement>('.task-session-picker__item')!
  await act(async () => {
    sessionOpt.click()
  })
  expect(sendTurnSpy).not.toHaveBeenCalled()

  const sendBtn = document.querySelector<HTMLButtonElement>('.task-session-item__send')!
  await act(async () => {
    sendBtn.click()
  })
  expect(sendTurnSpy).toHaveBeenCalledTimes(1)
  expect(sendTurnSpy.mock.calls[0]![0]).toBe('sess_proj_1')
  expect(sendTurnSpy.mock.calls[0]![1]).toContain('# Audit auth')
  expect(sendTurnSpy.mock.calls[0]![1]).toContain('Verify JWT scopes')
  expect(sendTurnSpy.mock.calls[0]![1]).not.toContain(created.id)
})

it('starts a new Bot or Project session from Task Detail with task prompt pre-filled, links & marks in_progress, and renders clickable URL chips', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'manual-new-sess-ui-'))
  const db = createTaskService(join(dir, 'tasks.db'))
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  onTestFinished(() => {
    act(() => root.unmount())
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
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
  const sendTurnSpy = vi.spyOn(client, 'sendAgentTurn').mockResolvedValue({ ok: true, value: {} })

  const created = db.command({
    action: 'create',
    fields: {
      title: 'Extract AGame motion clips',
      description: 'Eval base: https://bytedance.my.larkoffice.com/base/VIjIbkKx8aVUHcs1',
      planned: new Date().toLocaleDateString('sv-SE')
    }
  })

  const createSessionRequests: any[] = []
  const openedSessions: string[] = []
  const { View } = taskPlugin.page
  await act(async () => {
    await import('../../../../frontend/feature-task/internal/TaskCenter.js')
    root.render(
      <Suspense>
        <View
          active
          assignees={[{ id: 'bot_agy', name: 'RD-AGY', host: '' }]}
          workspaces={[{ id: 'ws_harbors', name: 'harbors', host: '' }]}
          onOpenSession={(sid) => {
            openedSessions.push(sid)
          }}
          onCreateSession={async (req) => {
            createSessionRequests.push(req)
            const session: SessionRecord = {
              sessionId: 'sess_new_proj_1',
              workspaceId: req.targetType === 'bot' ? '__harbor_bots__' : req.targetId,
              ...(req.targetType === 'bot' ? { botId: req.targetId } : {}),
              cwd: '/tmp/harbors',
              title: req.title,
              agentKind: 'codex',
              agentMode: req.targetType === 'terminal' ? 'pty' : 'structured',
              runtimeKind: req.targetType === 'terminal' ? 'pty' : 'structured',
              sessionKind: req.targetType === 'terminal' ? 'terminal' : 'agent',
              status: 'idle',
              cols: 80,
              rows: 24,
              createdAtMs: Date.now(),
              updatedAtMs: Date.now()
            }
            return ok(session)
          }}
        />
      </Suspense>
    )
  })

  // Clickable link chip rendered right below description
  const linkChip = document.querySelector<HTMLAnchorElement>('.task-notes-link-chip')!
  expect(linkChip).not.toBeNull()
  expect(linkChip.href).toContain('https://bytedance.my.larkoffice.com/base/VIjIbkKx8aVUHcs1')

  // Click "+ New session" -> choose project "harbors"
  const newSessionTrigger = document.querySelector<HTMLButtonElement>(
    ':is(button, v-button)[aria-label="新建会话"], :is(button, v-button)[aria-label="New session"]'
  )!
  await act(async () => {
    newSessionTrigger.click()
  })
  const projectOption = [...document.querySelectorAll<HTMLButtonElement>('.task-new-session__item')].find((b) =>
    b.textContent?.includes('harbors')
  )!
  await act(async () => {
    projectOption.click()
  })

  // Creates & links session WITHOUT auto-starting the task or auto-jumping out of TaskCenter
  expect(sendTurnSpy).not.toHaveBeenCalled()
  expect(createSessionRequests).toHaveLength(1)
  expect(createSessionRequests[0]).toMatchObject({
    targetType: 'project',
    targetId: 'ws_harbors',
    title: 'Extract AGame motion clips',
    prefillPrompt: expect.stringContaining('# Extract AGame motion clips')
  })
  expect(createSessionRequests[0].prefillPrompt).toContain('https://bytedance.my.larkoffice.com/base/VIjIbkKx8aVUHcs1')
  expect(db.list()[0]).toMatchObject({
    id: created.id,
    sessionIds: ['sess_new_proj_1']
  })
  expect(db.list()[0]?.history.map((h) => h.action)).not.toContain('start')
  expect(openedSessions).toEqual([])

  // Plain unassigned tasks do not show a competing "Assign Bot" button or legacy secondary right drawer
  expect(document.querySelector<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)[aria-label="指派 Bot"], :is(button, v-button)[aria-label="Assign Bot"]')).toBeNull()
  expect(document.querySelector('.task-drawer')).toBeNull()

  // New Task canvas aligns with Task Detail: hides competing Assign Bot, supports inline Prerequisites + "+ New session"
  const newTaskBtn = document.querySelector<HTMLButtonElement>(':is(button, v-button)[aria-label="新建任务"], :is(button, v-button)[aria-label="New task"]')!
  await act(async () => {
    newTaskBtn.click()
  })
  expect(
    document.querySelector('.task-inline-card--create :is(button, v-button)[aria-label="指派 Bot"], .task-inline-card--create :is(button, v-button)[aria-label="Assign Bot"]')
  ).toBeNull()

  // Select prerequisite blocker via progressive "+ 前置依赖" pill -> renders unified Prerequisites section with unlink ×
  const depBtn = document.querySelector<HTMLButtonElement>(
    '.task-inline-card--create :is(button, v-button)[aria-label="前置依赖"], .task-inline-card--create :is(button, v-button)[aria-label="Dependencies"]'
  )!
  await act(async () => {
    depBtn.click()
  })
  const depOpt = document.querySelector<HTMLButtonElement>('.task-session-picker__item[role="option"]')!
  await act(async () => {
    depOpt.click()
  })
  expect(document.querySelector('.task-inline-card--create .task-deps-section')).not.toBeNull()
  // Unlink prerequisite directly from the unified Prerequisites section row so the new session task can immediately enter in_progress
  await act(async () => {
    document
      .querySelector<HTMLButtonElement>('.task-inline-card--create .task-deps-section .task-dep-item__remove')!
      .click()
  })
  expect(document.querySelector('.task-inline-card--create .task-deps-section')).toBeNull()

  // Fill title + notes in Create view and click "+ New session" -> only stages pendingNewSession without premature submit or "Add & Open Session" label
  const createTitle = document.querySelector<HTMLInputElement>('.task-inline-card--create .task-inline-card__title')!
  const createNotes = document.querySelector<HTMLTextAreaElement>('.task-inline-card--create .task-inline-card__notes')!
  await act(async () => {
    const control = createTitle.shadowRoot?.querySelector('input') ?? createTitle
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(control), 'value')!.set!.call(control, 'Draft 1.0 promo script')
    control.dispatchEvent(new Event('input', { bubbles: true }))
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(createNotes), 'value')!.set!.call(createNotes, 'Highlight multi-host sync')
    createNotes.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const createNewSessBtn = document.querySelector<HTMLButtonElement>(
    '.task-inline-card--create :is(button, v-button)[aria-label="新建会话"], .task-inline-card--create :is(button, v-button)[aria-label="New session"]'
  )!
  await act(async () => {
    createNewSessBtn.click()
  })
  const botOption = [...document.querySelectorAll<HTMLButtonElement>('.task-new-session__item')].find((b) =>
    b.textContent?.includes('RD-AGY')
  )!
  await act(async () => {
    botOption.click()
  })

  // Picking "+ New session" in create card does NOT prematurely submit; stages pending row & keeps button as "添加 / Add"
  expect(createSessionRequests).toHaveLength(1)
  expect(document.querySelector('.task-inline-card--create [data-pending-new="true"]')).not.toBeNull()
  expect(document.querySelector('.task-inline-card--create')?.textContent).not.toMatch(/添加并打开会话|Add & Open Session|Will open/)
  const submitCreateBtn = [...document.querySelectorAll<HTMLButtonElement>('.task-create-footer :is(button, v-button)')].find((b) =>
    /^(添加|Add)$/.test((b.textContent ?? '').trim())
  )!
  expect(submitCreateBtn).toBeTruthy()

  await act(async () => {
    submitCreateBtn.click()
  })

  expect(createSessionRequests).toHaveLength(2)
  expect(createSessionRequests[1]).toMatchObject({
    targetType: 'bot',
    targetId: 'bot_agy',
    title: 'Draft 1.0 promo script',
    prefillPrompt: expect.stringContaining('Highlight multi-host sync')
  })
  const createdPromo = db.list().find((t) => t.title === 'Draft 1.0 promo script')
  expect(createdPromo).toMatchObject({
    sessionIds: ['sess_new_proj_1']
  })
  expect(createdPromo?.history.map((h) => h.action)).toEqual(['create', 'link'])
  expect(openedSessions).toEqual([])

  // Stash an unsaved create draft, navigate to an existing task, and duplicate it -> fresh create card mounts with duplicated title
  await act(async () => {
    document.querySelector<HTMLButtonElement>(':is(button, v-button)[aria-label="新建任务"], :is(button, v-button)[aria-label="New task"]')!.click()
  })
  const stashedInput = document.querySelector<HTMLInputElement>('.task-inline-card--create .task-inline-card__title')!
  await act(async () => {
    const control = stashedInput.shadowRoot?.querySelector('input') ?? stashedInput
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(control), 'value')!.set!.call(control, 'Half-typed draft')
    control.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => {
    document.querySelector<HTMLButtonElement>(`[data-task-id=":${created.id}"]`)!.click()
  })
  const menuTrigger = document.querySelector<HTMLButtonElement>(
    ':is(button, v-button)[aria-label="视图与搜索"], :is(button, v-button)[aria-label="View & search"]'
  )!
  await act(async () => {
    menuTrigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
    menuTrigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  const dupItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
    /复制当前任务|Duplicate task/.test(el.textContent ?? '')
  )!
  await act(async () => {
    dupItem.click()
  })
  const duplicatedInput = document.querySelector<HTMLInputElement>('.task-inline-card--create .task-inline-card__title')!
  expect(duplicatedInput.value).toBe('Extract AGame motion clips')

  // Cancel duplicate draft, switch to Board view, and trigger "Add subtask" on a non-selected card -> opens detail with subtask input mounted!
  await act(async () => {
    duplicatedInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  await act(async () => {
    document.querySelector<HTMLButtonElement>(':is(button, v-button)[aria-label="看板视图"], :is(button, v-button)[aria-label="Board view"]')!.click()
  })
  expect(document.querySelector('.task-board')?.getAttribute('data-list')).toBe('false')

  // Creating a task while in 3-lane Board view returns directly to Board view without forcing detail or chat jump
  await act(async () => {
    document.querySelector<HTMLButtonElement>(':is(button, v-button)[aria-label="新建任务"], :is(button, v-button)[aria-label="New task"]')!.click()
  })
  const boardCreateTitle = document.querySelector<HTMLInputElement>('.task-inline-card--create .task-inline-card__title')!
  await act(async () => {
    const control = boardCreateTitle.shadowRoot?.querySelector('input') ?? boardCreateTitle
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(control), 'value')!.set!.call(control, 'Created from Kanban')
    control.dispatchEvent(new Event('input', { bubbles: true }))
    boardCreateTitle.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  expect(document.querySelector('.task-board')?.getAttribute('data-list')).toBe('false')
  expect(document.querySelector('.task-board')?.textContent).toContain('Created from Kanban')
  expect(openedSessions).toEqual([])
  const targetBoardRow = [...document.querySelectorAll<HTMLElement>('.task-row')].find((el) =>
    el.textContent?.includes('Draft 1.0 promo script')
  )!
  const rowMenuBtn = targetBoardRow.querySelector<HTMLButtonElement>(
    ':is(button, v-button)[aria-label^="更多操作"], :is(button, v-button)[aria-label^="More actions"]'
  )!
  await act(async () => {
    rowMenuBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
    rowMenuBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  const addSubItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
    /添加子任务|Add subtask/.test(el.textContent ?? '')
  )!
  await act(async () => {
    addSubItem.click()
  })
  expect(document.querySelector('.task-subtask-add--active v-input')).not.toBeNull()
})
