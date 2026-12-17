import { describe, expect, it } from 'vitest'
import {
  EN_MESSAGES,
  ZH_MESSAGES,
  formatMessage,
  getLocale,
  initLocale,
  setLocale,
  subscribeLocale,
  t,
  toggleLocale,
  type I18nKey
} from '../../../../frontend/design-system/internal/i18n.js'

function extractPlaceholders(template: string): string[] {
  const matches = template.matchAll(/\{([a-zA-Z0-9_]+)\}/g)
  const names = new Set<string>()
  for (const match of matches) {
    if (match[1]) names.add(match[1])
  }
  return Array.from(names).sort()
}

describe('design-system i18n dictionary parity', () => {
  it('has identical sorted key sets between EN_MESSAGES and ZH_MESSAGES', () => {
    const enKeys = Object.keys(EN_MESSAGES).sort()
    const zhKeys = Object.keys(ZH_MESSAGES).sort()
    expect(zhKeys).toEqual(enKeys)
    expect(enKeys.length).toBeGreaterThan(0)
  })

  it('has non-empty values for every key in both English and Chinese', () => {
    for (const key of Object.keys(EN_MESSAGES) as I18nKey[]) {
      expect(EN_MESSAGES[key].trim().length, `EN_MESSAGES["${key}"] should be non-empty`).toBeGreaterThan(0)
      expect(ZH_MESSAGES[key].trim().length, `ZH_MESSAGES["${key}"] should be non-empty`).toBeGreaterThan(0)
    }
  })

  it('has matching {param} placeholders between English and Chinese for every key', () => {
    for (const key of Object.keys(EN_MESSAGES) as I18nKey[]) {
      const enParams = extractPlaceholders(EN_MESSAGES[key])
      const zhParams = extractPlaceholders(ZH_MESSAGES[key])
      expect(zhParams, `Placeholder mismatch for key "${key}"`).toEqual(enParams)
    }
  })
})

describe('design-system i18n controller', () => {
  it('switches cleanly between zh and en and notifies subscribers', () => {
    const initial = initLocale()
    expect(initial === 'zh' || initial === 'en').toBe(true)
    expect(getLocale()).toBe(initial)

    setLocale('en')
    expect(getLocale()).toBe('en')

    const seen: string[] = []
    const unsub = subscribeLocale((next) => seen.push(next))

    expect(setLocale('zh')).toBe('zh')
    expect(getLocale()).toBe('zh')
    expect(toggleLocale()).toBe('en')
    expect(getLocale()).toBe('en')

    unsub()
    expect(seen).toEqual(['zh', 'en'])
  })

  it('interpolates parameters cleanly in both locales', () => {
    expect(formatMessage('Hello {name}, {count} items', { name: 'Harbor', count: 3 })).toBe(
      'Hello Harbor, 3 items'
    )
    expect(t('reasoning.thoughtSeconds', { seconds: '1.5' }, 'en')).toBe('Thought for 1.5s')
    expect(t('reasoning.thoughtSeconds', { seconds: '1.5' }, 'zh')).toBe('思考了 1.5s')
    expect(t('chat.sessionEndedBanner', undefined, 'zh')).toBe('当前会话已结束，无法继续发送消息。')
    expect(t('chat.sessionEndedBanner', undefined, 'en')).toBe(
      'This session has ended and can no longer receive messages.'
    )
  })
})
