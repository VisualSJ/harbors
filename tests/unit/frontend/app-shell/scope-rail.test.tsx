// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BotRow } from '../../../../frontend/feature-bot/internal/BotRow.js'
import { ProjectRow } from '../../../../frontend/app-shell/internal/ProjectTree.js'
import { settingsPlugin } from '../../../../frontend/feature-settings/index.js'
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

describe('ScopeRail and clickable scope row icons', () => {
  it('renders unified ~54px minimal rail without object text labels or add buttons', () => {
    const onSelectBot = vi.fn()
    const onSelectWorkspace = vi.fn()
    const onOpenSettings = vi.fn()

    act(() => {
      root.render(
        <>
          <ScopeRail
            entries={[
              { id: 'bot', order: 10, label: 'Bots', icon: 'B', pending: true, count: 2, active: true, select: onSelectBot },
              { id: 'project', order: 20, label: 'Projects', icon: 'P', running: true, select: onSelectWorkspace },
              { id: 'tasks', order: 0, content: <button type="button" data-task-entry="true">3</button> }
            ]}
            extraFooterActions={settingsPlugin.chromeWidgets[0]!.render({
              compact: true, connected: true, connectionKey: 'boot', remote: false,
              localName: 'Local', activeHost: '', hosts: [], openSettings: onOpenSettings
            })}
          />
        </>
      )
    })

    const rail = document.querySelector('.hb-scope-rail')!
    expect(rail).not.toBeNull()
    expect(rail.querySelector('.hb-rail-btn__label')).toBeNull()
    expect(rail.querySelector('.hb-rail-btn--add')).toBeNull()
    expect(rail.textContent).not.toContain('Very Long')
    expect(rail.textContent).not.toContain('Super Long')

    expect(rail.querySelector('.hb-badge')?.textContent).toBe('2')
    expect(rail.querySelectorAll('.hb-rail-scroll :is(button, v-button)')).toHaveLength(3)
    expect([...rail.querySelectorAll('.hb-rail-scroll :is(button, v-button)')].map(button =>
      button.getAttribute('aria-label') ?? button.textContent)).toEqual(['3', 'Bots', 'Projects'])
    expect(rail.querySelector('[data-tone="warning"]')).not.toBeNull()
    expect(rail.querySelector('[data-tone="running"]')).not.toBeNull()

    const botBtn = rail.querySelector<HTMLButtonElement>(':is(button, v-button)[aria-label="Bots"]')!
    const wsBtn = rail.querySelector<HTMLButtonElement>(':is(button, v-button)[aria-label="Projects"]')!
    expect(botBtn.getAttribute('aria-current')).toBe('true')
    const tip = botBtn.closest('v-popup')!
    expect(botBtn.hasAttribute('title')).toBe(false)
    act(() => botBtn.dispatchEvent(new FocusEvent('focus')))
    expect(tip.open).toBe(true)
    act(() => botBtn.click())
    expect(tip.open).toBe(false)
    expect(onSelectBot).toHaveBeenCalledTimes(1)
    act(() => wsBtn.click())
    expect(onSelectWorkspace).toHaveBeenCalledTimes(1)

    const logo = rail.querySelector<HTMLElement>('.hb-rail-brand[aria-label="Harbors"]')!
    expect(logo.querySelector('img')?.getAttribute('src')).toMatch(/^data:image\/svg\+xml[,;]/)
    expect(logo.getAttribute('role')).toBe('img')
    expect(logo.hasAttribute('aria-current')).toBe(false)
    expect(logo.closest('button, v-button, a, [role="button"], [tabindex="0"]')).toBeNull()
    expect(rail.querySelector('.hb-scope-rail__top :is(button, v-button)')).toBeNull()
    const footerBtn = rail.querySelector<HTMLButtonElement>('.hb-rail-footer :is(button, v-button)')!
    act(() => footerBtn.click())
    expect(onOpenSettings).toHaveBeenCalledWith({ section: 'appearance', browse: true })
  })

  it('keeps row icon trigger as a sibling button and avoids selecting the row on icon click', () => {
    const onSelectBot = vi.fn()
    const onSelectProject = vi.fn()
    const onChangeBotIcon = vi.fn()
    const onChangeProjectIcon = vi.fn()

    act(() => {
      root.render(
        <>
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
        </>
      )
    })

    // Ensure no nested <button> inside <button>
    for (const btn of document.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')) {
      expect(btn.querySelector<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')).toBeNull()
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
        <>
          <ScopeRail
            entries={[
              { id: 'bot', order: 10, label: 'Bots', icon: 'B', error: true, select: vi.fn() },
              { id: 'idle', label: 'Idle', icon: 'I', select: vi.fn() },
              { id: 'project', order: 20, label: 'Projects', icon: 'P', running: true, select: vi.fn() }
            ]}
          />
        </>
      )
    })

    const errBotBtn = document.querySelector<HTMLButtonElement>(
      ':is(button, v-button)[aria-label="Bots"]'
    )!
    const idleBotBtn = document.querySelector<HTMLButtonElement>(':is(button, v-button)[aria-label="Idle"]')!
    const runWsBtn = document.querySelector<HTMLButtonElement>(
      ':is(button, v-button)[aria-label="Projects"]'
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

it('dismisses rail hints on activation, pointer exit and window blur while keeping keyboard focus support', () => {
  vi.useFakeTimers()
  try {
    act(() => root.render(<ScopeRail entries={[
      { id: 'bot', label: 'Bots', icon: 'B', active: true, select: vi.fn() }
    ]} />))
    const button = document.querySelector<HTMLElement>('.hb-rail-btn')!
    const popup = button.closest('v-popup')!
    button.dispatchEvent(new FocusEvent('focus'))
    expect(popup.open).toBe(true)
    button.click()
    vi.advanceTimersByTime(500)
    expect(popup.open).toBe(false)
    for (const target of [button, window]) {
      popup.dispatchEvent(new Event('pointerenter'))
      vi.advanceTimersByTime(300)
      expect(popup.open).toBe(true)
      target.dispatchEvent(new Event(target === window ? 'blur' : 'pointerleave'))
      vi.advanceTimersByTime(500)
      expect(popup.open).toBe(false)
    }
  } finally {
    vi.useRealTimers()
  }
})
