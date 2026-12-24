import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { TaskRecord } from '@harbor/contracts'
import { TooltipProvider } from '../../../../frontend/design-system/index.js'
import { TaskBoard } from '../../../../frontend/feature-task/internal/TaskBoard.js'
import { TaskDetail } from '../../../../frontend/feature-task/internal/TaskDetail.js'
import { TaskInlineEditCard } from '../../../../frontend/feature-task/internal/TaskInlineCard.js'
import { TaskLinkedSessionsList } from '../../../../frontend/feature-task/internal/TaskSessionLinks.js'
import { TaskTree, sortOpenRootTasks } from '../../../../frontend/feature-task/internal/TaskTree.js'
import { taskRelations } from '../../../../frontend/feature-task/internal/task-planning.js'
import { descendantAttention, type TaskLinkedSessionOption } from '../../../../frontend/feature-task/internal/task-view.js'

const makeTask = (id: string | number, overrides: Partial<TaskRecord> = {}): TaskRecord => ({
  id: String(id),
  version: 2,
  status: 'todo',
  title: `Item ${id}`,
  description: 'Organize personal kanban items',
  acceptance: '- [x] All tests pass\n- [ ] Zero hardcoded colors',
  priority: 1,
  tags: ['personal'],
  parent: null,
  depends: [],
  planned: null,
  due: null,
  source: '',
  archived: false,
  created: 1700000000000,
  author: 'user',
  history: [{ time: 1700000000000, action: 'create', note: '', author: 'user' }],
  ...overrides
})

describe('TaskBoard Things 3 rows & 3-lane personal kanban layout', () => {
  it('places todo, in_progress and closed (done + cancelled) tasks in 3 distinct lanes with checkboxes, pie rings and zero #ID noise', () => {
    const visible: TaskRecord[] = [
      makeTask(1, { status: 'todo' }),
      makeTask(2, { status: 'todo', depends: ['1'] }),
      makeTask(3, { status: 'in_progress' }),
      makeTask(4, { status: 'done' }),
      makeTask(5, { status: 'cancelled' })
    ]

    const html = renderToStaticMarkup(
      <TaskBoard
        visible={visible}
        relations={taskRelations(visible)}
        board={true}
        filter=""
        progress={new Map([['1', { done: 1, total: 2 }]])}
        onComplete={vi.fn()}
        onSelect={vi.fn()}
      />
    )

    expect(Array.from(html.matchAll(/data-lane="([^"]+)"/g), (m) => m[1])).toEqual([
      'todo',
      'in_progress',
      'closed'
    ])
    const cards = html
      .split('<section ')
      .slice(1)
      .map((section) => Array.from(section.matchAll(/data-task-id=":(\d+)"/g), (m) => Number(m[1])))
    expect(cards).toEqual([[1, 2], [3], [4, 5]])
    expect(html).toContain('task-checkbox')
    expect(html).not.toContain('task-number')
    expect(html).toMatch(/等待 #1|Waiting for #1/)
    expect(html).toMatch(/子任务 1\/2|Subtasks 1\/2/)
    expect(html).toContain('1/2')
    expect(html).not.toMatch(/RD Bot|Assign to bot|交给 Bot/)
  })
})

