import { LocaleToggle, PaletteIcon, ThemeToggle, useT } from '../../design-system/index.js'
import type { SettingSection } from '../../plugin-api/index.js'

export function AppearancePage() {
  const t = useT()
  return (
    <section className="hb-settings-group">
      <p>{t('settings.scope')}</p>
      <h3>{t('locale.ariaLabel')}</h3>
      <LocaleToggle />
      <h3>{t('theme.ariaLabel')}</h3>
      <ThemeToggle className="hb-theme-samples" />
    </section>
  )
}

export const workbenchPlugin = {
  id: 'harbor.workbench',
  label: 'settings.appearance' as const,
  required: true,
  panels: [],
  settings: [
    {
      id: 'appearance',
      group: 'device',
      label: 'settings.appearance',
      keywords: 'theme language 语言 主题 外观',
      navigation: { group: { label: 'prefs.general', order: 10 }, order: 10, icon: PaletteIcon },
      offline: true,
      Page: AppearancePage
    }
  ] satisfies SettingSection[]
} as const
