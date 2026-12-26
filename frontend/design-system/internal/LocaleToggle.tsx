import { connectRadioGroup } from './elements.js'
import { useHarborLocale, useT, type HarborLocale } from './i18n.js'

export interface LocaleToggleProps {
  readonly value?: HarborLocale
  readonly onChange?: (locale: HarborLocale) => void
  readonly className?: string
}

export function LocaleToggle({ value, onChange, className = '' }: LocaleToggleProps) {
  const hook = useHarborLocale()
  const t = useT()
  const active = value ?? hook.locale
  const handleSelect = onChange ?? hook.setLocale

  return (
    <div
      ref={connectRadioGroup} role="radiogroup"
      aria-label={t('locale.ariaLabel')}
      className={`hb-theme-toggle${className ? ` ${className}` : ''}`}
    >
      <button
        type="button"
        role="radio"
        tabIndex={active === 'zh' ? 0 : -1}
        aria-checked={active === 'zh'}
        className={`hb-theme-toggle__btn${active === 'zh' ? ' hb-theme-toggle__btn--active' : ''}`}
        onClick={() => handleSelect('zh')}
        title={t('locale.zhTitle')}
      >
        <span>{t('locale.zh')}</span>
      </button>
      <button
        type="button"
        role="radio"
        tabIndex={active === 'en' ? 0 : -1}
        aria-checked={active === 'en'}
        className={`hb-theme-toggle__btn${active === 'en' ? ' hb-theme-toggle__btn--active' : ''}`}
        onClick={() => handleSelect('en')}
        title={t('locale.enTitle')}
      >
        <span>{t('locale.en')}</span>
      </button>
    </div>
  )
}