describe('TaskDetail secondary activity & relations sheet', () => {
  function renderDetail(task: TaskRecord, rows: readonly TaskRecord[] = [task], readOnly = false) {
    return renderToStaticMarkup(
      <TaskDetail
        task={task}
        rows={rows}
        progress={new Map()}
        readOnly={readOnly}
        busy={readOnly}
        error=""
        note=""
        onNoteChange={vi.fn()}
        onViewTask={vi.fn()}
        onEditTask={vi.fn()}
        onCommand={vi.fn()}
      />
    )
  }

  it('shows a manual retry and a read-only assignee for a failed linked conversation', () => {
    const html = renderDetail(
      makeTask(1, {
        status: 'todo',
        sessionId: 'original',
        assigneeBotId: 'bot-A',
        launchError: 'offline'
      })
    )
    expect(html).toContain('offline')
    expect(html).toMatch(/重新派发|dispatch again/)
    expect(html).toContain('bot-A')
    expect(html).not.toMatch(/aria-label="(指派给|Assignee)"/)
  })

  it('offers direct personal transitions without any legacy delivery review ceremony', () => {
    const todoHtml = renderDetail(makeTask(1, { status: 'todo' }))
    expect(todoHtml).toMatch(/开始推进|>Start</)
    expect(todoHtml).toMatch(/标记完成|Mark done/)
    expect(todoHtml).not.toMatch(/交给 Bot|Assign to bot|提交验收|Submit for review/)

    const activeHtml = renderDetail(makeTask(2, { status: 'in_progress' }))
    expect(activeHtml).toMatch(/标记完成|Mark done/)
    expect(activeHtml).toMatch(/退回待开始|Return to to-do/)

    const closedHtml = renderDetail(makeTask(3, { status: 'done' }))
    expect(closedHtml).toMatch(/重新打开|Reopen/)
  })

  it('shows prerequisite blockers, interactive checklist items, and activity history without native date inputs', () => {
    const prereq = makeTask(1, { title: 'Draft outline', status: 'todo' })
    const blocked = makeTask(2, {
      title: 'Publish post',
      depends: ['1'],
      description: 'Read [spec](https://example.com/spec)',
      history: Array.from({ length: 7 }, (_, i) => ({
        time: 1700000000000 + i,
        action: i === 0 ? 'create' : 'comment',
        note: i === 0 ? '' : `Note #${i}`,
        author: 'user'
      }))
    })
    const html = renderDetail(blocked, [prereq, blocked])
    expect(html).toContain('task-blockers')
    expect(html).toContain('#1 Draft outline')
    expect(html).toContain('task-criteria')
    expect(html).toContain('Zero hardcoded colors')
    expect(html).toContain('href="https://example.com/spec"')
    expect(html).toContain('task-history')
    expect(html).not.toContain('type="date"')
    expect(html).not.toContain('type="datetime-local"')
    expect(html).toMatch(/aria-expanded="false"/)
    expect(html).not.toContain('Note #1')
    expect(html).toContain('Note #6')
  })

  it('marks the detail view inert when inspecting an offline host task', () => {
    const html = renderDetail(makeTask(9), [makeTask(9)], true)
    expect(html).toContain('inert=""')
  })

  it('renders compact Bot status pills on rows, full mirrors in detail, and hides Assignee when Bot plugin is disabled', () => {
    const botTask = makeTask(10, {
      status: 'in_progress',
      assigneeBotId: 'bot-steward',
      sessionId: 'sess-42',
      sessionMirror: { state: 'idle', preview: 'All checks passed; ready for your review.' }
    })
    const boardHtml = renderToStaticMarkup(
      <TaskBoard
        visible={[botTask]}
        relations={taskRelations([botTask])}
        board={true}
        filter=""
        progress={new Map()}
        botName={(id) => (id === 'bot-steward' ? 'Repo Steward' : undefined)}
        onOpenSession={vi.fn()}
        onComplete={vi.fn()}
        onSelect={vi.fn()}
      />
    )
    expect(boardHtml).toContain('Repo Steward')
    expect(boardHtml).toContain('All checks passed; ready for your review.')
    expect(boardHtml).toMatch(/跳转到关联对话|Open conversation/)
    expect(boardHtml).toMatch(/标记完成|Mark done/)

    const detailWithBots = renderToStaticMarkup(
      <TaskDetail
        task={botTask}
        rows={[botTask]}
        progress={new Map()}
        assignees={[{ id: 'bot-steward', name: 'Repo Steward' }]}
        botName={(id) => (id === 'bot-steward' ? 'Repo Steward' : undefined)}
        mirror={botTask.sessionMirror}
        onOpenSession={vi.fn()}
        busy={false}
        error=""
        note=""
        onNoteChange={vi.fn()}
        onViewTask={vi.fn()}
        onEditTask={vi.fn()}
        onCommand={vi.fn()}
      />
    )
    expect(detailWithBots).toContain('task-session-list')
    expect(detailWithBots).toContain('All checks passed; ready for your review.')
    expect(detailWithBots).toMatch(/指派给|Assignee/)

    const personalNoBots = renderDetail(makeTask(11, { assigneeBotId: null }))
    expect(personalNoBots).not.toMatch(/指派给|Assignee/)
  })

  it('renders strictly one hot/cold aggregated pill for multi-session rows, multi-session list in expanded cards without Bot plugin, and zero top Bot digest banner', () => {
    const taskCenterSource = readFileSync(
      resolve(process.cwd(), 'frontend/feature-task/internal/TaskCenter.tsx'),
      'utf8'
    )
    const sessionLinksSource = readFileSync(
      resolve(process.cwd(), 'frontend/feature-task/internal/TaskSessionLinks.tsx'),
      'utf8'
    )
    expect(taskCenterSource).not.toContain('task-bot-digest')
    expect(taskCenterSource).not.toContain('task-list-switcher')
    expect(sessionLinksSource).toContain('关联会话')
    expect(sessionLinksSource).toContain('Linked sessions')

    const sessions: TaskLinkedSessionOption[] = [
      {
        id: 'sess-proj',
        host: '',
        title: 'Auth refactor',
        scopeName: 'harbors-api',
        kind: 'project',
        updatedAtMs: 200,
        mirror: { state: 'idle', preview: 'Refactored middleware' }
      },
      {
        id: 'sess-appr',
        host: '',
        title: 'Release check',
        scopeName: 'Steward',
        kind: 'bot',
        updatedAtMs: 300,
        mirror: { state: 'waiting_approval', preview: 'Need permission to push' }
      },
      {
        id: 'sess-term',
        host: '',
        title: 'Dev shell',
        scopeName: 'harbors-api',
        kind: 'terminal',
        updatedAtMs: 100,
        mirror: { state: 'running' }
      }
    ]
    const sessionsById = new Map(sessions.map((s) => [s.id, s]))

    const hotMulti = makeTask(20, {
      status: 'in_progress',
      sessionIds: ['sess-proj', 'sess-appr', 'sess-term']
    })
    const coolMulti = makeTask(21, {
      status: 'in_progress',
      sessionIds: ['sess-proj', 'sess-term']
    })

    const boardHtml = renderToStaticMarkup(
      <TooltipProvider>
        <TaskBoard
          visible={[hotMulti, coolMulti]}
          relations={taskRelations([hotMulti, coolMulti])}
          board={false}
          filter="in_progress"
          progress={new Map()}
          sessionsById={sessionsById}
          onOpenSession={vi.fn()}
          onComplete={vi.fn()}
          onSelect={vi.fn()}
        />
      </TooltipProvider>
    )
    // Strictly 1 pill per row (2 rows -> 2 pills total, never 5 pills).
    expect(boardHtml.match(/class="task-bot-pill"/g)).toHaveLength(2)
    expect(boardHtml).toContain('data-heat="warning"')
    expect(boardHtml).toContain('data-heat="cool"')
    expect(boardHtml).toMatch(/待授权 · 3 个会话|Needs approval · 3 sessions/)
    expect(boardHtml).toMatch(/2 个会话|2 sessions/)

    // Right-hand TaskCenter canvas no longer mounts a duplicate secondary TaskDetail drawer
    expect(taskCenterSource).not.toContain('task-drawer')

    // Plain unassigned tasks hide the competing "Assign Bot" pill even when Bots exist, and surface inline "+ Dependency"
    const plainUnassigned = makeTask(22, { status: 'todo', assigneeBotId: null, sessionIds: [] })
    const plainHtml = renderToStaticMarkup(
      <TooltipProvider>
        <TaskInlineEditCard
          task={plainUnassigned}
          today="2026-12-19"
          assignees={[{ id: 'bot-steward', name: 'Repo Steward' }]}
          candidateBlockers={[{ id: 'dep-1', title: 'Setup DB', status: 'todo' }]}
          onToggleComplete={vi.fn()}
          onSaveFields={vi.fn(async () => true)}
          onCommand={vi.fn()}
          onCollapse={vi.fn()}
        />
      </TooltipProvider>
    )
    expect(plainHtml).not.toMatch(/aria-label="(指派 Bot|Assign Bot)"/)
    expect(plainHtml).toMatch(/aria-label="(前置依赖|Dependencies)"/)

    // Expanded card works cleanly with `assignees={[]}` (Bot plugin disabled): hides Assign Bot, keeps Link Session + sorted list + unlink buttons.
    const expandedHtml = renderToStaticMarkup(
      <TooltipProvider>
        <TaskInlineEditCard
          task={hotMulti}
          today="2026-12-19"
          assignees={[]}
          sessions={sessions}
          sessionsById={sessionsById}
          onToggleComplete={vi.fn()}
          onSaveFields={vi.fn(async () => true)}
          onCommand={vi.fn()}
          onOpenSession={vi.fn()}
          onOpenActivity={vi.fn()}
          onAddSubtask={vi.fn()}
          onDuplicate={vi.fn()}
          onCollapse={vi.fn()}
        />
      </TooltipProvider>
    )
    expect(expandedHtml).toContain('task-session-list')
    expect(expandedHtml).toMatch(/aria-label="(关联会话|Link session)"/)
    expect(expandedHtml).not.toMatch(/aria-label="(指派 Bot|Assign Bot)"/)
    expect(expandedHtml.indexOf('Steward · Release check')).toBeLessThan(
      expandedHtml.indexOf('harbors-api · Auth refactor')
    )
    expect(expandedHtml.match(/class="task-session-item__unlink"/g)).toHaveLength(3)
  })

  it('renders explicit Launch Bot button, launchSafetyMode selector on plain Bot tasks, and send-to-session button only for non-terminal online sessions', () => {
    const botDraft = makeTask(30, {
      status: 'todo',
      assigneeBotId: 'bot-steward',
      launchSafetyMode: 'plan'
    })
    const boardHtml = renderToStaticMarkup(
      <TooltipProvider>
        <TaskBoard
          visible={[botDraft]}
          relations={taskRelations([botDraft])}
          board={false}
          filter="today"
          progress={new Map()}
          botName={() => 'Repo Steward'}
          onStart={vi.fn()}
          onComplete={vi.fn()}
          onSelect={vi.fn()}
        />
      </TooltipProvider>
    )
    expect(boardHtml).toContain('task-row__start--bot')
    expect(boardHtml).toMatch(/启动 Bot|Launch Bot/)

    const expandedHtml = renderToStaticMarkup(
      <TooltipProvider>
        <TaskInlineEditCard
          task={botDraft}
          today="2026-12-20"
          assignees={[{ id: 'bot-steward', name: 'Repo Steward' }]}
          botName={() => 'Repo Steward'}
          onToggleComplete={vi.fn()}
          onSaveFields={vi.fn(async () => true)}
          onCommand={vi.fn()}
          onOpenActivity={vi.fn()}
          onAddSubtask={vi.fn()}
          onDuplicate={vi.fn()}
          onCollapse={vi.fn()}
        />
      </TooltipProvider>
    )
    expect(expandedHtml).toContain('task-inline-card__start')
    expect(expandedHtml).toMatch(/启动权限档位|Launch permission/)
    expect(expandedHtml).toContain('Plan')

    const detailHtml = renderToStaticMarkup(
      <TooltipProvider>
        <TaskDetail
          task={botDraft}
          rows={[botDraft]}
          progress={new Map()}
          assignees={[{ id: 'bot-steward', name: 'Repo Steward' }]}
          botName={() => 'Repo Steward'}
          busy={false}
          error=""
          note=""
          onNoteChange={vi.fn()}
          onViewTask={vi.fn()}
          onEditTask={vi.fn()}
          onCommand={vi.fn()}
        />
      </TooltipProvider>
    )
    expect(detailHtml).toMatch(/启动 Bot|Launch Bot/)
    expect(detailHtml).toMatch(/启动权限|Launch permission/)

    // Linked sessions: only non-terminal online sessions get the explicit send-to-session button
    const sessions: TaskLinkedSessionOption[] = [
      {
        id: 'sess-proj',
        host: '',
        title: 'API Refactor',
        scopeName: 'harbors',
        kind: 'project',
        updatedAtMs: 200,
        mirror: { state: 'idle' }
      },
      {
        id: 'sess-term',
        host: '',
        title: 'Shell',
        scopeName: 'harbors',
        kind: 'terminal',
        updatedAtMs: 100,
        mirror: { state: 'running' }
      }
    ]
    const linkedTask = makeTask(31, {
      status: 'in_progress',
      sessionIds: ['sess-proj', 'sess-term']
    })
    const linkedHtml = renderToStaticMarkup(
      <TooltipProvider>
        <TaskInlineEditCard
          task={linkedTask}
          today="2026-12-20"
          sessions={sessions}
          sessionsById={new Map(sessions.map((s) => [s.id, s]))}
          onToggleComplete={vi.fn()}
          onSaveFields={vi.fn(async () => true)}
          onCommand={vi.fn()}
          onOpenSession={vi.fn()}
          onSendToSession={vi.fn()}
          onOpenActivity={vi.fn()}
          onAddSubtask={vi.fn()}
          onDuplicate={vi.fn()}
          onCollapse={vi.fn()}
        />
      </TooltipProvider>
    )
    // Only 1 send button (for project session, NOT terminal)
    expect(linkedHtml.match(/class="task-session-item__send"/g)).toHaveLength(1)

    // Archived / read-only important tasks still display the "! 重要 / ! Important" priority badge
    const archivedImportant = makeTask(32, { archived: true, priority: 1 })
    const archivedHtml = renderToStaticMarkup(
      <TooltipProvider>
        <TaskInlineEditCard
          task={archivedImportant}
          today="2026-12-20"
          onToggleComplete={vi.fn()}
          onSaveFields={vi.fn(async () => true)}
          onCommand={vi.fn()}
          onCollapse={vi.fn()}
        />
      </TooltipProvider>
    )
    expect(archivedHtml).toMatch(/! 重要|! Important/)
  })

  it('sorts open root tasks across smart, priority, due, and created modes without hiding tasks', () => {
    const today = '2026-12-23'
    const roots = [
      makeTask('old-today', { status: 'todo', priority: 2, planned: '2026-12-23', due: null, created: 100 }),
      makeTask('new-high', { status: 'todo', priority: 0, planned: null, due: null, created: 300 }),
      makeTask('mid-due-tomorrow', { status: 'todo', priority: 1, planned: '2026-12-24', due: null, created: 200 }),
      makeTask('undated-newest', { status: 'todo', priority: 3, planned: null, due: null, created: 400 })
    ]
    const relations = taskRelations(roots)
    const sessionsById = new Map<string, TaskLinkedSessionOption>()
    const attention = descendantAttention(relations.byKey, { sessionsById, locale: 'zh' })
    const baseOpts = { sessionsById, locale: 'zh' as const, attention }

    // Smart: planned today -> urgent priority (<=1) -> upcoming planned -> undated
    expect(sortOpenRootTasks(roots, today, { ...baseOpts, sortMode: 'smart' }).todo.map((t) => t.id)).toEqual([
      'old-today',
      'new-high',
      'mid-due-tomorrow',
      'undated-newest'
    ])

    // Priority: 0 -> 1 -> 2 -> 3
    expect(sortOpenRootTasks(roots, today, { ...baseOpts, sortMode: 'priority' }).todo.map((t) => t.id)).toEqual([
      'new-high',
      'mid-due-tomorrow',
      'old-today',
      'undated-newest'
    ])

    // Due / planned: 2026-12-23 -> 2026-12-24 -> undated (broken by priority)
    expect(sortOpenRootTasks(roots, today, { ...baseOpts, sortMode: 'due' }).todo.map((t) => t.id)).toEqual([
      'old-today',
      'mid-due-tomorrow',
      'new-high',
      'undated-newest'
    ])

    // Created: newest first (400 -> 300 -> 200 -> 100)
    expect(sortOpenRootTasks(roots, today, { ...baseOpts, sortMode: 'created' }).todo.map((t) => t.id)).toEqual([
      'undated-newest',
      'new-high',
      'mid-due-tomorrow',
      'old-today'
    ])
  })
})

