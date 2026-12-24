import { LocaleToggle, ThemeToggle, useT } from '../../design-system/index.js'

export function Appearance() {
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
