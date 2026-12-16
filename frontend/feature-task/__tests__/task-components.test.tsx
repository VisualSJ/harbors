import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { BotRecord, TaskDelivery, TaskRecord, WorkspaceInfo } from '@harbor/contracts'
import { TaskBoard } from '../internal/TaskBoard.js'
import { TaskDetail } from '../internal/TaskDetail.js'
import TaskReview from '../internal/TaskReview.js'

const BOTS: readonly BotRecord[] = [
  {
    botId: 'bot_rd',
    name: 'RD Bot',
    purpose: 'Engineering',
    agentKind: 'codex',
    homePath: '/tmp/bot_rd',
    mainSessionId: 'sess_main',
    createdAtMs: 1,
    updatedAtMs: 1
  }
]

const PROJECTS: readonly WorkspaceInfo[] = [
  {
    workspaceId: 'ws_1',
    name: 'harbors',
    path: '/tmp/harbors',
    repoPath: '/tmp/harbors',
    branch: 'main',
    isMainWorktree: true,
    createdAtMs: 1
  }
]

const makeTask = (id: number, overrides: Partial<TaskRecord> = {}): TaskRecord => ({
  id,
  version: 2,
  status: 'todo',
  title: `Task #${id}`,
  description: 'Implement task center v2',
  acceptance: 'All tests pass\nZero hardcoded colors',
  project: 'ws_1',
  bot: 'bot_rd',
  priority: 1,
  tags: ['ui'],
  parent: null,
  depends: [],
  due: null,
  source: '',
  archived: false,
  created: 1700000000000,
  author: 'user',
  runs: [],
  history: [{ time: 1700000000000, action: 'create', note: '', author: 'user' }],
  ...overrides
})

describe('TaskBoard 4-lane layout and attention/phase badges', () => {
  it('renders 4 lanes with unmistakable attention badges and subtle phase badges', () => {
    const visible: TaskRecord[] = [
      makeTask(1, { status: 'todo' }),
      makeTask(2, { status: 'needs_me', attention: 'approval' }),
      makeTask(3, { status: 'needs_me', attention: 'decision', pending: 'Choose color token' }),
      makeTask(4, { status: 'needs_me', attention: 'review', delivery: { summary: 'Ready' } }),
      makeTask(5, {
        status: 'needs_me',
        attention: 'failed',
        runs: [{ kind: 'work', bot: 'bot_rd', start: 1, end: 2, error: 'Build failed' }]
      }),
      makeTask(21, { status: 'needs_me', attention: 'failed', attentionSummary: 'Compact error' }),
      makeTask(22, { status: 'needs_me', attention: 'review', attentionSummary: 'Compact review' }),
      makeTask(6, { status: 'in_progress', phase: 'queued' }),
      makeTask(7, { status: 'in_progress', phase: 'running' }),
      makeTask(8, { status: 'in_progress', phase: 'tracking' }),
      makeTask(9, { status: 'in_progress', phase: 'discussing', discussion: 'Talking' }),
      makeTask(10, { status: 'done' })
    ]

    const html = renderToStaticMarkup(
      <TaskBoard
        visible={visible}
        board={true}
        filter=""
        progress={new Map()}
        bots={BOTS}
        projects={PROJECTS}
        onSelect={vi.fn()}
      />
    )

    expect(html).not.toContain('data-lane="review"')
    expect(html.indexOf('data-attention="review"')).toBeLessThan(html.indexOf('data-lane="todo"'))
    expect(html).toContain('data-lane="todo"')
    expect(html).toContain('data-lane="needs_me"')
    expect(html).toContain('data-lane="in_progress"')
    expect(html).toContain('data-lane="closed"')

    for (const attention of ['approval', 'decision', 'review', 'failed']) {
      expect(html).toContain(`data-attention="${attention}"`)
    }
    for (const phase of ['queued', 'running', 'tracking', 'discussing']) {
      expect(html).toContain(`data-phase="${phase}"`)
    }
    expect(html).toContain('Choose color token')
    expect(html).toContain('Build failed')
    expect(html).toContain('Compact error')
    expect(html).toContain('Compact review')
  })
})

