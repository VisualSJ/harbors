// @vitest-environment happy-dom
import { act, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { TaskRecord } from '@harbor/contracts'
import {
  BotIcon,
  ChatIcon,
  ScopeIcon,
  TerminalIcon,
} from '../../../../frontend/design-system/index.js'
import { sharedProtocolClient as client } from '../../../../frontend/protocol-client/index.js'
import { TaskCenter } from '../../../../frontend/feature-task/internal/TaskCenter.js'
import {
  TaskNewSessionPopover,
  TaskSessionLinkPopover
} from '../../../../frontend/feature-task/internal/TaskSessionLinks.js'
import { localDay, taskRelations } from '../../../../frontend/feature-task/internal/task-planning.js'
import { dependenciesOf } from '../../../../frontend/feature-task/internal/task-view.js'

function makeTask(id: string, overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id,
    version: 1,
    status: 'todo',
    title: `Task ${id}`,
    description: '',
    acceptance: '',
    priority: 2,
    tags: [],
    parent: null,
    depends: [],
    planned: localDay(),
    due: null,
    source: '',
    archived: false,
    created: 1_000,
    author: 'user',
    history: [{ time: 1_000, action: 'create', note: '', author: 'user' }],
    ...overrides
  }
}

function extractSvgInner(node: ReactElement): string {
  const html = renderToStaticMarkup(node)
  const start = html.indexOf('>')
  const end = html.lastIndexOf('</svg>')
  return start >= 0 && end > start ? html.slice(start + 1, end) : html
}

