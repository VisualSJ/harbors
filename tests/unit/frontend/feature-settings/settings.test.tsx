// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { workbenchPlugin } from '../../../../frontend/app-shell/index.js'
import { t } from '../../../../frontend/design-system/index.js'
import type { SettingSection } from '../../../../frontend/plugin-api/index.js'
import { agentPlugin } from '../../../../frontend/feature-agent/index.js'
import { botPlugin } from '../../../../frontend/feature-bot/index.js'
import { connectionPlugin } from '../../../../frontend/feature-connection/index.js'
import { settingsPlugin } from '../../../../frontend/feature-settings/index.js'
import { terminalPlugin } from '../../../../frontend/feature-terminal/index.js'
import {
  availableSettings,
  resolveSettingsLocation,
  settingsGroups
} from '../../../../frontend/feature-settings/internal/navigation.js'

const local = { remote: false }
const group = { label: 'nav.tasks', order: 25 } as const
const review: SettingSection = {
  id: 'review',
  label: 'prefs.global',
  group: 'service',
  keywords: 'approval',
  navigation: {
    group,
    order: 20,
    icon: () => <i data-review />,
    tabs: [
      { tab: 'a', label: 'bot.profile' },
      { tab: 'b', label: 'bot.persona' }
    ]
  },
  Page: ({ tab }) => <output>{tab}</output>
}
const base: SettingSection = {
  id: 'base',
  label: 'prefs.project',
  group: 'service',
  navigation: { group, order: 10 },
  Page: () => <output>base</output>
}
const legacy: SettingSection = {
  id: 'legacy',
  label: 'prefs.phone',
  group: 'device',
  Page: () => <output>legacy</output>
}

it('sorts contributions from different owners, searches tabs and keeps legacy entries in Advanced', () => {
  const sections = availableSettings([legacy, review, base], local)
  expect(sections.map((s) => s.id)).toEqual(['base', 'review', 'legacy'])
  expect(settingsGroups(sections, t, '').get('prefs.advanced')?.[0]?.section).toBe(legacy)
  expect(settingsGroups(sections, t, 'approval').get('nav.tasks')?.map((s) => s.tab)).toEqual([
    'a',
    'b'
  ])
  expect(settingsGroups([base], t, '').get('nav.tasks')).toHaveLength(1)
})

it('keeps settingsPlugin 100% pure (zero business sections) while each domain plugin contributes its own host-targeted or device sections', () => {
  expect(settingsPlugin.settings).toEqual([])

  const combined = [
    ...settingsPlugin.settings,
    ...workbenchPlugin.settings,
    ...terminalPlugin.settings,
    ...connectionPlugin.settings,
    ...agentPlugin.settings
  ]
  expect(availableSettings(combined, local).map((s) => s.id)).toEqual([
    'appearance',
    'terminal',
    'connection',
    'adapters'
  ])
  expect(resolveSettingsLocation({ section: 'global' }, agentPlugin.settings)).toEqual({
    section: 'adapters'
  })
  expect(agentPlugin.settings.every((s) => s.target === 'host')).toBe(true)
  expect(connectionPlugin.settings[0]?.target).toBe('host')
  expect(connectionPlugin.settings[0]?.navigation?.tabs?.map((item) => item.tab)).toEqual([
    'access',
    'nodes',
    'devices'
  ])
  expect(resolveSettingsLocation({ section: 'autostart' }, connectionPlugin.settings)).toEqual({
    section: 'connection',
    tab: 'access'
  })
  expect(resolveSettingsLocation({ section: 'phone' }, connectionPlugin.settings)).toEqual({
    section: 'connection',
    tab: 'access'
  })
  expect(resolveSettingsLocation({ section: 'nodes' }, connectionPlugin.settings)).toEqual({
    section: 'connection',
    tab: 'nodes'
  })
  expect(resolveSettingsLocation({ section: 'devices' }, connectionPlugin.settings)).toEqual({
    section: 'connection',
    tab: 'devices'
  })

  // Domain search terms live in domain plugins' own keywords, never hardcoded in feature-settings
  const customRuntime: SettingSection = {
    id: 'custom-rt',
    label: 'settings.appearance',
    group: 'runtime',
    Page: () => null
  }
  expect(settingsGroups([customRuntime], t, 'reasoning').get('prefs.advanced') ?? []).toHaveLength(0)
  const domainRuntime = [...agentPlugin.settings, ...botPlugin.settings]
  expect(
    settingsGroups(domainRuntime, t, 'reasoning')
      .get('prefs.agentGroup')
      ?.map((e) => e.section.id)
  ).toContain('adapters')
  expect(settingsGroups(domainRuntime, t, '模型').has('sidebar.bots')).toBe(false)
})

