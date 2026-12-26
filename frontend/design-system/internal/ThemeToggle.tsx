import { connectRadioGroup } from './elements.js'
import { useT } from './i18n.js'
import { useHarborTheme, type HarborTheme } from './theme.js'

export interface ThemeToggleProps {
  readonly value?: HarborTheme
  readonly onChange?: (theme: HarborTheme) => void
  readonly className?: string
}

function MoonIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M13.5 9.8A5.8 5.8 0 0 1 6.2 2.5a5.8 5.8 0 1 0 7.3 7.3Z" />
    </svg>
  )
}

function SunIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="3" />
      <path d="M8 1.75v1.3M8 12.95v1.3M3.58 3.58l.92.92M11.5 11.5l.92.92M1.75 8h1.3M12.95 8h1.3M3.58 12.42l.92-.92M11.5 4.5l.92-.92" />
    </svg>
  )
}

export function ThemeToggle({ value, onChange, className = '' }: ThemeToggleProps) {
  const hook = useHarborTheme()
  const t = useT()
  const active = value ?? hook.theme
  const handleSelect = onChange ?? hook.setTheme

  return (
    <div
      ref={connectRadioGroup} role="radiogroup"
      aria-label={t('theme.ariaLabel')}
      className={`hb-theme-toggle${className ? ` ${className}` : ''}`}
    >
      <button
        type="button"
        role="radio"
        tabIndex={active === 'dark' ? 0 : -1}
        aria-checked={active === 'dark'}
        className={`hb-theme-toggle__btn${active === 'dark' ? ' hb-theme-toggle__btn--active' : ''}`}
        onClick={() => handleSelect('dark')}
        title={t('theme.darkTitle')}
      >
        <span aria-hidden="true" className="hb-theme-preview" data-theme="dark" />
        <MoonIcon />
        <span>{t('theme.graphite')}</span>
      </button>
      <button
        type="button"
        role="radio"
        tabIndex={active === 'warm' ? 0 : -1}
        aria-checked={active === 'warm'}
        className={`hb-theme-toggle__btn${active === 'warm' ? ' hb-theme-toggle__btn--active' : ''}`}
        onClick={() => handleSelect('warm')}
        title={t('theme.warmTitle')}
      >
        <span aria-hidden="true" className="hb-theme-preview" data-theme="warm" />
        <SunIcon />
        <span>{t('theme.pearl')}</span>
      </button>
    </div>
  )
}