describe('TaskDetail pinned top Needs Me action banners', () => {
  function renderDetail(task: TaskRecord, bots = BOTS) {
    return renderToStaticMarkup(
      <TaskDetail
        task={task}
        rows={[task]}
        progress={new Map()}
        bots={bots}
        projects={PROJECTS}
        sessions={[]}
        active={true}
        busy={false}
        error=""
        note=""
        onNoteChange={vi.fn()}
        onViewTask={vi.fn()}
        onEditTask={vi.fn()}
        onOpenSchedule={vi.fn()}
        onOpenSession={vi.fn()}
        onCommand={vi.fn()}
      />
    )
  }

  it('separates manual ownership from execution and preserves direct completion', () => {
    const initial = renderDetail(makeTask(3, { bot: '' }), [])
    expect(initial).toMatch(/领取任务|Take task/)
    expect(initial).toMatch(/直接完成|Mark done/)
    expect(initial).toMatch(/交付说明或评论|Delivery summary or comment/)
    const claimed = renderDetail(makeTask(3, { bot: '', status: 'in_progress', phase: 'tracking',
      history: [{ action: 'take', author: 'user', note: '', time: 1 }] }), [])
    expect(claimed).toMatch(/已人工领取|Claimed manually/)
    expect(claimed).toMatch(/提交验收|Submit for review/)
    expect(claimed).not.toMatch(/领取任务|Take task/)
    expect(renderDetail(makeTask(4))).toMatch(/未分配|Unassigned/)
  })

  it('separates current progress from past runs and resolves activity on the task host', () => {
    const bot = '@' + 'a'.repeat(64) + '/bot_rd'
    const url = 'https://meego.larkoffice.com/ictoc/issue/detail/123?from=board'
    const html = renderDetail(makeTask(1, {
      bot, status: 'in_progress', phase: 'tracking', description: url,
      runs: [
        { kind: 'work', start: 1, end: 2, bot, result: 'Old run' },
        { kind: 'work', start: 3, end: 4, bot, result: '**Current** with `code`' }
      ],
      history: [
        { action: 'session', time: 2, author: 'bot_rd', note: 'session_1' },
        { action: 'progress', time: 4, author: 'bot_rd', note: 'execution-only' }
      ]
    }), [...BOTS, { ...BOTS[0]!, botId: bot, name: 'Mini-Codex' }])
    expect(html).toContain('href="' + url + '"')
    expect(html).toContain('Meego · #123')
    expect(html).toMatch(/task-latest.*<strong>Current<\/strong>.*<code.*code<\/code>.*task-criteria/s)
    expect(html).toMatch(/task-runs.*aria-expanded="false".* · 1/s)
    expect(html).not.toContain('Old run')
    expect(html).not.toContain('execution-only')
    expect(html).toMatch(/task-event.*<strong>Mini-Codex<\/strong>/s)
  })

  it('keeps long Worker failure IDs in a closed disclosure', () => {
    const id = 'dispatch_' + 'a'.repeat(64)
    const html = renderDetail(makeTask(9, { workerRuns: [{
      worker: 'w', title: 'Long title', latest: id, status: 'failed', blocked: true, count: 1, failures: [id]
    }] }))
    expect(html).toMatch(/task-worker.*Long title.*aria-expanded="false".*1 (次失败待核对|unresolved failures)/s)
    expect(html).not.toContain('<code>' + id + '</code>')
  })

  it('keeps non-Codex review and queue notices inside the task body', () => {
    const review = renderDetail(makeTask(8, {status:'needs_me', attention:'review', delivery:{summary:'Ready'}}),
      [{ ...BOTS[0]!, agentKind: 'antigravity' }])
    expect(review).toMatch(/task-writing.*task-needs-banner.*task-environment-note.*antigravity/s)
    expect(review).toMatch(/交付已提交|Delivery submitted/)
    const queued = renderDetail(makeTask(9, {
      status:'in_progress', phase:'queued', continuation:{reason:'reject', session:'s'}, waitReason:'blocked',
      history:[{time:1, action:'reject', note:'Revise proposal', author:'user'}]
    }))
    expect(queued).toMatch(/task-writing.*blocked.*Revise proposal/s)
    expect(queued).not.toMatch(/交给 Bot|>Start</)
  })

  it('distinguishes queued revision, sending and unverified outcomes', () => {
    expect(renderDetail(makeTask(3,{status:'in_progress',phase:'queued',continuation:{reason:'reject',session:'s'},
      waitReason:'waiting for owner'}))).toContain('waiting for owner')
    expect(renderDetail(makeTask(4,{status:'in_progress',phase:'running',sending:true}))).toMatch(/发送中|Sending/)
    expect(renderDetail(makeTask(5,{status:'needs_me',attention:'failed',uncertain:true,
      runs:[{kind:'work',start:1,end:2,bot:'bot_rd',uncertain:true}]}))).toMatch(/继续执行|Continue/)
  })

  it('shows linked worker runs and marks blockers even if the project is not open',()=>{
    const html=renderDetail(makeTask(9,{workerRuns:[{worker:'w',title:'Regression review',latest:'dispatch_12',
      status:'uncertain',blocked:true,count:3}]}))
    expect(html).toContain('Regression review')
    expect(html).toContain('dispatch_12')
    expect(html).toContain('⚠')
  })

  it('shows the reviewable proposal and planned steps with separate approval and revision controls', () => {
    const html = renderDetail(makeTask(10, {
      status: 'needs_me', attention: 'decision', checkpoint: true,
      pending: 'New proposal', linked: ['sess_1'], stage: 'UI',
      steps: [{ title: 'Product', review: true, approved: true }, { title: 'UI', review: true }, { title: 'Implement' }],
      history: [{ time: 2, action: 'question', note: 'New proposal', author: 'bot_rd', session: 'sess_1' }]
    }))
    expect(html).toContain('aria-current="step"')
    expect(html).toContain('New proposal')
    expect(html).toContain('Implement')
    expect(html).toMatch(/提出修改意见|Request changes/)
    expect(html).toMatch(/通过并继续|Approve &amp; continue/)
  })

  it('renders inline TaskDecisionPanel banner for attention=decision', () => {
    const task = makeTask(11, {
      status: 'needs_me',
      attention: 'decision',
      pending: 'Choose navigation layout',
      linked: ['sess_1'],
      openDecisions: [{ id: 'D1', revision: 1, event: 1, index: 0 }],
      history: [
        { time: 1, action: 'create', note: '', author: 'user' },
        {
          time: 2,
          action: 'question',
          note: 'Choose navigation layout',
          author: 'bot_rd',
          session: 'sess_1',
          choices: [{ question: 'Nav style?', options: ['Tabs', 'Sidebar'], reason: 'Faster scan' }]
        }
      ]
    })
    const html = renderDetail(task)
    expect(html).toContain('task-needs-banner')
    expect(html).toContain('data-attention="decision"')
    expect(html).toContain('task-decision')
    expect(html).toContain('Nav style?')
    expect(html).toContain('Tabs')
    expect(html).toContain('Sidebar')
    expect(html).not.toContain('checked=""')
    for (const phase of ['processing', 'discussing'] as const) {
      const panel = renderDetail({ ...task, status: 'in_progress', attention: undefined, phase,
        discussion: task.pending, pending: undefined })
      if (phase === 'processing') {
        expect(panel).toMatch(/正在处理你的回复|processing your reply/)
        expect(panel).not.toMatch(/Nav style|等待原会话|确认方案并继续|type="radio"/)
      } else {
        expect(panel).toContain('D1@1')
        expect(panel).toContain('Nav style?')
        expect(panel).toMatch(/其他|Other/)
        expect(panel).toMatch(/继续讨论|Discuss/)
      }
    }
  })

  it('renders inline review banner for attention=review', () => {
    const task = makeTask(12, {
      status: 'needs_me',
      attention: 'review',
      deliveryVersion: 2,
      delivery: {
        summary: 'Implemented unified inbox',
        reviewGuide: ['Verify 4-lane board'],
        limitations: ['Desktop tested']
      }
    })
    const html = renderDetail(task)
    expect(html).toContain('task-needs-banner')
    expect(html).toContain('data-attention="review"')
    expect(html).toContain('task-needs-banner__review')
    // Bottom comment bar must not duplicate the "Request changes" button owned by TaskReview
    const commentBar = html.slice(html.indexOf('class="task-comment"'))
    expect(commentBar).not.toMatch(/打回修改|Request changes/)
  })

  it('renders one-click approval banner for attention=approval', () => {
    const task = makeTask(13, {
      status: 'needs_me',
      attention: 'approval',
      runs: [{ kind: 'work', bot: 'bot_rd', start: 1, session: 'sess_wait' }]
    })
    const html = renderDetail(task)
    expect(html).toContain('task-needs-banner')
    expect(html).toContain('data-attention="approval"')
    expect(html).toMatch(/前往对话处理审批|Open conversation to approve/)
  })

  it('keeps planning failures distinct from execution retries', () => {
    const task = makeTask(16, {
      status: 'needs_me', attention: 'failed',
      runs: [{kind: 'plan', bot: 'bot_rd', start: 1, end: 2, error: 'Invalid plan'}]
    })
    expect(renderDetail(task)).toMatch(/重试拆分|Retry planning/)
  })

  it('renders error and retry/chat/edit actions for attention=failed', () => {
    const task = makeTask(14, {
      status: 'needs_me',
      attention: 'failed',
      runs: [
        {
          kind: 'work',
          bot: 'bot_rd',
          start: 1,
          end: 2,
          session: 'sess_fail',
          error: 'Executor exited unexpectedly'
        }
      ]
    })
    const html = renderDetail(task)
    expect(html).toContain('task-needs-banner')
    expect(html).toContain('data-attention="failed"')
    expect(html).toContain('Executor exited unexpectedly')
    expect(html).toMatch(/重试|Retry/)
    expect(html).toMatch(/查看对话|Open conversation/)
    expect(html).not.toMatch(/编辑任务|Edit task/)
  })

  it('renders failed decision resume error exactly once (no duplicate alert)', () => {
    const errText = '续跑发送失败，请核对原会话后重试。Error: offline'
    const task = makeTask(15, {
      status: 'needs_me',
      attention: 'failed',
      pending: 'Where to deploy?',
      linked: ['sess_ask'],
      runs: [
        {
          kind: 'work',
          bot: 'bot_rd',
          start: 1,
          end: 2,
          session: 'sess_ask',
          error: errText
        }
      ],
      history: [
        { time: 1, action: 'create', note: '', author: 'user' },
        { time: 2, action: 'question', note: 'Where to deploy?', author: 'bot_rd', session: 'sess_ask' }
      ]
    })
    const html = renderDetail(task)
    expect(html).toContain('task-decision')
    const bannerStart = html.indexOf('class="task-needs-banner"')
    const bannerEnd = html.indexOf('</section>', html.indexOf('class="task-decision"'))
    const bannerHtml = html.slice(bannerStart, bannerEnd)
    expect(bannerHtml.split(errText).length - 1).toBe(1)
  })
})