it('opens a contributed tab, drops disabled pages and restores a single entry on re-enable', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  const initial = { section: 'review', tab: 'b' }
  const render = (items: SettingSection[]) =>
    act(() =>
      root.render(
        <settingsPlugin.Center
          sections={availableSettings(items, local)}
          sources={{}}
          initial={initial}
          conn={{ state: 'connected' }}
          onClose={() => {}}
        />
      )
    )
  try {
    render([review, base, legacy])
    expect(document.querySelector('output')?.textContent).toBe('b')
    expect(document.querySelectorAll('[data-review]')).toHaveLength(2)
    act(() => document.querySelector<HTMLButtonElement>('nav .hb-tree-row')!.click())
    expect(document.querySelector('[aria-current="page"]')?.textContent).toBe(t('prefs.project'))
    render([legacy])
    expect(document.querySelector('nav')?.textContent).not.toContain(t('nav.tasks'))
    expect(document.querySelectorAll('output')).toHaveLength(1)
    expect(document.querySelector('output')?.textContent).toBe('legacy')
    render([legacy, review])
    expect(document.querySelectorAll('[data-review]')).toHaveLength(2)
    expect(document.querySelectorAll('output')).toHaveLength(1)
  } finally {
    act(() => root.unmount())
    document.body.replaceChildren()
    vi.unstubAllGlobals()
  }
})

it('unmounts an invalid target without silently editing another host', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  const initial = { section: 'review', target: 'peer' }
  const sections: SettingSection[] = [
    { ...review, target: 'resource', Page: ({ target }) => <output>{target}</output> }
  ]
  const render = (ids: string[]) =>
    act(() =>
      root.render(
        <settingsPlugin.Center
          sections={sections}
          initial={initial}
          onClose={() => {}}
          sources={{
            resource: {
              placeholder: 'prefs.chooseProject',
              options: ids.map((value) => ({ value, label: value }))
            }
          }}
          conn={{ state: 'connected' }}
        />
      )
    )
  try {
    render(['local', 'peer'])
    expect(document.querySelector('output')?.textContent).toBe('peer')
    render(['local'])
    expect(document.querySelector('output')).toBeNull()
    expect(document.body.textContent).toContain(t('prefs.missing'))
  } finally {
    act(() => root.unmount())
    document.body.replaceChildren()
    vi.unstubAllGlobals()
  }
})

it('resolves declarative section aliases (including default tab) and preserves explicit tab', () => {
  const aliased: SettingSection = {
    id: 'conn-ext',
    label: 'prefs.devices',
    group: 'service',
    aliases: ['phone', { id: 'autostart', tab: 'access' }, { id: 'nodes', tab: 'mesh' }],
    navigation: {
      group,
      order: 10,
      tabs: [
        { tab: 'access', label: 'bot.profile' },
        { tab: 'mesh', label: 'bot.persona' }
      ]
    },
    Page: ({ tab }) => <output data-testid="alias-out">{tab}</output>
  }
  expect(resolveSettingsLocation({ section: 'phone' }, [aliased])).toEqual({ section: 'conn-ext' })
  expect(resolveSettingsLocation({ section: 'autostart' }, [aliased])).toEqual({
    section: 'conn-ext',
    tab: 'access'
  })
  expect(resolveSettingsLocation({ section: 'autostart', tab: 'mesh' }, [aliased])).toEqual({
    section: 'conn-ext',
    tab: 'mesh'
  })
  expect(resolveSettingsLocation({ section: 'unknown' }, [aliased])).toEqual({ section: 'unknown' })

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  const onLocation = vi.fn()
  try {
    act(() =>
      root.render(
        <settingsPlugin.Center
          sections={[aliased]}
          initial={{ section: 'nodes' }}
          onLocation={onLocation}
          sources={{}}
          conn={{ state: 'connected' }}
          onClose={() => {}}
        />
      )
    )
    expect(document.querySelector('[data-testid="alias-out"]')?.textContent).toBe('mesh')
    expect(onLocation).toHaveBeenCalledWith(
      expect.objectContaining({ section: 'conn-ext', tab: 'mesh' })
    )
  } finally {
    act(() => root.unmount())
    document.body.replaceChildren()
    vi.unstubAllGlobals()
  }
})

