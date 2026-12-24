// @vitest-environment happy-dom
import type { BotRecord, WorkspaceInfo } from '@harbor/contracts'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '../../../../frontend/design-system/index.js'
import { BotRow } from '../../../../frontend/feature-bot/internal/BotRow.js'
import { ProjectRow } from '../../../../frontend/app-shell/internal/ProjectTree.js'
import { ScopeRail } from '../../../../frontend/app-shell/internal/ScopeRail.js'

const mount = () => createRoot(document.body.appendChild(document.createElement('div')))
let root: ReturnType<typeof mount>

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  root = mount()
})

afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

const bots: BotRecord[] = [
  {
    botId: 'bot-1',
    name: 'Very Long Architecture Bot Name',
    purpose: 'Arch',
    icon: 'compass',
    agentKind: 'codex',
    homePath: '/bots/1',
    createdAtMs: 1,
    updatedAtMs: 1
  }
]

const workspaces: WorkspaceInfo[] = [
  {
    workspaceId: 'ws-1',
    repoPath: '/repos/harbors',
    path: '/repos/harbors',
    name: 'Super Long Project Workspace Name',
    branch: 'main',
    isMainWorktree: true,
    icon: 'git-branch',
    createdAtMs: 1
  }
]

describe('ScopeRail and clickable scope row icons', () => {
  it('renders unified ~54px minimal rail without object text labels or add buttons', () => {
    const onExpandSidebar = vi.fn()
    const onSearch = vi.fn()
    const onSelectBot = vi.fn()
    const onSelectWorkspace = vi.fn()
    const onOpenSettings = vi.fn()

    act(() => {
      root.render(
        <TooltipProvider>
          <ScopeRail
            bots={bots}
            showBots
            workspaces={workspaces}
            activePageActive={false}
            activeBotId="bot-1"
            activeWorkspaceId={null}
            getBotStatus={() => ({ pending: true })}
            getWorkspaceStatus={() => ({ running: true })}
            pluginEntries={<button type="button" data-task-entry="true">3</button>}
            onExpandSidebar={onExpandSidebar}
            onSearch={onSearch}
            onSelectBot={onSelectBot}
            onSelectWorkspace={onSelectWorkspace}
            onOpenSettings={onOpenSettings}
          />
        </TooltipProvider>
      )
    })

    const rail = document.querySelector('.hb-scope-rail')!
    expect(rail).not.toBeNull()
    expect(rail.querySelector('.hb-rail-btn__label')).toBeNull()
    expect(rail.querySelector('.hb-rail-btn--add')).toBeNull()
    expect(rail.textContent).not.toContain('Very Long')
    expect(rail.textContent).not.toContain('Super Long')

    const headings = [...rail.querySelectorAll('.hb-rail-heading')].map((el) => el.textContent)
    expect(headings).toHaveLength(2)
    expect(headings[0]).toBe('Bots')
    expect(headings[1]).toMatch(/Projects|项目/)

    expect(rail.querySelector('[data-task-entry="true"]')).not.toBeNull()
    expect(rail.querySelector('[data-tone="warning"]')).not.toBeNull()
    expect(rail.querySelector('[data-tone="running"]')).not.toBeNull()

    const botBtn = rail.querySelector<HTMLButtonElement>('button[aria-label="Very Long Architecture Bot Name"]')!
    const wsBtn = rail.querySelector<HTMLButtonElement>('button[aria-label="Super Long Project Workspace Name"]')!
    expect(botBtn.getAttribute('aria-current')).toBe('true')
    act(() => botBtn.click())
    expect(onSelectBot).toHaveBeenCalledWith('bot-1', true)
    act(() => wsBtn.click())
    expect(onSelectWorkspace).toHaveBeenCalledWith('ws-1', false)

    const topButtons = rail.querySelectorAll<HTMLButtonElement>('.hb-scope-rail__top > button')
    expect(topButtons[0]!.classList.contains('hb-rail-brand-btn')).toBe(true)
    expect(topButtons[0]!.getAttribute('aria-label')).toContain('Harbors')
    expect(topButtons[0]!.querySelector('.hb-rail-brand-btn__logo svg')).not.toBeNull()
    expect(topButtons[0]!.querySelector('.hb-rail-brand-btn__expand svg')).not.toBeNull()
    expect(topButtons[0]!.querySelector('.hb-rail-brand-btn__touch-hint svg')).not.toBeNull()
    act(() => topButtons[0]!.click())
    act(() => topButtons[1]!.click())
    expect(onExpandSidebar).toHaveBeenCalledTimes(1)
    expect(onSearch).toHaveBeenCalledTimes(1)

    const footerBtn = rail.querySelector<HTMLButtonElement>('.hb-rail-footer button')!
    act(() => footerBtn.click())
    expect(onOpenSettings).toHaveBeenCalledTimes(1)
  })

  it('keeps row icon trigger as a sibling button and avoids selecting the row on icon click', () => {
    const onSelectBot = vi.fn()
    const onSelectProject = vi.fn()
    const onChangeBotIcon = vi.fn()
    const onChangeProjectIcon = vi.fn()

    act(() => {
      root.render(
        <TooltipProvider>
          <BotRow
            name="AlphaBot"
            icon="sparkles"
            active={false}
            subtitle="1 chat"
            onChangeIcon={onChangeBotIcon}
            onSelect={onSelectBot}
            items={[]}
          />
          <ProjectRow
            name="Harbors"
            icon="code"
            active={false}
            onChangeIcon={onChangeProjectIcon}
            onSelect={onSelectProject}
            items={[]}
          />
        </TooltipProvider>
      )
    })

    // Ensure no nested <button> inside <button>
    for (const btn of document.querySelectorAll('button')) {
      expect(btn.querySelector('button')).toBeNull()
    }

    const triggers = document.querySelectorAll<HTMLButtonElement>('.hb-sidebar__icon-trigger')
    expect(triggers).toHaveLength(2)
    act(() => triggers[0]!.click())
    expect(onSelectBot).not.toHaveBeenCalled()
    expect(document.querySelector('[role="grid"]')).not.toBeNull()

    act(() => triggers[1]!.click())
    expect(onSelectProject).not.toHaveBeenCalled()
  })

  it('does not clamp .hb-scope-rail vertical height via flex-basis inside column sidebars', () => {
    const cssPath = path.resolve(process.cwd(), 'frontend/app-shell/internal/app-shell.css')
    const css = readFileSync(cssPath, 'utf8')
    const baseRule = css.match(/\.hb-scope-rail\s*\{[^}]*\}/)?.[0] ?? ''
    expect(baseRule).toContain('width: 54px;')
    expect(baseRule).not.toMatch(/flex:\s*0\s+0\s+54px/)
    expect(css).toMatch(/\.hb-sidebar\[data-compact='true'\]\s*>\s*\.hb-scope-rail\s*\{[^}]*flex:\s*1\s+1\s+auto/)
  })

  it('supports running, warning, and error StatusIcon states on ScopeRail while keeping idle items untinted without dots', () => {
    act(() => {
      root.render(
        <TooltipProvider>
          <ScopeRail
            bots={[
              bots[0]!,
              { ...bots[0]!, botId: 'bot-idle', name: 'Idle Bot' }
            ]}
            showBots
            workspaces={workspaces}
            activePageActive={false}
            activeBotId={null}
            activeWorkspaceId={null}
            getBotStatus={(id) => (id === 'bot-1' ? { error: true } : {})}
            getWorkspaceStatus={() => ({ running: true })}
            onExpandSidebar={() => {}}
            onSearch={() => {}}
            onSelectBot={() => {}}
            onSelectWorkspace={() => {}}
            onOpenSettings={() => {}}
          />
        </TooltipProvider>
      )
    })

    const errBotBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Very Long Architecture Bot Name"]'
    )!
    const idleBotBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Idle Bot"]')!
    const runWsBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Super Long Project Workspace Name"]'
    )!

    expect(errBotBtn.querySelector('.hb-status-icon')?.getAttribute('data-tone')).toBe('error')
    expect(errBotBtn.querySelector('.hb-status-dot--error')).not.toBeNull()
    expect(errBotBtn.querySelector('.hb-status-dot--pulse')).toBeNull()

    expect(idleBotBtn.querySelector('.hb-status-icon')?.getAttribute('data-tone')).toBeNull()
    expect(idleBotBtn.querySelector('.hb-status-dot')).toBeNull()

    expect(runWsBtn.querySelector('.hb-status-icon')?.getAttribute('data-tone')).toBe('running')
    expect(runWsBtn.querySelector('.hb-status-dot--running.hb-status-dot--pulse')).not.toBeNull()
  })
})
