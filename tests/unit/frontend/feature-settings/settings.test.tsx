// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { t } from '../../../../frontend/design-system/index.js'
import type { SettingSection } from '../../../../frontend/plugin-api/index.js'
import { agentPlugin } from '../../../../frontend/feature-agent/index.js'
import { settingsPlugin } from '../../../../frontend/feature-settings/index.js'
import { terminalPlugin } from '../../../../frontend/feature-terminal/index.js'
import { availableSettings, resolveSettingsLocation, settingsGroups } from '../../../../frontend/feature-settings/internal/navigation.js'

const local = { remote: false, multiHost: false, hasPluginActions: true, canManageLan: true }
const group = { label: 'nav.tasks', order: 25 } as const
const review: SettingSection = {
  id: 'review', label: 'prefs.global', group: 'service', keywords: 'approval',
  navigation: { group, order: 20, icon: () => <i data-review />, tabs: [
    { tab: 'a', label: 'bot.profile' }, { tab: 'b', label: 'bot.persona' }
  ] },
  Page: ({ tab }) => <output>{tab}</output>
}
const base: SettingSection = {
  id: 'base', label: 'prefs.project', group: 'service',
  navigation: { group, order: 10 }, Page: () => <output>base</output>
}
const legacy: SettingSection = { id: 'legacy', label: 'prefs.phone', group: 'device', Page: () => <output>legacy</output> }

it('sorts contributions from different owners, searches tabs and keeps legacy entries in Advanced', () => {
  const sections = availableSettings([legacy, review, base], local)
  expect(sections.map(s => s.id)).toEqual(['base', 'review', 'legacy'])
  expect(settingsGroups(sections, t, '').get('prefs.advanced')?.[0]?.section).toBe(legacy)
  expect(settingsGroups(sections, t, 'approval').get('nav.tasks')?.map(s => s.tab)).toEqual(['a','b'])
  expect(settingsGroups([base], t, '').get('nav.tasks')).toHaveLength(1)
})

it('consolidates connection & device settings into one page while grouping terminal and agent sections into their owning plugins', () => {
  const coreIds = (context: typeof local) => availableSettings(settingsPlugin.settings, context).map(s => s.id)
  expect(coreIds(local)).toEqual(['appearance', 'connection', 'plugins'])
  expect(coreIds({ ...local, canManageLan: false })).toEqual(['appearance', 'connection', 'plugins'])
  expect(coreIds({ ...local, remote: true, hasPluginActions: false })).toEqual(['appearance', 'connection'])

  const combined = [
    ...settingsPlugin.settings,
    ...terminalPlugin.settings,
    ...agentPlugin.settings
  ]
  expect(availableSettings(combined, local).map(s => s.id)).toEqual([
    'appearance',
    'terminal',
    'connection',
    'global',
    'adapters',
    'resources',
    'plugins'
  ])
  expect(agentPlugin.settings.every(s => s.target === 'host')).toBe(true)
})

