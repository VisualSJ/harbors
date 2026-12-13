import { useState } from 'react'
import {
  Button, DEFAULT_TERMINAL_PREFERENCES, Field, LocaleToggle, Modal, PaletteIcon,
  SegmentedControl, Select, SettingsIcon, TERMINAL_FONTS, TerminalIcon, ThemeToggle,
  getTerminalTheme, setTerminalPreferences, useHarborTheme, useT, useTerminalPreferences
} from '../../design-system/index.js'
import './settings.css'

interface Props {
  readonly onConnection?: () => void
}

export function SettingsPanel({ onConnection }: Props) {
  const [open, setOpen] = useState(false)
  const t = useT()
  const { theme } = useHarborTheme()
  const terminal = useTerminalPreferences()
  const colors = getTerminalTheme(terminal.palette === 'auto' ? theme : terminal.palette)
  const fonts = Object.entries(TERMINAL_FONTS).map(([key, value]) => ({
    label: key === 'default' ? t('settings.defaultFont') : key, value
  }))

  return <>
    <Button variant="ghost" size="sm" title={t('settings.title')} aria-label={t('settings.title')}
      onClick={() => setOpen(true)}>
      <SettingsIcon size={16} aria-hidden />
      <span className="hb-settings-label">{t('settings.title')}</span>
    </Button>
    <Modal open={open} title={t('settings.title')} subtitle={t('settings.scope')}
      size="md" onClose={() => setOpen(false)} footer={<>
        {onConnection && <Button variant="ghost" onClick={() => { setOpen(false); onConnection() }}>
          {t('conn.settings')}
        </Button>}
        <Button variant="primary" onClick={() => setOpen(false)}>{t('common.close')}</Button>
      </>}>
      <section className="hb-settings-group">
        <h3><PaletteIcon size={16} aria-hidden />{t('settings.appearance')}</h3>
        <div className="hb-settings-grid">
          <Field label={t('locale.ariaLabel')}><LocaleToggle /></Field>
          <Field label={t('theme.ariaLabel')}><ThemeToggle /></Field>
        </div>
      </section>
      <section className="hb-settings-group">
        <div className="hb-settings-heading">
          <h3><TerminalIcon size={16} aria-hidden />{t('nav.terminal')}</h3>
          <Button variant="ghost" size="sm" onClick={() => setTerminalPreferences(DEFAULT_TERMINAL_PREFERENCES)}>
            {t('settings.resetTerminal')}
          </Button>
        </div>
        <div className="hb-settings-grid">
          <Field label={t('settings.font')} htmlFor="terminal-font">
            <Select id="terminal-font" ariaLabel={t('settings.font')} options={fonts}
              value={terminal.fontFamily} onValueChange={fontFamily => setTerminalPreferences({ fontFamily })} />
          </Field>
          <Field label={t('settings.size')} htmlFor="terminal-size">
            <Select id="terminal-size" ariaLabel={t('settings.size')} value={String(terminal.fontSize)}
              options={Array.from({ length: 15 }, (_, i) => ({ label: (10 + i) + ' px', value: String(10 + i) }))}
              onValueChange={value => setTerminalPreferences({ fontSize: Number(value) })} />
          </Field>
        </div>
        <Field label={t('settings.palette')}>
          <SegmentedControl fullWidth ariaLabel={t('settings.palette')} value={terminal.palette}
            onChange={palette => setTerminalPreferences({ palette })}
            options={[
              { value: 'auto', label: t('settings.auto') },
              { value: 'dark', label: t('theme.dark') },
              { value: 'warm', label: t('theme.warm') }
            ]} />
        </Field>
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
      </section>
    </Modal>
  </>
}