describe('TaskReview unified TaskDelivery rendering', () => {
  it('allows rejecting missing material without allowing acceptance or acting on archived tasks', () => {
    const review = (archived: boolean) => renderToStaticMarkup(
      <TaskReview task={makeTask(17, {status: 'needs_me', attention: 'review', archived})}
        active busy={false} approve={vi.fn()} reject={vi.fn()} initialDelivery={null} />
    )
    const html = review(false)
    expect(html).toMatch(/>打回修改<|>Request changes</)
    expect(html).not.toMatch(/验收通过|>Accept/)
    expect(review(true)).not.toContain('<button')
  })

  it('renders summary, reviewGuide, limitations, commit, criteria and accept/reject controls', () => {
    const delivery: TaskDelivery = {
      summary: 'Completed v2 task center redesign',
      reviewGuide: ['Switch between list and board views', 'Inspect all 4 Needs Me banners'],
      limitations: ['Mobile portrait polish deferred'],
      commit: 'a'.repeat(40),
      change: {base: 'b'.repeat(40), target: 'integration/0.0.2'},
      criteria: 'Zero hardcoded colors\nAll tests green'
    }
    const task = makeTask(20, {
      status: 'needs_me',
      attention: 'review',
      delivery,
      deliveryVersion: 3
    })

    const html = renderToStaticMarkup(
      <TaskReview
        task={task}
        busy={false}
        active={true}
        approve={vi.fn()}
        reject={vi.fn()}
        initialDelivery={delivery}
      />
    )

    expect(html).toContain('Completed v2 task center redesign')
    expect(html).toContain('Switch between list and board views')
    expect(html).toContain('Mobile portrait polish deferred')
    expect(html).toContain('aaaaaaaaaaaa')
    expect(html).toContain('Zero hardcoded colors')
    expect(html).toMatch(/>验收通过<|>Accept</)
    expect(html).toMatch(/验收并合入 integration|Accept and merge into integration/)
    const preview = renderToStaticMarkup(
      <TaskReview task={task} active busy={false} approve={vi.fn()}
        initialDelivery={{...delivery, change: {...delivery.change!, reviewOnly: true}}} />
    )
    expect(preview).not.toMatch(/验收并合入|Accept and merge/)
    expect(html).toMatch(/打回修改|Request changes/)
  })
})
