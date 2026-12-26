import {
  TerminalIcon,
  getTerminalTheme,
  useHarborTheme,
  useT
} from '../../design-system/index.js'
import type { SettingField, SettingSection } from '../../plugin-api/index.js'
import {
  DEFAULT_TERMINAL_PREFERENCES,
  TERMINAL_FONTS,
  setTerminalPreferences,
  useTerminalPreferences
} from './terminal-preferences.js'
import './terminal.css'

export function useTerminalFields(): SettingField[] {
  const terminal = useTerminalPreferences()
  const t = useT()
  return [
    {
      key: 'font',
      type: 'select',
      label: 'settings.font',
      value: terminal.fontFamily,
      choices: Object.entries(TERMINAL_FONTS).map(([key, value]) => ({
        label: key === 'default' ? t('settings.defaultFont') : key,
        value
      })),
      change: (fontFamily) => setTerminalPreferences({ fontFamily })
    },
    {
      key: 'size',
      type: 'select',
      label: 'settings.size',
      value: terminal.fontSize,
      choices: Array.from({ length: 15 }, (_, i) => ({
        label: 10 + i + ' px',
        value: String(10 + i)
      })),
      change: (size) => setTerminalPreferences({ fontSize: Number(size) })
    },
    {
      key: 'palette',
      type: 'select',
      label: 'settings.palette',
      value: terminal.palette,
      choices: [
        { value: 'auto', label: t('settings.auto') },
        { value: 'dark', label: t('theme.dark') },
        { value: 'warm', label: t('theme.warm') }
      ],
      change: (palette) =>
        setTerminalPreferences({
          palette: palette === 'dark' || palette === 'warm' ? palette : 'auto'
        })
    }
  ]
}

export function TerminalPreview() {
  const t = useT()
  const { theme } = useHarborTheme()
  const terminal = useTerminalPreferences()
  const colors = getTerminalTheme(terminal.palette === 'auto' ? theme : terminal.palette)
  return (
    <section className="hb-settings-group">
      <div
        className="hb-terminal-sample"
        aria-label={t('settings.preview')}
        style={{
          fontFamily: terminal.fontFamily,
          fontSize: terminal.fontSize,
          background: colors.background,
          color: colors.foreground
        }}
      >
        <span style={{ color: colors.green }}>harbors</span>{' '}
        <span style={{ color: colors.blue }}>~/project</span>
        {' $ '}git status
        <br />
        <span style={{ color: colors.yellow }}>main</span>
        {' · '}AaBb 0123
        <span aria-hidden style={{ color: colors.cursor }}>
          {' '}
          ▍
        </span>
      </div>
      <p>{t('settings.fontHint')}</p>
      <div className="hb-pref-actions">
        <v-button className="hb-btn hb-btn--ghost hb-btn--md" onClick={() => setTerminalPreferences(DEFAULT_TERMINAL_PREFERENCES)}>
          {t('settings.resetTerminal')}
        </v-button>
      </div>
    </section>
  )
}

export const terminalSection: SettingSection = {
  id: 'terminal',
  group: 'device',
  label: 'nav.terminal',
  keywords: 'font size palette 字体 字号 配色',
  navigation: { group: { label: 'prefs.general', order: 10 }, order: 30, icon: TerminalIcon },
  offline: true,
  useFields: useTerminalFields,
  Page: TerminalPreview
}