it('opens a contributed tab, drops disabled pages and restores a single entry on re-enable', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  const initial = { section: 'review', tab: 'b' }
  const render = (items: SettingSection[]) => act(() => root.render(
    <settingsPlugin.Center sections={availableSettings(items, local)} sources={{}} initial={initial}
      conn={{state:'connected', wsUrl:'', error:null, serverInfo:null}} onClose={() => {}} />
  ))
  try {
    render([review, base, legacy])
    expect(document.querySelector('output')?.textContent).toBe('b')
    expect(document.querySelectorAll('[data-review]')).toHaveLength(2)
    act(() => document.querySelector<HTMLButtonElement>('nav button')!.click())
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
  const sections: SettingSection[] = [{ ...review, target: 'resource', Page: ({target}) => <output>{target}</output> }]
  const render = (ids: string[]) => act(() => root.render(
    <settingsPlugin.Center sections={sections} initial={initial} onClose={() => {}}
      sources={{resource: {placeholder: 'prefs.chooseProject', options: ids.map(value => ({value,label:value}))}}}
      conn={{state:'connected', wsUrl:'', error:null, serverInfo:null}} />
  ))
  try {
    render(['local','peer'])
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
  expect(resolveSettingsLocation({ section: 'autostart' }, [aliased])).toEqual({ section: 'conn-ext', tab: 'access' })
  expect(resolveSettingsLocation({ section: 'autostart', tab: 'mesh' }, [aliased])).toEqual({ section: 'conn-ext', tab: 'mesh' })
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
          conn={{ state: 'connected', wsUrl: '', error: null, serverInfo: null }}
          onClose={() => {}}
        />
      )
    )
    expect(document.querySelector('[data-testid="alias-out"]')?.textContent).toBe('mesh')
    expect(onLocation).toHaveBeenCalledWith(expect.objectContaining({ section: 'conn-ext', tab: 'mesh' }))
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
          conn={{ state: 'connected', wsUrl: '', error: null, serverInfo: null }}
          onClose={() => {}}
        />
      )
    )
    const buttons = () => [...document.querySelectorAll<HTMLButtonElement>('nav button')]
    // 2-arg legacy status() on active 'profile' tab only marks 'profile'.
    act(() => setStatus(true, false))
    expect(buttons()[0]?.textContent).toContain('•')
    expect(buttons()[1]?.textContent).not.toContain('•')
    expect(buttons()[2]?.textContent).not.toContain('•')

    // Navigating to 'soul' preserves dirty dot on 'profile' only.
    act(() => buttons()[1]!.click())
    expect(buttons()[0]?.textContent).toContain('•')
    expect(buttons()[1]?.textContent).not.toContain('•')

    // 3-arg explicit dirtyTabs marks exact subset.
    act(() => setStatus(true, false, ['profile', 'memory']))
    expect(buttons()[0]?.textContent).toContain('•')
    expect(buttons()[1]?.textContent).not.toContain('•')
    expect(buttons()[2]?.textContent).toContain('•')

    // Clearing dirty removes all dots.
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
          remote={remote}
          sources={{
            host: {
              placeholder: 'prefs.targetHost',
              current: '',
              hideWhenSingle: !remote,
              options
            }
          }}
          conn={{ state: 'connected', wsUrl: '', error: null, serverInfo: null }}
          onClose={() => {}}
        />
      )
    )
  try {
    // Single local host: selector is hidden, page still renders with empty local host id.
    render([{ value: '', label: 'This Mac' }])
    expect(document.querySelector('.hb-pref-main > header .hb-radix-select__trigger')).toBeNull()
    expect(document.querySelector('.hb-pref-page:not([hidden]) [data-testid="host-a"]')?.textContent).toBe('LOCAL')

    // Remote single host: selector is visible.
    render([{ value: '', label: 'Mac Studio' }], { section: 'host-a' }, true)
    expect(document.querySelector('.hb-pref-main > header .hb-radix-select__trigger')).not.toBeNull()

    // Multi-host: selector visible, selected host persists across host-targeted sections.
    render(
      [
        { value: '', label: 'This Mac' },
        { value: 'peer-1', label: 'Mac Studio' }
      ],
      { section: 'host-a', target: 'peer-1' }
    )
    expect(document.querySelector('.hb-pref-main > header .hb-radix-select__trigger')).not.toBeNull()
    expect(document.querySelector('.hb-pref-page:not([hidden]) [data-testid="host-a"]')?.textContent).toBe('peer-1')

    const navButtons = [...document.querySelectorAll<HTMLButtonElement>('nav button')]
    act(() => navButtons[1]!.click())
    expect(document.querySelector('.hb-pref-page:not([hidden]) [data-testid="host-b"]')?.textContent).toBe('peer-1')
  } finally {
    act(() => root.unmount())
    document.body.replaceChildren()
    vi.unstubAllGlobals()
  }
})

it('opens narrow settings to category directory list when browse=true and switches to detail on selection', () => {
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
          conn={{ state: 'connected', wsUrl: '', error: null, serverInfo: null }}
          onClose={() => {}}
        />
      )
    )
    const layout = () => document.querySelector('.hb-pref-layout')
    expect(layout()?.getAttribute('data-list')).toBe('true')

    const navButtons = [...document.querySelectorAll<HTMLButtonElement>('nav button')]
    act(() => navButtons[1]!.click())
    expect(layout()?.getAttribute('data-list')).toBe('false')
    expect(document.querySelector('.hb-pref-page:not([hidden]) output')?.textContent).toBe('legacy')
  } finally {
    act(() => root.unmount())
    document.body.replaceChildren()
    vi.unstubAllGlobals()
  }
})
