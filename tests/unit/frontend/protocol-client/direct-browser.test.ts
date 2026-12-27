import { afterEach, expect, it, vi } from 'vitest'
import { supportsLocalIce, watchNetwork } from '../../../../frontend/protocol-client/internal/direct-browser.js'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('gates native mDNS and coalesces Android link changes and iOS foreground events', () => {
  vi.useFakeTimers()
  const connection = Object.assign(new EventTarget(), { type: 'cellular' })
  const page = Object.assign(new EventTarget(), { hidden: false })
  const browser = { connection, userAgent: 'Android Chrome/159', onLine: true }
  vi.stubGlobal('navigator', browser)
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('document', page)
  expect(supportsLocalIce()).toBe(true)
  browser.userAgent = 'iPhone CriOS/159 Safari'
  expect(supportsLocalIce()).toBe(false)
  const retry = vi.fn()
  const close = watchNetwork(retry)
  connection.type = 'wifi'
  connection.dispatchEvent(new Event('change'))
  window.dispatchEvent(new Event('online'))
  vi.advanceTimersByTime(1000)
  expect(retry).toHaveBeenCalledTimes(1)
  page.hidden = true
  page.dispatchEvent(new Event('visibilitychange'))
  vi.advanceTimersByTime(13000)
  expect(retry).toHaveBeenCalledTimes(1)
  page.hidden = false
  page.dispatchEvent(new Event('visibilitychange'))
  vi.advanceTimersByTime(1000)
  expect(retry).toHaveBeenCalledTimes(2)
  window.dispatchEvent(new Event('online'))
  close?.()
  vi.advanceTimersByTime(13000)
  expect(retry).toHaveBeenCalledTimes(2)
})
