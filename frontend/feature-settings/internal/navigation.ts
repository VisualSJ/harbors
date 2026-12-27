import type { SettingAlias, SettingSection, SettingsLocation } from '../../plugin-api/index.js'
import type { I18nKey } from '../../design-system/index.js'

const advanced = { label: 'prefs.advanced', order: 50 } as const
type Context = Parameters<NonNullable<SettingSection['visible']>>[0]

export function settingAliasId(alias: SettingAlias): string {
  return typeof alias === 'string' ? alias : alias.id
}

export function resolveSettingsLocation(
  location: SettingsLocation,
  sections: readonly SettingSection[]
): SettingsLocation {
  const exact = sections.find(section => section.id === location.section)
  if (exact) {
    // A removed tab can keep its old deep link through the owning section's aliases.
    if (location.tab && !exact.navigation?.tabs?.some(t => t.tab === location.tab)) {
      const alias = exact.aliases?.find(a => settingAliasId(a) === location.tab)
      if (alias && typeof alias !== 'string' && alias.tab) return { ...location, tab: alias.tab }
    }
    return location
  }
  for (const section of sections) {
    for (const alias of section.aliases ?? []) {
      if (settingAliasId(alias) === location.section) {
        const aliasTab = typeof alias === 'string' ? undefined : alias.tab
        return {
          ...location,
          section: section.id,
          ...(location.tab !== undefined
            ? { tab: location.tab }
            : aliasTab !== undefined
              ? { tab: aliasTab }
              : {})
        }
      }
    }
  }
  return location
}

export function availableSettings(sections: readonly SettingSection[], context: Context) {
  return sections.filter(section => (section.visible?.(context) ?? true))
    .sort((a, b) => {
      const left = a.navigation?.group ?? advanced
      const right = b.navigation?.group ?? advanced
      return left.order - right.order || left.label.localeCompare(right.label) ||
        (a.navigation?.order ?? Number.MAX_SAFE_INTEGER) - (b.navigation?.order ?? Number.MAX_SAFE_INTEGER) || a.id.localeCompare(b.id)
    })
}

export function settingsLinks(section: SettingSection): readonly { tab?: string; label: I18nKey }[] {
  const tabs = section.navigation?.tabs
  return tabs?.length ? tabs : [{ label: section.navigation?.label ?? section.label }]
}

export function settingsGroups(sections: readonly SettingSection[], t: (key: I18nKey) => string, query: string) {
  const groups = new Map<I18nKey, { section: SettingSection; tab?: string; label: I18nKey }[]>()
  for (const section of sections) {
    const group = section.navigation?.group.label ?? advanced.label
    if (!groups.has(group)) groups.set(group, [])
    for (const link of settingsLinks(section)) {
      const terms = [section.id, t(group), t(link.label), t(section.label), section.keywords]
      if (terms.join(' ').toLowerCase().includes(query)) groups.get(group)!.push({ section, ...link })
    }
  }
  if (!groups.has(advanced.label)) groups.set(advanced.label, [])
  return groups
}
