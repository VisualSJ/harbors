import type { SettingsLocation } from '../../feature-settings/index.js'

export interface Navigation {
  page?: string
  scope?: string
  hostFilter?: string
  settings?: SettingsLocation
}

// Use the authenticated layout key. Never copy resource objects, titles or draft content.
export function readNavigation(key: string): Navigation {
  try {
    const value = JSON.parse(sessionStorage.getItem(key + '.navigation') ?? '{}')
    const id = (v: unknown) => typeof v === 'string' && v.length <= 256 ? v : undefined
    const section = id(value.settings?.section)
    return {
      page: id(value.page),
      scope: id(value.scope),
      hostFilter: id(value.hostFilter),
      settings: section ? {section, target:id(value.settings.target), tab:id(value.settings.tab)} : undefined
    }
  } catch { return {} }
}

export function saveNavigation(key: string, {page, scope, hostFilter, settings}: Navigation) {
  try {
    sessionStorage.setItem(key + '.navigation', JSON.stringify({
      page,
      scope,
      ...(hostFilter && hostFilter !== 'all' ? { hostFilter } : {}),
      settings: settings && {section:settings.section, target:settings.target, tab:settings.tab}
    }))
  } catch { /* Storage is optional. */ }
}

// Old saved settings targets and menu links now open the same editor on the Bot home.
export function botHomeLink(location?: SettingsLocation | null) {
  if (!location || !['bot', 'bot-run', 'bot-notes'].includes(location.section)) return
  const editor = location.section === 'bot-run' ? 'run'
    : location.section === 'bot-notes' || location.tab === 'memory' ? 'memory'
    : location.tab === 'soul' ? 'soul' : 'profile'
  return { target: location.target, editor } as const
}
