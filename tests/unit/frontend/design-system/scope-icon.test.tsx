// @vitest-environment happy-dom
import { SCOPE_ICON_KEYS as CONTRACT_SCOPE_ICON_KEYS, resolveScopeIconKey as contractResolveScopeIconKey } from '@harbor/contracts'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  SCOPE_ICONS,
  SCOPE_ICON_KEYS,
  ScopeIcon,
  ScopeIconPicker,
  resolveScopeIconKey
} from '../../../../frontend/design-system/index.js'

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

describe('ScopeIcon and ScopeIconPicker', () => {
  it('keeps design-system and contract scope icon registries strictly aligned', () => {
    expect(SCOPE_ICON_KEYS).toEqual(CONTRACT_SCOPE_ICON_KEYS)
    expect(SCOPE_ICON_KEYS.length).toBe(24)
    for (const key of SCOPE_ICON_KEYS) {
      expect(SCOPE_ICONS[key]).toBeDefined()
    }
  })

  it('resolves explicit icons and falls back deterministically by kind and seed', () => {
    expect(resolveScopeIconKey('bot', 'rocket', 'Alpha')).toBe('rocket')
    expect(resolveScopeIconKey('project', 'invalid-key', 'Harbors')).toBe(
      contractResolveScopeIconKey('project', 'invalid-key', 'Harbors')
    )
    const botDefaults = new Set(
      ['Architect', 'Reviewer', 'Ops', 'Frontend', 'Release', 'Security'].map((name) =>
        resolveScopeIconKey('bot', null, name)
      )
    )
    const projectDefaults = new Set(
      ['harbors', 'api-gateway', 'web-console', 'docs-site', 'mobile-app', 'cli-tools'].map((name) =>
        resolveScopeIconKey('project', undefined, name)
      )
    )
    expect(botDefaults.size).toBeGreaterThanOrEqual(3)
    expect(projectDefaults.size).toBeGreaterThanOrEqual(3)
  })

  it('renders wireframe picker grid, selects an icon, and resets back to default', () => {
    const onSelect = vi.fn()
    act(() => {
      root.render(
        <>
          <ScopeIconPicker
            kind="bot"
            value="anchor"
            seed="Alpha"
            open
            onSelect={onSelect}
            trigger={
              <button type="button" aria-label="Change icon">
                <ScopeIcon kind="bot" icon="anchor" seed="Alpha" size={16} />
              </button>
            }
          />
        </>
      )
    })

    const grid = document.querySelector('[role="grid"]')
    expect(grid).not.toBeNull()
    expect(grid!.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')).toHaveLength(24)

    const rocketBtn = [...grid!.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')].find(
      (btn) => btn.getAttribute('aria-label') === 'Rocket' || btn.getAttribute('aria-label') === '火箭'
    )
    expect(rocketBtn).toBeDefined()
    act(() => rocketBtn!.click())
    expect(onSelect).toHaveBeenCalledWith('rocket')

    const resetBtn = document.querySelector<HTMLButtonElement>('.hb-scope-icon-picker__reset')
    expect(resetBtn).not.toBeNull()
    act(() => resetBtn!.click())
    expect(onSelect).toHaveBeenCalledWith(null)
  })
})
