// @vitest-environment happy-dom
import { act, Suspense, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { it, expect, vi, onTestFinished } from 'vitest'
import { ok, type SessionRecord } from '@harbor/contracts'
import { getLocale, setLocale } from '../../../../frontend/design-system/index.js'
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

  // Choosing a time alone is incomplete until a day exists.
  await act(async () => deadlineBtn.click())
  const hours = () => document.querySelector('[role="dialog"].task-date-popover .task-popover-hours')
  await click(/21:00/)
  expect(hours()).not.toBeNull()
  expect(db.list()[0]?.due).toBeNull()
  await click(/今天截止|Due today/)
  expect(new Date(db.list()[0]!.due!).getHours()).toBe(21)
  expect(hours()).toBeNull()
  await act(async () => deadlineBtn.click())
  await click(/23:59/)
  const due = new Date(db.list()[0]!.due!)
  expect([due.getHours(), due.getMinutes()]).toEqual([23, 59])
  expect(hours()).toBeNull()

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
  await click(/标记为进行中|Mark in progress/)
  expect(db.list()[0]?.status).toBe('in_progress')
  expect(document.querySelector('.task-entry[aria-current=page] .hb-badge')?.textContent).toBe('1')

  await click(/暂停任务|Pause task/)
  expect(document.querySelector('[data-group="paused"]')).not.toBeNull()
  expect(document.querySelector('.task-entry .hb-badge')).toBeNull()
  await click(/恢复任务|Resume task/)
  await click(/提交验收|Submit for review/)
  expect(document.querySelector('[data-group="pending_review"]')).not.toBeNull()
  await click(/退回进行中|Return to work/)
  expect(db.list()[0]?.status).toBe('in_progress')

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
  expect(actions).toEqual(['create', 'edit', 'edit', 'edit', 'start', 'pauseTask', 'resumeTask', 'submitReview', 'returnReview', 'comment', 'complete', 'reopen'])

  await click(/标记为进行中|Mark in progress/)
  await click(/提交验收|Submit for review/)
  await click(/验收通过并完成|Approve and complete/)
  expect(db.list()[0]?.status).toBe('done')
  await act(async () => document.querySelector<HTMLButtonElement>('.task-undo-toast :is(button, v-button)')!.click())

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
  const previousLocale = getLocale()
  setLocale('zh')
  onTestFinished(() => {
    act(() => root.unmount())
    setLocale(previousLocale)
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
      id: 'sess_bot_1',
      host: '',
      title: 'Auth refactor',
      scopeName: 'harbors',
      kind: 'bot' as const,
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

  expect(document.querySelector('.task-inline-card--expanded section[aria-label="关联会话"]')).not.toBeNull()
  const linkTrigger = document.querySelector<HTMLButtonElement>(
    '.task-inline-card--expanded :is(button, v-button)[aria-label="关联已有会话"]'
  )!
  await act(async () => {
    linkTrigger.click()
  })
  const sessionOpt = document.querySelector<HTMLButtonElement>('.task-session-picker__item')!
  await act(async () => {
    sessionOpt.click()
  })
  expect(sendTurnSpy).not.toHaveBeenCalled()

  // The assigned Bot launch is pending. Never send a second turn in parallel.
  expect(document.querySelector('.task-session-item__send')).toBeNull()
  const launched = db.list()[0]!
  db.linkSession(launched.id, launched.version, 'sess_bot_1')
  await act(async () => {
    root.render(<Suspense><View key="reopen" active assignees={assignees} sessions={sessions} request={{ id: created.id, host: '' }} /></Suspense>)
  })
  const sendBtn = document.querySelector<HTMLButtonElement>('.task-session-item__send')!
  await act(async () => {
    sendBtn.click()
  })
  expect(sendTurnSpy).toHaveBeenCalledTimes(1)
  expect(sendTurnSpy.mock.calls[0]![0]).toBe('sess_bot_1')
  expect(sendTurnSpy.mock.calls[0]![1]).toContain('# Audit auth')
  expect(sendTurnSpy.mock.calls[0]![1]).toContain('Verify JWT scopes')
  expect(sendTurnSpy.mock.calls[0]![1]).not.toContain(created.id)

  db.command({ action: 'link', id: created.id, sessionId: 'reference' })
  db.command({ action: 'backlog', id: created.id })
  const both = [{ ...sessions[0]!, id: 'reference', title: 'Reference' }, ...sessions]
  await act(async () => {
    root.render(<Suspense><View key="resume" active assignees={assignees} sessions={both} request={{ id: created.id }} /></Suspense>)
  })
  const resume = document.querySelector<HTMLButtonElement>('.task-inline-card__start v-button')!
  expect(resume.textContent).toMatch(/继续原会话执行|Resume in original chat/)
  expect(document.body.textContent).toMatch(/新开会话执行|Run in a new chat/)
  expect(document.querySelector('.task-session-item__send')?.textContent).toMatch(/移交并发送|Transfer and send/)
  await act(async () => resume.click())
  expect(sendTurnSpy).toHaveBeenCalledTimes(2)
  expect(sendTurnSpy.mock.calls[1]?.[0]).toBe('sess_bot_1')
  expect(db.list()[0]).toMatchObject({ status: 'in_progress', launchSessionId: 'sess_bot_1' })
  expect(db.readyForBot()).toEqual([])

  const reviewAction = async (text: string) => {
    const button = [...document.querySelectorAll<HTMLElement>('v-button')].find(el => el.textContent?.trim() === text)
    expect(button, text).toBeTruthy()
    await act(async () => button!.click())
  }
  const reviewNote = async (label: string, value: string) => {
    const field = document.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`)!
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  await reviewNote('交付与证据', 'tests passed')
  await reviewAction('提交验收')
  expect(db.list()[0]?.history.at(-1)?.note).toBe('tests passed')
  await reviewAction('授权负责 Bot 验收本次交付')
  expect(db.list()[0]?.finalReviewDelegated).toBe(true)
  await reviewAction('撤销验收授权')
  expect(db.list()[0]?.finalReviewDelegated).toBeUndefined()
  await reviewNote('退回原因', 'one more test')
  await reviewAction('退回进行中')
  expect(db.list()[0]?.history.at(-1)?.note).toBe('one more test')
  expect(db.list()[0]?.launchSessionId).toBe('sess_bot_1')
  const child = db.command({ action: 'create', fields: { title: 'Small', parent: created.id, assigneeBotId: 'bot_1' } })
  await act(async () => {
    root.render(<Suspense><View key="child" active assignees={assignees} sessions={both} request={{ id: child.id }} /></Suspense>)
  })
  await reviewAction('由上级 Bot 直接推进')
  const started = db.list().find(t => t.id === child.id)!
  expect(started.inlineParent).toBe(true)
  expect(started.launchSessionId).toBeUndefined()
  expect(db.readyForBot()).toEqual([])
  expect(sendTurnSpy).toHaveBeenCalledTimes(2)
})

it('starts a new Bot session from Task Detail without prefilling the task prompt, links without starting, and renders clickable URL chips', async () => {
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
              sessionId: 'sess_new_bot_1',
              workspaceId: '__harbor_bots__',
              botId: req.targetId,
              cwd: '/tmp/harbors',
              title: req.title,
              agentKind: 'codex',
              agentMode: 'structured',
              runtimeKind: 'structured',
              sessionKind: 'agent',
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

  // Click "+ New session" -> offer only Bot sessions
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
    expect(projectOption).toBeUndefined()
    document.querySelector<HTMLButtonElement>('.task-new-session__item')!.click()
  })

  // Creates & links session WITHOUT auto-starting the task or auto-jumping out of TaskCenter
  expect(sendTurnSpy).not.toHaveBeenCalled()
  expect(createSessionRequests).toHaveLength(1)
  expect(createSessionRequests[0]).toMatchObject({
    targetType: 'bot',
    targetId: 'bot_agy',
    title: 'Extract AGame motion clips',
  })
  expect(createSessionRequests[0]).not.toHaveProperty('prefillPrompt')
  expect(db.list()[0]).toMatchObject({
    id: created.id,
    status: 'todo',
    sessionIds: ['sess_new_bot_1']
  })
  expect(db.list()[0]?.history.map((h) => h.action)).not.toContain('start')
  expect(openedSessions).toEqual([])

  // A bookmark does not prevent choosing an execution Bot.
  expect(document.querySelector<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)[aria-label="指派 Bot"], :is(button, v-button)[aria-label="Assign Bot"]')).not.toBeNull()
  expect(document.querySelector('.task-drawer')).toBeNull()

  // New Task canvas aligns with Task Detail: hides competing Assign Bot, supports inline Prerequisites + "+ New session"
  const newTaskBtn = document.querySelector<HTMLButtonElement>(':is(button, v-button)[aria-label="新建任务"], :is(button, v-button)[aria-label="New task"]')!
  await act(async () => {
    newTaskBtn.click()
  })
  expect(
    document.querySelector('.task-inline-card--create :is(button, v-button)[aria-label="指派 Bot"], .task-inline-card--create :is(button, v-button)[aria-label="Assign Bot"]')
  ).not.toBeNull()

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
  })
  expect(createSessionRequests[1]).not.toHaveProperty('prefillPrompt')
  const createdPromo = db.list().find((t) => t.title === 'Draft 1.0 promo script')
  expect(createdPromo).toMatchObject({
    sessionIds: ['sess_new_bot_1']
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
    ':is(button, v-button)[aria-label="任务操作"], :is(button, v-button)[aria-label="Task actions"]'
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

it('runs through the selected Bot once from the new chat menu without creating an extra empty chat', async () => {
  const db = createTaskService(':memory:')
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  onTestFinished(() => {
    act(() => root.unmount())
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    db.close()
  })
  const task = db.command({ action: 'create', fields: { title: 'Review design' } })
  const connected = { state: 'connected' as const, wsUrl: '', error: null, serverInfo: null }
  vi.spyOn(client, 'getConnectionSnapshot').mockReturnValue(connected)
  vi.spyOn(client, 'onConnectionState').mockImplementation((cb) => {
    cb(connected)
    return () => {}
  })
  vi.spyOn(client, 'callHost').mockImplementation(async (_host, method, p: any) =>
    ok(structuredClone(method === 'task.list' ? db.list() : db.command(p)))
  )
  const createEmpty = vi.fn()
  const { View } = taskPlugin.page
  await act(async () => {
    await import('../../../../frontend/feature-task/internal/TaskCenter.js')
    root.render(
      <Suspense>
        <View active request={{ id: task.id }} assignees={[{ id: 'bot_rd', name: 'RD', host: '' }]}
          onCreateSession={createEmpty} />
      </Suspense>
    )
  })
  await act(async () => document.querySelector<HTMLButtonElement>('.task-session-list__add--primary')!.click())
  await act(async () => document.querySelector<HTMLButtonElement>('.task-new-session__row .hb-btn--primary')!.click())
  expect(createEmpty).not.toHaveBeenCalled()
  expect(db.readyForBot()).toMatchObject([{ id: task.id, assigneeBotId: 'bot_rd', status: 'in_progress' }])
  expect(db.list()[0]?.history.filter((h) => h.action === 'start')).toHaveLength(1)
})

it('saves an offline pause in the task detail and reconciles it once on reconnect', async () => {
  const db = createTaskService(':memory:')
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { id } = db.command({ action: 'create', fields: { title: 'Offline review' } })
  db.command({ action: 'start', id })
  const connected = { state: 'connected' as const, wsUrl: '', error: null, serverInfo: null }
  const offline = { ...connected, state: 'disconnected' as const }
  type Snapshot = ReturnType<typeof client.getConnectionSnapshot>
  let snapshot: Snapshot = connected
  const listeners = new Set<(s: Snapshot) => void>()
  const change = (s: Snapshot) => {
    snapshot = s
    listeners.forEach(listener => listener(s))
  }
  onTestFinished(() => {
    act(() => root.unmount())
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    db.close()
  })
  vi.spyOn(client, 'getConnectionSnapshot').mockImplementation(() => snapshot)
  vi.spyOn(client, 'onConnectionState').mockImplementation(cb => {
    listeners.add(cb)
    cb(snapshot)
    return () => listeners.delete(cb)
  })
  const commands: string[] = []
  vi.spyOn(client, 'callHost').mockImplementation(async (_host, method, p: any) => {
    if (method === 'task.list') return ok(db.list())
    commands.push(p.action)
    return ok(db.command(p))
  })
  const { View } = taskPlugin.page
  await act(async () => root.render(<Suspense><View active request={{ id }} localNodeId={db.getNodeId()} /></Suspense>))
  await act(async () => change(offline))
  const pause = [...document.querySelectorAll('v-button')].find(el => /暂停任务|Pause task/.test(el.textContent ?? ''))
  expect(pause).toBeDefined()
  await act(async () => pause!.click())
  expect(document.body.textContent).toMatch(/暂停待同步|Pause pending sync/)
  expect(commands).toEqual([])
  await act(async () => change(connected))
  expect(commands).toEqual(['pauseTask'])
  expect(db.list()[0]?.status).toBe('paused')
  expect(document.body.textContent).not.toMatch(/暂停待同步|Pause pending sync/)
})