describe('feature-task Stage 2: convergence, icon alignment, and TaskArchiveView', () => {
  it('excludes archived subtasks and archived prerequisites from blocking parent completion in frontend planning', () => {
    const parent = makeTask('parent')
    const archivedOpenChild = makeTask('child-arch', { parent: 'parent', status: 'todo', archived: true })
    const archivedDep = makeTask('dep-arch', { status: 'in_progress', archived: true })
    const dependent = makeTask('target', { depends: ['dep-arch'] })
    const rows = [parent, archivedOpenChild, archivedDep, dependent]

    const relations = taskRelations(rows)
    expect(relations.waiting.has(':parent')).toBe(false)
    expect(relations.waiting.has(':target')).toBe(false)
    expect(dependenciesOf(rows, parent)).toEqual([])
    expect(dependenciesOf(rows, dependent)).toEqual([])
  })

  it('aligns SessionKindIcon and ScopeIcon across TaskSessionLinkPopover, TaskNewSessionPopover, attention items, and run history', async () => {
    const chatSvg = extractSvgInner(<ChatIcon size={15} />)
    const workerSvg = extractSvgInner(<BotIcon size={15} />)
    const termSvg = extractSvgInner(<TerminalIcon size={15} />)
    const rocketSvg = extractSvgInner(<ScopeIcon kind="bot" icon="rocket" seed="BotA" size={14} />)
    const dbSvg = extractSvgInner(<ScopeIcon kind="project" icon="database" seed="ProjA" size={14} />)

    const el = document.body.appendChild(document.createElement('div'))
    const root = createRoot(el)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    onTestFinished(() => {
      act(() => root.unmount())
      el.remove()
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
    })

    const sessions = [
      {
        id: 's-bot',
        host: '',
        title: 'Main Bot Chat',
        scopeName: 'Steward',
        kind: 'bot' as const,
        updatedAtMs: 10,
        mirror: { state: 'running' as const }
      },
      {
        id: 's-worker',
        host: '',
        title: 'Subagent Worker',
        scopeName: 'Steward',
        kind: 'worker' as const,
        updatedAtMs: 9,
        mirror: { state: 'waiting_approval' as const }
      },
      {
        id: 's-term',
        host: '',
        title: 'zsh',
        scopeName: 'harbors',
        kind: 'terminal' as const,
        updatedAtMs: 8,
        mirror: { state: 'running' as const }
      }
    ]

    await act(async () => {
      root.render(
        <>
          <div>
            <TaskSessionLinkPopover
              sessions={sessions}
              linkedIds={['s-bot']}
              onToggle={() => {}}
              trigger={<button type="button" id="open-link">Link</button>}
            />
            <TaskNewSessionPopover
              bots={[{ id: 'b1', name: 'RocketBot', icon: 'rocket', seed: 'RocketBot' }]}
              workspaces={[{ id: 'w1', name: 'DataRepo', icon: 'database', seed: 'DataRepo' }]}
              onStart={() => {}}
            />
          </div>
        </>
      )
    })

    await act(async () => {
      el.querySelector<HTMLButtonElement>('#open-link')!.click()
    })
    const pickerItems = [...document.querySelectorAll<HTMLElement>('.task-session-picker__item')]
    expect(pickerItems).toHaveLength(3)
    // Bot direct chat uses ChatIcon; Worker uses BotIcon; Terminal uses TerminalIcon
    expect(pickerItems[0]!.querySelector('.task-session-picker__row1 .hb-status-icon')?.innerHTML).toContain(chatSvg)
    expect(pickerItems[1]!.querySelector('.task-session-picker__row1 .hb-status-icon')?.innerHTML).toContain(workerSvg)
    expect(pickerItems[2]!.querySelector('.task-session-picker__row1 .hb-status-icon')?.innerHTML).toContain(termSvg)
    // Second row meta is text-only (no duplicate bare icon)
    for (const item of pickerItems) {
      expect(item.querySelector('.task-session-picker__meta svg')).toBeNull()
    }

    await act(async () => {
      el.querySelector<HTMLButtonElement>(':is(button, v-button)[aria-label="新建会话"], :is(button, v-button)[aria-label="New session"]')!.click()
    })
    const newItems = [...document.querySelectorAll<HTMLElement>('.task-new-session__item')]
    expect(newItems[0]!.innerHTML).toContain(rocketSvg)
    expect(newItems[1]!.innerHTML).toContain(dbSvg)
    expect(document.querySelector('.task-new-session__term-btn svg')).not.toBeNull()
  })

  it('auto-collapses closed subtasks without leaking into closedRoots, hides exited/closed sessions in left tree, and aligns attention count', async () => {
    const el = document.body.appendChild(document.createElement('div'))
    const root = createRoot(el)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    onTestFinished(() => {
      act(() => root.unmount())
      el.remove()
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
    })

    const rows: TaskRecord[] = [
      makeTask('p1', {
        title: 'Active Epic',
        status: 'in_progress',
        sessionIds: ['s-live', 's-exited'],
        runs: [{ runId: 'run-1', triggeredAtMs: 2_000, status: 'done', sessionId: 's-live' }]
      }),
      makeTask('c-open', {
        parent: 'p1',
        title: 'Open Subtask',
        status: 'todo',
        sessionIds: ['s-attn']
      }),
      makeTask('c-done', {
        parent: 'p1',
        title: 'Secret Done Subtask',
        status: 'done',
        sessionIds: ['s-done-live']
      }),
      makeTask('rec-running', {
        title: 'Recurring Bot Patrol',
        status: 'in_progress',
        schedule: { at: Date.now() + 60_000, minutes: 30 }
      })
    ]

    const sessions = [
      {
        id: 's-live',
        host: '',
        title: 'Active Bot Session',
        scopeName: 'Steward',
        kind: 'bot' as const,
        updatedAtMs: 10,
        mirror: { state: 'running' as const }
      },
      {
        id: 's-exited',
        host: '',
        title: 'Historical Exited Session',
        scopeName: 'Steward',
        kind: 'bot' as const,
        updatedAtMs: 5,
        mirror: { state: 'exited' as const }
      },
      {
        id: 's-attn',
        host: '',
        title: 'Worker Waiting Approval',
        scopeName: 'Steward',
        kind: 'worker' as const,
        updatedAtMs: 11,
        mirror: { state: 'waiting_approval' as const }
      },
      {
        id: 's-done-live',
        host: '',
        title: 'Completed Subtask Session',
        scopeName: 'harbors',
        kind: 'project' as const,
        updatedAtMs: 12,
        mirror: { state: 'idle' as const }
      }
    ]

    const conn = { state: 'connected' as const, wsUrl: '', error: null, serverInfo: null }
    vi.spyOn(client, 'getConnectionSnapshot').mockReturnValue(conn)
    vi.spyOn(client, 'onConnectionState').mockImplementation((cb) => {
      cb(conn)
      return () => {}
    })
    vi.spyOn(client, 'callHost').mockImplementation(async (_host, method) => ({
      ok: true,
      value: method === 'task.list' ? structuredClone(rows) : []
    }))

    const onAttentionChange = vi.fn()
    await act(async () => {
      root.render(
        <TaskCenter
          active
          sessions={sessions}
          onAttentionChange={onAttentionChange}
        />
      )
    })

    // Recurring in_progress task is excluded from workingCount badge (only `p1` counts -> 1)
    expect(onAttentionChange).toHaveBeenLastCalledWith(1)

    // Closed subtask under open parent `p1` does NOT leak into closedRoots -> all tasks entry remains available
    expect(el.querySelector('[data-archive-entry="true"]')).not.toBeNull()

    // Left tree hides `s-exited` on open task `p1`, showing only `s-live` and `s-attn`
    const treeSessionTitles = [...el.querySelectorAll('.task-tree__session-title')].map((n) => n.textContent)
    expect(treeSessionTitles).toEqual(['Active Bot Session', 'Worker Waiting Approval'])

    // Right detail for `p1` still preserves both `s-live` and `s-exited` in Linked Sessions!
    expect(el.querySelectorAll('.task-editor .task-session-item')).toHaveLength(2)

    // Parent detail `.task-attention__item` uses StatusIcon + SessionKindIcon (BotIcon for worker)
    const workerSvg = extractSvgInner(<BotIcon size={15} />)
    expect(el.querySelector('.task-attention__item .hb-status-icon')?.innerHTML).toContain(workerSvg)
    // Run history session pill uses ChatIcon for `bot` session
    const chatSvg13 = extractSvgInner(<ChatIcon size={13} />)
    expect(el.querySelector('.task-run-row__session')?.innerHTML).toContain(chatSvg13)

    // Closed subtask `c-done` is collapsed by default in BOTH left tree and right parent detail
    expect(el.querySelector('.task-tree [data-task-id=":c-done"]')).toBeNull()
    expect(el.querySelector('.task-editor [data-task-target="child:c-done"]')).toBeNull()
    const treeToggle = el.querySelector<HTMLButtonElement>('.task-tree__closed-subtasks-toggle')!
    expect(treeToggle.getAttribute('aria-expanded')).toBe('false')
    const detailToggle = el.querySelector<HTMLButtonElement>('.task-subtasks-closed-toggle')!
    expect(detailToggle.getAttribute('aria-expanded')).toBe('false')

    // Expanding right-pane detail closed subtasks reveals `c-done`
    await act(async () => detailToggle.click())
    expect(el.querySelector('.task-editor [data-task-target="child:c-done"]')).not.toBeNull()

    // Searching for "Secret Done" in left sidebar auto-expands `p1`'s closed subtasks in left tree;
    // even when expanded, closed task `c-done` renders ZERO linked session rows in left tree!
    await act(async () => {
      el.querySelector<HTMLButtonElement>(':is(button, v-button)[aria-label*="搜索"], :is(button, v-button)[aria-label*="Search"]')!.click()
    })
    const searchInput = el.querySelector<HTMLInputElement>('.task-sidebar .task-search v-input')!
    await act(async () => {
      searchInput.shadowRoot!.querySelector('input')!.value = 'Secret Done'
      searchInput.shadowRoot!.querySelector('input')!.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(el.querySelector('.task-tree [data-task-id=":c-done"]')).not.toBeNull()
    expect(el.querySelector('.task-tree')?.textContent).not.toContain('Completed Subtask Session')
  })

  it('supports TaskArchiveView updatedAt sorting, search carry-over, deduplicated batch cascade actions, and detail return pill', async () => {
    const el = document.body.appendChild(document.createElement('div'))
    const root = createRoot(el)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    onTestFinished(() => {
      act(() => root.unmount())
      el.remove()
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
    })

    const ledger: TaskRecord[] = [
      makeTask('open-1', { title: 'Current work', status: 'todo', created: 10_000, updatedAt: 10_000 }),
      // Older created, but completed most recently (updatedAt = 9_000) -> must sort FIRST by default!
      makeTask('done-old-recent', {
        title: 'Legacy migration finished today',
        status: 'done',
        tags: ['infra'],
        created: 1_000,
        updatedAt: 9_000,
        history: []
      }),
      // Newer created, completed earlier (updatedAt = 4_000)
      makeTask('done-parent', {
        title: 'Q3 release parent',
        status: 'done',
        tags: ['release'],
        created: 3_000,
        updatedAt: 4_000,
        history: []
      }),
      makeTask('done-child', {
        title: 'Q3 release child',
        parent: 'done-parent',
        status: 'done',
        created: 3_100,
        updatedAt: 4_100,
        history: []
      }),
      makeTask('arch-parent', {
        title: 'Archived Epic',
        status: 'done',
        archived: true,
        created: 2_000,
        updatedAt: 8_000,
        history: []
      }),
      makeTask('arch-child', {
        title: 'Archived Subtask',
        parent: 'arch-parent',
        status: 'done',
        archived: true,
        created: 2_100,
        updatedAt: 8_000,
        history: []
      })
    ]

    const conn = { state: 'connected' as const, wsUrl: '', error: null, serverInfo: null }
    vi.spyOn(client, 'getConnectionSnapshot').mockReturnValue(conn)
    vi.spyOn(client, 'onConnectionState').mockImplementation((cb) => {
      cb(conn)
      return () => {}
    })

    const changeCalls: any[] = []
    vi.spyOn(client, 'callHost').mockImplementation(async (_host, method, args: any) => {
      if (method === 'task.list') return { ok: true, value: structuredClone(ledger) }
      expect(method).toBe('task.change')
      changeCalls.push(args)
      const target = ledger.find((t) => t.id === args.id)!
      if (args.action === 'archive') {
        for (const t of ledger) {
          if (t.id === target.id || t.parent === target.id) {
            t.archived = true
            t.version += 1
          }
        }
        return { ok: true, value: structuredClone(target) }
      }
      if (args.action === 'restore') {
        for (const t of ledger) {
          if (t.id === target.id || t.parent === target.id) {
            t.archived = false
            t.version += 1
          }
        }
        return { ok: true, value: structuredClone(target) }
      }
      if (args.action === 'delete') {
        for (let i = ledger.length - 1; i >= 0; i--) {
          if (ledger[i]!.id === target.id || ledger[i]!.parent === target.id) {
            ledger.splice(i, 1)
          }
        }
        return { ok: true, value: structuredClone(target) }
      }
      return { ok: true, value: structuredClone(target) }
    })

    await act(async () => root.render(<TaskCenter active />))

    // Bottom entry shows 4 roots total (1 open + 2 unarchived closed roots + 1 archived root)
    const entryBtn = el.querySelector<HTMLButtonElement>('[data-archive-entry="true"]')!
    expect(entryBtn.querySelector('.task-tree__archive-count')?.textContent).toBe('4')

    // Sidebar search displays "(匹配 N 项)" on bottom entry and carries search term into TaskArchiveView
    await act(async () => {
      el.querySelector<HTMLButtonElement>(':is(button, v-button)[aria-label*="搜索"], :is(button, v-button)[aria-label*="Search"]')!.click()
    })
    const sidebarSearch = el.querySelector<HTMLInputElement>('.task-sidebar .task-search v-input')!
    await act(async () => {
      sidebarSearch.shadowRoot!.querySelector('input')!.value = 'Legacy migration'
      sidebarSearch.shadowRoot!.querySelector('input')!.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(entryBtn.querySelector('.task-tree__archive-match')?.textContent).toMatch(/1/)

    await act(async () => entryBtn.click())
    const archiveSearch = el.querySelector<HTMLInputElement>('.task-archive__search v-input')!
    expect(archiveSearch.value).toBe('Legacy migration')
    expect(el.querySelectorAll('.task-archive__row')).toHaveLength(1)

    // Clear archive search & switch to Unarchived segment -> sorted by `updatedAt` desc (`done-old-recent` before `done-parent`)
    await act(async () => {
      el.querySelector<HTMLButtonElement>('.task-archive__search .task-search__close')!.click()
    })
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-segment="unarchived"]')!.click()
    })
    const unarchivedRowIds = [...el.querySelectorAll<HTMLElement>('.task-archive__row')].map((r) =>
      r.getAttribute('data-archive-row')
    )
    expect(unarchivedRowIds).toEqual([':done-old-recent', ':done-parent'])
    // Aggregated subtask count 1/1 shown on `done-parent`
    expect(el.querySelector('[data-archive-row=":done-parent"] .task-archive__subcount')?.textContent).toBe('1/1')

    // Search for child `#done-child` inside archive view -> surfaces child with parent hint; selecting BOTH parent & child deduplicates batch archive to 1 RPC on parent!
    await act(async () => {
      archiveSearch.shadowRoot!.querySelector('input')!.value = 'Q3 release'
      archiveSearch.shadowRoot!.querySelector('input')!.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(el.querySelectorAll('.task-archive__row')).toHaveLength(2)
    expect(el.querySelector('[data-archive-row=":done-child"] .task-archive__parent-hint')?.textContent).toContain(
      'Q3 release parent'
    )

    const toggle = el.querySelector<HTMLElementTagNameMap['v-checkbox']>('.task-archive__select-all v-checkbox')!
    expect(toggle.closest('label')).toBeNull()
    expect(el.querySelector<HTMLLabelElement>('.task-archive__select-all label')?.htmlFor).toBe(toggle.id)
    await act(async () => toggle.click())
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-batch-action="archive"]')!.click()
    })
    // Parent-child deduplication: only `done-parent` received the archive RPC!
    expect(changeCalls).toHaveLength(1)
    expect(changeCalls[0]).toMatchObject({ action: 'archive', id: 'done-parent' })

    // Switch to Archived segment, clear search, open `arch-parent` detail -> shows "永久删除" even with archived child, and `← 返回已结束与归档` returns to Archived segment!
    await act(async () => {
      el.querySelector<HTMLButtonElement>('.task-archive__search .task-search__close')!.click()
    })
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-segment="archived"]')!.click()
    })
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-archive-task-id=":arch-parent"]')!.click()
    })
    expect(el.querySelector('[data-return-archive="true"]')).not.toBeNull()
    const delBtn = [...el.querySelectorAll<HTMLButtonElement>('.task-topbar-actions :is(button, v-button)')].find((b) =>
      /永久删除|Delete permanently/.test(b.textContent ?? '')
    )!
    expect(delBtn).toBeTruthy()

    // Return to archive view -> Archived segment preserved -> batch permanently delete `arch-parent` (cascades `arch-child`)
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-return-archive="true"]')!.click()
    })
    expect(el.querySelector('[data-segment="archived"][data-active="true"]')).not.toBeNull()

    await act(async () => {
      el.querySelector<HTMLInputElement>('[data-archive-row=":arch-parent"] .task-archive__checkbox')!.click()
    })
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-batch-action="delete"]')!.click()
    })
    // ConfirmDialog warns about total deleted count (parent + child = 2)
    const dialog = document.querySelector('.hb-modal')!
    expect(dialog.textContent).toContain('2')
    const confirmBtn = [...dialog.querySelectorAll<HTMLButtonElement>(':is(button, v-button)')].find((b) =>
      /确认永久删除|Delete permanently/.test(b.textContent ?? '')
    )!
    await act(async () => confirmBtn.click())
    expect(changeCalls.at(-1)).toMatchObject({ action: 'delete', id: 'arch-parent' })
    expect(el.querySelector('[data-archive-row=":arch-parent"]')).toBeNull()
  })
})