describe('Session-authored task notes and rename audit rendering', () => {
  it('renders session:<id> author pill with resolved session label and rename trail in TaskDetail and standalone TaskInlineEditCard', () => {
    const task = makeTask('t-sess', {
      title: 'Refined Task Name',
      sessionIds: ['sess_a'],
      sessionRefs: {
        sess_a: { scopeName: 'Steward', title: 'Audit', kind: 'bot', lastState: 'running' }
      },
      history: [
        { time: 1700000000000, action: 'create', note: '', author: 'user' },
        {
          time: 1700000001000,
          action: 'edit',
          note: '标题：Old Task Name → Refined Task Name',
          author: 'session:sess_a'
        },
        {
          time: 1700000002000,
          action: 'comment',
          note: '已完成根因分析',
          author: 'session:sess_a'
        },
        {
          time: 1700000003000,
          action: 'comment',
          note: '来自已解绑会话的备注',
          author: 'session:sess_removed'
        }
      ]
    })

    const detailHtml = renderToStaticMarkup(
      <TooltipProvider>
        <TaskDetail
          task={task}
          rows={[task]}
          progress={new Map()}
          busy={false}
          error=""
          note=""
          onNoteChange={vi.fn()}
          onViewTask={vi.fn()}
          onCommand={vi.fn()}
        />
      </TooltipProvider>
    )
    const historyHtml = detailHtml.slice(detailHtml.indexOf('task-history'))
    expect(historyHtml).toContain('task-author-pill')
    expect(historyHtml).toContain('data-author-kind="session"')
    expect(historyHtml).toMatch(/会话 · Steward · Audit|Session · Steward · Audit/)
    expect(historyHtml).toContain('标题：Old Task Name → Refined Task Name')
    expect(historyHtml).toContain('已完成根因分析')
    expect(historyHtml).not.toContain('session:sess_a')
    expect(historyHtml).not.toContain('session:sess_removed')

    const inlineHtml = renderToStaticMarkup(
      <TooltipProvider>
        <TaskInlineEditCard
          task={task}
          today="2026-12-24"
          onToggleComplete={vi.fn()}
          onSaveFields={vi.fn(async () => true)}
          onCommand={vi.fn()}
          onCollapse={vi.fn()}
        />
      </TooltipProvider>
    )
    expect(inlineHtml).toContain('task-inline-notes-preview')
    expect(inlineHtml).toContain('已完成根因分析')
    expect(inlineHtml).toContain('来自已解绑会话的备注')
    expect(inlineHtml).toContain('task-author-pill')
  })
})

