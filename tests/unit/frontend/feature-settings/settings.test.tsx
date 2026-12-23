// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { t } from '../../../../frontend/design-system/index.js'
import type { SettingSection } from '../../../../frontend/plugin-api/index.js'
import { settingsPlugin } from '../../../../frontend/feature-settings/index.js'
import { availableSettings, settingsGroups } from '../../../../frontend/feature-settings/internal/navigation.js'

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

it('consolidates connection & device settings into one page available on both desktop and mobile while gating unavailable plugin actions', () => {
  const ids = (context: typeof local) => availableSettings(settingsPlugin.settings, context).map(s => s.id)
  expect(ids(local)).toEqual(['appearance', 'adapters', 'resources', 'connection', 'plugins'])
  expect(ids({ ...local, canManageLan: false })).toEqual(['appearance', 'adapters', 'resources', 'connection', 'plugins'])
  expect(ids({ ...local, remote: true, hasPluginActions: false })).toEqual(['appearance', 'adapters', 'resources', 'connection'])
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