it('shows dirty dot only on the modified tab(s) rather than every tab in a multi-tab section', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  let setStatus!: (dirty: boolean, busy: boolean, dirtyTabs?: readonly string[]) => void
  const multiTab: SettingSection = {
    id: 'multi',
    label: 'bot.settings',
    group: 'runtime',
    navigation: {
      group,
      order: 10,
      tabs: [
        { tab: 'profile', label: 'bot.profile' },
        { tab: 'soul', label: 'bot.persona' },
        { tab: 'memory', label: 'bot.memoryButton' }
      ]
    },
    Page: ({ tab, status }) => {
      setStatus = status
      return <output>{tab}</output>
    }
  }
  try {
    act(() =>
      root.render(
        <settingsPlugin.Center
          sections={[multiTab]}
          initial={{ section: 'multi', tab: 'profile' }}
          sources={{}}
          conn={{ state: 'connected' }}
          onClose={() => {}}
        />
      )
    )
    const buttons = () => [...document.querySelectorAll<HTMLButtonElement>('nav .hb-tree-row')]
    act(() => setStatus(true, false))
    expect(buttons()[0]?.textContent).toContain('•')
    expect(buttons()[1]?.textContent).not.toContain('•')
    expect(buttons()[2]?.textContent).not.toContain('•')

    act(() => buttons()[1]!.click())
    expect(buttons()[0]?.textContent).toContain('•')
    expect(buttons()[1]?.textContent).not.toContain('•')

    act(() => setStatus(true, false, ['profile', 'memory']))
    expect(buttons()[0]?.textContent).toContain('•')
    expect(buttons()[1]?.textContent).not.toContain('•')
    expect(buttons()[2]?.textContent).toContain('•')

    act(() => setStatus(false, false))
    expect(buttons().some((b) => b.textContent?.includes('•'))).toBe(false)
  } finally {
    act(() => root.unmount())
    document.body.replaceChildren()
    vi.unstubAllGlobals()
  }
})

it('renders unified host target selector (auto-hidden for single local host, preserved across host-targeted sections)', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  const hostA: SettingSection = {
    id: 'host-a',
    label: 'prefs.global',
    group: 'runtime',
    target: 'host',
    navigation: { group, order: 10 },
    Page: ({ target }) => <output data-testid="host-a">{target || 'LOCAL'}</output>
  }
  const hostB: SettingSection = {
    id: 'host-b',
    label: 'prefs.adapters',
    group: 'runtime',
    target: 'host',
    navigation: { group, order: 20 },
    Page: ({ target }) => <output data-testid="host-b">{target || 'LOCAL'}</output>
  }
  const render = (
    options: readonly { value: string; label: string }[],
    initial: { section: string; target?: string } = { section: 'host-a' },
    remote = false
  ) =>
    act(() =>
      root.render(
        <settingsPlugin.Center
          sections={[hostA, hostB]}
          initial={initial}
          sources={{
            host: {
              placeholder: 'prefs.targetHost',
              current: '',
              hideWhenSingle: !remote,
              options
            }
          }}
          conn={{ state: 'connected' }}
          onClose={() => {}}
        />
      )
    )
  try {
    render([{ value: '', label: 'This Mac' }])
    expect(document.querySelector('.hb-pref-main > header .hb-select')).toBeNull()
    expect(
      document.querySelector('.hb-pref-page:not([hidden]) [data-testid="host-a"]')?.textContent
    ).toBe('LOCAL')

    render([{ value: '', label: 'Mac Studio' }], { section: 'host-a' }, true)
    expect(
      document.querySelector('.hb-pref-main > header .hb-select')
    ).not.toBeNull()

    render(
      [
        { value: '', label: 'This Mac' },
        { value: 'peer-1', label: 'Mac Studio' }
      ],
      { section: 'host-a', target: 'peer-1' }
    )
    expect(
      document.querySelector('.hb-pref-main > header .hb-select')
    ).not.toBeNull()
    expect(
      document.querySelector('.hb-pref-page:not([hidden]) [data-testid="host-a"]')?.textContent
    ).toBe('peer-1')

    const navButtons = [...document.querySelectorAll<HTMLButtonElement>('nav .hb-tree-row')]
    act(() => navButtons[1]!.click())
    expect(
      document.querySelector('.hb-pref-page:not([hidden]) [data-testid="host-b"]')?.textContent
    ).toBe('peer-1')
  } finally {
    act(() => root.unmount())
    document.body.replaceChildren()
    vi.unstubAllGlobals()
  }
})

it('uses grouped navigation without a dialog and switches detail on selection', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  const onLocation = vi.fn()
  try {
    act(() =>
      root.render(
        <settingsPlugin.Center
          sections={[base, legacy]}
          initial={{ section: 'base', browse: true }}
          onLocation={onLocation}
          sources={{}}
          conn={{ state: 'connected' }}
          onClose={() => {}}
        />
      )
    )
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    const group = document.querySelector<HTMLElement>('.hb-navigation-tree [aria-expanded="true"]')!
    act(() => group.click())
    expect(group.getAttribute('aria-expanded')).toBe('false')
    act(() => group.click())
    expect(group.getAttribute('aria-expanded')).toBe('true')

    const navButtons = [...document.querySelectorAll<HTMLButtonElement>('nav .hb-tree-row')]
    act(() => navButtons[1]!.click())
    expect(navButtons[1]?.getAttribute('aria-current')).toBe('page')
    expect(document.querySelector('.hb-pref-page:not([hidden]) output')?.textContent).toBe('legacy')
  } finally {
    act(() => root.unmount())
    document.body.replaceChildren()
    vi.unstubAllGlobals()
  }
})