describe('TaskTree linked session compact display & detail state color alignment', () => {
  it('omits right-side status text in TaskTree session rows while keeping StatusIcon and full hover title, and aligns detail session state colors', () => {
    const sessions: TaskLinkedSessionOption[] = [
      {
        id: 'sess-run',
        host: '',
        title: 'Build pipeline',
        scopeName: 'Steward',
        kind: 'bot',
        updatedAtMs: 400,
        mirror: { state: 'running' }
      },
      {
        id: 'sess-input',
        host: '',
        title: 'Clarify schema',
        scopeName: 'harbors-api',
        kind: 'project',
        updatedAtMs: 300,
        mirror: { state: 'waiting_input' }
      },
      {
        id: 'sess-err',
        host: '',
        title: 'Broken runner',
        scopeName: 'Steward',
        kind: 'bot',
        updatedAtMs: 200,
        mirror: { state: 'error' }
      }
    ]
    const sessionsById = new Map(sessions.map((s) => [s.id, s]))
    const activeTask = makeTask('tree-1', {
      status: 'in_progress',
      title: 'Ship release',
      sessionIds: ['sess-run', 'sess-input', 'sess-err']
    })
    const relations = taskRelations([activeTask])
    const attention = descendantAttention(relations.byKey, { sessionsById, locale: 'zh' })

    const treeHtml = renderToStaticMarkup(
      <TooltipProvider>
        <TaskTree
          allRows={[activeTask]}
          inProgressRoots={[activeTask]}
          upcomingRoots={[]}
          todoRoots={[]}
          closedRoots={[]}
          archivedRoots={[]}
          today="2026-12-24"
          searching={false}
          relations={relations}
          progress={new Map()}
          attention={attention}
          emptyText="Empty"
          sessionsById={sessionsById}
          canChange={() => true}
          onOpen={vi.fn()}
          onComplete={vi.fn()}
          onReopen={vi.fn()}
        />
      </TooltipProvider>
    )

    expect(treeHtml).not.toContain('task-tree__session-state')
    expect(treeHtml.match(/class="task-tree__session"/g)).toHaveLength(3)
    // StatusIcon dot and full hover title remain intact on TaskTree session buttons
    expect(treeHtml).toContain('hb-status-dot--running hb-status-dot--pulse')
    expect(treeHtml).toContain('hb-status-dot--warning hb-status-dot--pulse')
    expect(treeHtml).toContain('hb-status-dot--error')
    expect(treeHtml).toMatch(/title="Steward · Build pipeline · (运行中|Running)"/)
    expect(treeHtml).toMatch(/title="harbors-api · Clarify schema · (待回复|Waiting input)"/)
    expect(treeHtml).toMatch(/title="Steward · Broken runner · (对话异常|Chat error)"/)
    // Session button titles only render session names, not inline status words
    const sessionButtons = treeHtml.split('class="task-tree__session"').slice(1)
    for (const chunk of sessionButtons) {
      const inner = '<button' + chunk.slice(0, chunk.indexOf('</button>'))
      const textOnly = inner.replace(/<[^>]+>/g, '')
      expect(textOnly).not.toMatch(/运行中|Running|待回复|Waiting input|对话异常|Chat error/)
    }

    // Pending-new session placeholder in TaskLinkedSessionsList does not falsely mark data-heat="running"
    const pendingHtml = renderToStaticMarkup(
      <TooltipProvider>
        <TaskLinkedSessionsList
          items={[]}
          sessions={[]}
          linkedIds={[]}
          pendingNewSession={{ kind: 'bot', label: 'Repo Steward', onClear: vi.fn() }}
          editable={true}
        />
      </TooltipProvider>
    )
    expect(pendingHtml).toContain('data-pending-new="true"')
    expect(pendingHtml).not.toContain('data-heat="running"')

    // Verify CSS semantic color alignment in tasks.css
    const css = readFileSync(
      resolve(process.cwd(), 'frontend/feature-task/internal/tasks.css'),
      'utf8'
    )
    expect(css).not.toContain('.task-tree__session-state')
    expect(css).toMatch(/\.task-session-item__state\[data-heat=['"]running['"]\]\s*\{\s*color:\s*var\(--success-fg\);/)
    expect(css).toMatch(
      /\.task-session-item__state\[data-heat=['"]warm['"]\],\s*\.task-session-item__state\[data-heat=['"]warning['"]\]\s*\{\s*color:\s*var\(--warning-fg\);/
    )
    expect(css).toMatch(/\.task-session-item__state\[data-heat=['"]danger['"]\]\s*\{\s*color:\s*var\(--danger-fg\);/)
  })
})
