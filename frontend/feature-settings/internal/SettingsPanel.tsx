import {
  Button, DEFAULT_TERMINAL_PREFERENCES, LocaleToggle, TERMINAL_FONTS, ThemeToggle,
  getTerminalTheme, setTerminalPreferences, useHarborTheme, useT, useTerminalPreferences
} from '../../design-system/index.js'
import type { SettingField } from '../../plugin-api/index.js'

export function Appearance() {
  const t = useT()
  return <section className="hb-settings-group">
    <p>{t('settings.scope')}</p>
    <h3>{t('locale.ariaLabel')}</h3><LocaleToggle />
    <h3>{t('theme.ariaLabel')}</h3><ThemeToggle className="hb-theme-samples" />
  </section>
}

export function useTerminalFields(): SettingField[] {
  const terminal = useTerminalPreferences()
  const t = useT()
  return [
    { key: 'font', type: 'select', label: 'settings.font', value: terminal.fontFamily,
      choices: Object.entries(TERMINAL_FONTS).map(([key, value]) => ({
        label: key === 'default' ? t('settings.defaultFont') : key, value
      })), change: fontFamily => setTerminalPreferences({ fontFamily }) },
    { key: 'size', type: 'select', label: 'settings.size', value: terminal.fontSize,
      choices: Array.from({ length: 15 }, (_, i) => ({ label: (10+i)+' px', value: String(10+i) })),
      change: size => setTerminalPreferences({ fontSize: Number(size) }) },
    { key: 'palette', type: 'select', label: 'settings.palette', value: terminal.palette,
      choices: [
        { value: 'auto', label: t('settings.auto') }, { value: 'dark', label: t('theme.dark') },
        { value: 'warm', label: t('theme.warm') }
      ], change: palette => setTerminalPreferences({ palette: palette === 'dark' || palette === 'warm' ? palette : 'auto' }) }
  ]
}

export function TerminalPreview() {
  const t = useT()
  const { theme } = useHarborTheme()
  const terminal = useTerminalPreferences()
  const colors = getTerminalTheme(terminal.palette === 'auto' ? theme : terminal.palette)
  return <section className="hb-settings-group">
        <div className="hb-terminal-sample" aria-label={t('settings.preview')} style={{
          fontFamily: terminal.fontFamily, fontSize: terminal.fontSize, background: colors.background,
          color: colors.foreground
        }}>
          <span style={{ color: colors.green }}>harbors</span> <span style={{ color: colors.blue }}>~/project</span>
          {' $ '}git status<br />
          <span style={{ color: colors.yellow }}>main</span>{' · '}AaBb 0123
          <span aria-hidden style={{ color: colors.cursor }}> ▍</span>
        </div>
        <p>{t('settings.fontHint')}</p>
    <div className="hb-pref-actions">
      <Button variant="ghost" onClick={() => setTerminalPreferences(DEFAULT_TERMINAL_PREFERENCES)}>
        {t('settings.resetTerminal')}
      </Button>
    </div>
  </section>
}
