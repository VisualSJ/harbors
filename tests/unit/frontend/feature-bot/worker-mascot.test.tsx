// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '../../../../frontend/design-system/index.js'
import {
  WorkerMascotPerch,
  classifyWorkerItem,
  sortWorkersForPopover,
  type WorkerMascotItem
} from '../../../../frontend/feature-bot/internal/BotManagedPopover.js'

let root: Root
let hostEl: HTMLDivElement

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  hostEl = document.body.appendChild(document.createElement('div'))
  root = createRoot(hostEl)
})

afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

function makeWorker(
  id: string,
  overrides: Partial<WorkerMascotItem> = {}
): WorkerMascotItem {
  return {
    sessionId: id,
    title: `Worker ${id}`,
    status: 'dormant',
    dispatchStatus: 'completed',
    pendingApprovalCount: 0,
    updatedAtMs: 1_000,
    scopeKind: 'project',
    scopeLabel: 'harbors',
    agentKind: 'antigravity',
    relativeTime: '2m',
    ...overrides
  }
}

describe('WorkerMascotPerch 4 visual states & floating Worker list popover', () => {
  it('renders nothing when a normal session has 0 workers and is not a child worker', () => {
    act(() => {
      root.render(
        <TooltipProvider>
          <WorkerMascotPerch
            workers={[]}
            currentSessionId="sess-main"
            onOpenSession={() => {}}
          />
        </TooltipProvider>
      )
    })
    expect(document.querySelector('.hb-worker-perch')).toBeNull()
  })

  it('transitions accurately across ① idle, ② running, ③ warning/error, and ④ inside-child states', () => {
    // ① Idle state: all completed -> state="idle", bubble shows total count "3"
    const idleWorkers = [
      makeWorker('w1', { updatedAtMs: 100 }),
      makeWorker('w2', { updatedAtMs: 200 }),
      makeWorker('w3', { updatedAtMs: 300 })
    ]
    act(() => {
      root.render(
        <TooltipProvider>
          <WorkerMascotPerch
            workers={idleWorkers}
            currentSessionId="parent-1"
            onOpenSession={() => {}}
          />
        </TooltipProvider>
      )
    })
    let perch = document.querySelector<HTMLButtonElement>('.hb-worker-perch')!
    expect(perch.dataset.mascotState).toBe('idle')
    expect(perch.textContent).toBe('3')
    expect(perch.querySelector('.hb-worker-mascot__spinner')).toBeNull()

    // ② Running state: >=1 running, 0 attention -> state="running", spinner + "1 running"
    const runningWorkers = [
      ...idleWorkers,
      makeWorker('w-run', { status: 'running', dispatchStatus: 'running', updatedAtMs: 400 })
    ]
    act(() => {
      root.render(
        <TooltipProvider>
          <WorkerMascotPerch
            workers={runningWorkers}
            currentSessionId="parent-1"
            onOpenSession={() => {}}
          />
        </TooltipProvider>
      )
    })
    perch = document.querySelector<HTMLButtonElement>('.hb-worker-perch')!
    expect(perch.dataset.mascotState).toBe('running')
    expect(perch.querySelector('.hb-worker-mascot__spinner')).not.toBeNull()
    expect(perch.textContent).toMatch(/1 running|1 运行中/)

    // ③ Warning state (highest priority over running): pendingApprovalCount > 0 -> state="warning"
    const warningWorkers = [
      ...runningWorkers,
      makeWorker('w-warn', {
        status: 'waiting_approval',
        pendingApprovalCount: 2,
        updatedAtMs: 500
      })
    ]
    act(() => {
      root.render(
        <TooltipProvider>
          <WorkerMascotPerch
            workers={warningWorkers}
            currentSessionId="parent-1"
            onOpenSession={() => {}}
          />
        </TooltipProvider>
      )
    })
    perch = document.querySelector<HTMLButtonElement>('.hb-worker-perch')!
    expect(perch.dataset.mascotState).toBe('warning')
    expect(perch.textContent).toMatch(/! 2 approval|! 2 待授权/)

    // ④ Inside child Worker state: shows position "1 / 3" when no other sibling needs urgent attention
    act(() => {
      root.render(
        <TooltipProvider>
          <WorkerMascotPerch
            workers={idleWorkers}
            currentSessionId="w3"
            isInsideChildWorker
            parentSession={{ sessionId: 'parent-1', title: 'Main Discussion' }}
            onOpenSession={() => {}}
          />
        </TooltipProvider>
      )
    })
    perch = document.querySelector<HTMLButtonElement>('.hb-worker-perch')!
    expect(perch.dataset.mascotState).toBe('child')
    expect(perch.textContent).toBe('1 / 3')

    // Inside child Worker when ANOTHER sibling needs approval -> escalates to warning!
    act(() => {
      root.render(
        <TooltipProvider>
          <WorkerMascotPerch
            workers={warningWorkers}
            currentSessionId="w-run"
            isInsideChildWorker
            parentSession={{ sessionId: 'parent-1', title: 'Main Discussion' }}
            onOpenSession={() => {}}
          />
        </TooltipProvider>
      )
    })
    perch = document.querySelector<HTMLButtonElement>('.hb-worker-perch')!
    expect(perch.dataset.mascotState).toBe('warning')
    expect(perch.textContent).toMatch(/! 2 approval|! 2 待授权/)
  })

  it('sorts popover strictly (attention -> running -> done), folds >4 completed items to 3 with expand toggle, and navigates to workers or parent chat', () => {
    const onOpenSession = vi.fn()
    const workers: WorkerMascotItem[] = [
      makeWorker('done-1', { title: 'Done #1', updatedAtMs: 100 }),
      makeWorker('done-2', { title: 'Done #2', updatedAtMs: 200 }),
      makeWorker('done-3', { title: 'Done #3', updatedAtMs: 300 }),
      makeWorker('done-4', { title: 'Done #4', updatedAtMs: 400 }),
      makeWorker('done-5', { title: 'Done #5', updatedAtMs: 500 }),
      makeWorker('run-cross', {
        title: 'Cross-host 1-hop QA',
        status: 'running',
        dispatchStatus: 'running',
        scopeKind: 'bot',
        scopeLabel: 'QA 测试 · Mac-mini',
        agentKind: 'codex',
        relativeTime: '1m',
        updatedAtMs: 600
      }),
      makeWorker('warn-fe', {
        title: 'Frontend scroll lock',
        status: 'waiting_approval',
        pendingApprovalCount: 1,
        scopeKind: 'project',
        scopeLabel: 'harbors',
        agentKind: 'antigravity',
        relativeTime: 'now',
        updatedAtMs: 550
      })
    ]

    const sortedIds = sortWorkersForPopover(workers).map((e) => e.item.sessionId)
    expect(sortedIds).toEqual([
      'warn-fe',
      'run-cross',
      'done-5',
      'done-4',
      'done-3',
      'done-2',
      'done-1'
    ])

    act(() => {
      root.render(
        <TooltipProvider>
          <WorkerMascotPerch
            workers={workers}
            currentSessionId="run-cross"
            isInsideChildWorker
            parentSession={{ sessionId: 'parent-main', title: 'Harbors 优化讨论' }}
            onOpenSession={onOpenSession}
          />
        </TooltipProvider>
      )
    })

    const perch = document.querySelector<HTMLButtonElement>('.hb-worker-perch')!
    const eyesBefore = [...perch.querySelectorAll('circle.hb-worker-mascot__eye')].map((c) =>
      c.getAttribute('cy')
    )

    // Click mascot to open popover
    act(() => {
      perch.click()
    })

    // Eyes look up toward the open popover (cy=14.2)
    const eyesOpen = [...perch.querySelectorAll('circle.hb-worker-mascot__eye')].map((c) =>
      c.getAttribute('cy')
    )
    expect(eyesOpen).toEqual(['14.2', '14.2'])
    expect(Number(eyesOpen[0])).toBeLessThan(Number(eyesBefore[0]))

    const popover = document.querySelector('.hb-worker-popover')!
    expect(popover).not.toBeNull()

    // Top return-to-parent shortcut bar is rendered when inside child worker
    const parentBar = popover.querySelector<HTMLButtonElement>('.hb-worker-popover__parent-bar')!
    expect(parentBar.textContent).toContain('Harbors 优化讨论')

    // 5 completed items (> 4 threshold) -> only 3 completed visible initially (total visible = 2 active + 3 completed = 5)
    let items = [...popover.querySelectorAll<HTMLButtonElement>('.hb-worker-popover__item')]
    expect(items).toHaveLength(5)
    expect(items[0]!.textContent).toContain('Frontend scroll lock')
    expect(items[0]!.textContent).toMatch(/Approval 1|待授权 1/)
    expect(items[0]!.textContent).toContain('harbors')
    expect(items[0]!.textContent).toContain('AGY')
    expect(items[0]!.querySelector('.hb-worker-popover__dot--warn.hb-worker-popover__dot--pulse')).not.toBeNull()
    // Dormant completed worker uses muted gray dot
    expect(items[2]!.querySelector('.hb-worker-popover__dot--muted')).not.toBeNull()

    expect(items[1]!.textContent).toContain('Cross-host 1-hop QA')
    expect(items[1]!.textContent).toMatch(/Current|当前/)
    expect(items[1]!.textContent).toContain('QA 测试 · Mac-mini')
    expect(items[1]!.textContent).toContain('Codex')

    expect(popover.textContent).toContain('Done #5')
    expect(popover.textContent).toContain('Done #3')
    expect(popover.textContent).not.toContain('Done #2')
    expect(popover.textContent).not.toContain('Done #1')

    // Expand older 2 completed delegations in place
    const moreBtn = popover.querySelector<HTMLButtonElement>('.hb-worker-popover__more')!
    expect(moreBtn.textContent).toContain('2')
    act(() => {
      moreBtn.click()
    })
    items = [...popover.querySelectorAll<HTMLButtonElement>('.hb-worker-popover__item')]
    expect(items).toHaveLength(7)
    expect(popover.textContent).toContain('Done #1')

    // Click parent bar -> navigates back to parent session and closes popover
    act(() => {
      parentBar.click()
    })
    expect(onOpenSession).toHaveBeenCalledWith('parent-main')
  })

  it('prioritizes live running status over historical failed dispatchStatus while keeping error status as failed', () => {
    const recovering = makeWorker('w-recovering', {
      status: 'running',
      dispatchStatus: 'failed',
      updatedAtMs: 900
    })
    expect(classifyWorkerItem(recovering)).toEqual({
      item: recovering,
      tier: 'running',
      attentionKind: null,
      approvalCount: 0
    })

    const stillBroken = makeWorker('w-error', {
      status: 'error',
      dispatchStatus: 'failed',
      updatedAtMs: 950
    })
    expect(classifyWorkerItem(stillBroken)).toEqual({
      item: stillBroken,
      tier: 'attention',
      attentionKind: 'failed',
      approvalCount: 0
    })

    act(() => {
      root.render(
        <TooltipProvider>
          <WorkerMascotPerch
            workers={[recovering]}
            currentSessionId="parent-main"
            onOpenSession={() => {}}
          />
        </TooltipProvider>
      )
    })
    const perch = document.querySelector<HTMLButtonElement>('.hb-worker-perch')!
    expect(perch.dataset.mascotState).toBe('running')
    expect(perch.textContent).toMatch(/1 running|1 运行中/)
  })

  it('isolates head-lift SVG group from stationary paws and bubble with generous unclipped halo headroom', () => {
    act(() => {
      root.render(
        <TooltipProvider>
          <WorkerMascotPerch
            workers={[
              makeWorker('w-err-1', { status: 'error', dispatchStatus: 'failed' }),
              makeWorker('w-err-2', { status: 'dormant', dispatchStatus: 'failed' })
            ]}
            currentSessionId="parent-main"
            onOpenSession={() => {}}
          />
        </TooltipProvider>
      )
    })

    const perch = document.querySelector<HTMLButtonElement>('.hb-worker-perch')!
    expect(perch.dataset.mascotState).toBe('error')

    const svg = perch.querySelector<SVGSVGElement>('svg.hb-worker-mascot__svg')!
    const [minX, minY, width, height] = (svg.getAttribute('viewBox') ?? '')
      .split(/\s+/)
      .map(Number)
    expect(minX).toBeLessThanOrEqual(-12)
    expect(minY).toBeLessThanOrEqual(-18)
    expect(width).toBeGreaterThanOrEqual(64)
    expect(height).toBeGreaterThanOrEqual(50)

    const headGroup = svg.querySelector<SVGGElement>('g.hb-worker-mascot__head-group')!
    const pawsGroup = svg.querySelector<SVGGElement>('g.hb-worker-mascot__paws')!
    const bubble = perch.querySelector<HTMLElement>('.hb-worker-mascot__bubble')!
    expect(headGroup).not.toBeNull()
    expect(pawsGroup).not.toBeNull()
    expect(headGroup.contains(pawsGroup)).toBe(false)
    expect(headGroup.contains(bubble)).toBe(false)
    expect(headGroup.querySelector('.hb-worker-mascot__antenna-halo')).not.toBeNull()
    expect(headGroup.querySelector('.hb-worker-mascot__antenna-tip')).not.toBeNull()
    expect(headGroup.querySelectorAll('.hb-worker-mascot__ear')).toHaveLength(2)
    expect(headGroup.querySelectorAll('.hb-worker-mascot__eye')).toHaveLength(2)
    expect(pawsGroup.querySelectorAll('.hb-worker-mascot__paw')).toHaveLength(2)

    // Head shell extends below y=23 border skirt so lifting -2.5px leaves zero gap above paws/border
    const headPath = headGroup.querySelector('path.hb-worker-mascot__head')?.getAttribute('d') ?? ''
    expect(headPath).toContain('V26.2H8')
    const clipRect = svg.querySelector('clipPath rect')!
    expect(Number(clipRect.getAttribute('y'))).toBeLessThanOrEqual(-18)
    expect(
      Number(clipRect.getAttribute('y')) + Number(clipRect.getAttribute('height'))
    ).toBeCloseTo(23.8, 1)

    const botCss = readFileSync(
      resolve(process.cwd(), 'frontend/feature-bot/internal/bot.css'),
      'utf8'
    )
    const chatCss = readFileSync(
      resolve(process.cwd(), 'frontend/feature-agent-chat/internal/agent-chat.css'),
      'utf8'
    )
    // Hover rule on .hb-worker-perch itself must not translate the whole button/bubble/paws
    const perchHoverBlock = botCss.match(
      /\.hb-worker-perch:hover,\s*\.hb-worker-perch:focus-visible,\s*\.hb-worker-perch--open,\s*\.hb-worker-perch\[data-state='open'\]\s*\{([^}]*)\}/
    )?.[1]
    expect(perchHoverBlock).toBeDefined()
    expect(perchHoverBlock).not.toContain('transform:')
    // Drop-shadow sits on .hb-worker-mascot__svg (decoupled from bubble backdrop-filter), and head-group lifts
    expect(botCss).toMatch(/\.hb-worker-perch--error\s+\.hb-worker-mascot__svg\s*\{[^}]*drop-shadow/)
    expect(botCss).toMatch(
      /\.hb-worker-perch:hover\s+\.hb-worker-mascot__head-group[\s\S]*?\{[^}]*translateY\(-2\.5px\)/
    )
    expect(chatCss).toMatch(/\.hb-chat__dock\s*\{[^}]*z-index:\s*2;[^}]*overflow:\s*visible;/)
  })

  it('renders custom ScopeIcon in WorkerMascotPerch secondary scope row when scopeIcon/scopeSeed is provided and falls back cleanly otherwise', () => {
    const workers: WorkerMascotItem[] = [
      makeWorker('custom-bot', {
        title: 'Rocket Bot Worker',
        scopeKind: 'bot',
        scopeLabel: 'RocketBot',
        scopeIcon: 'rocket',
        scopeSeed: 'RocketBot'
      }),
      makeWorker('fallback-proj', {
        title: 'Fallback Project Worker',
        scopeKind: 'project',
        scopeLabel: 'Unavailable'
      })
    ]

    act(() => {
      root.render(
        <TooltipProvider>
          <WorkerMascotPerch
            workers={workers}
            currentSessionId="parent-1"
            onOpenSession={() => {}}
          />
        </TooltipProvider>
      )
    })

    act(() => {
      document.querySelector<HTMLButtonElement>('.hb-worker-perch')!.click()
    })
    const popover = document.querySelector('.hb-worker-popover')!
    expect(popover.querySelector('.lucide-rocket')).not.toBeNull()
    expect(popover.querySelector('.lucide-folder')).not.toBeNull()
  })
})
