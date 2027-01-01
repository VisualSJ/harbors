// @vitest-environment happy-dom
import { it, expect, vi, afterEach } from 'vitest'
import { offer, review, recover } from '../../../../frontend/protocol-client/internal/boot-controls.js'
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})
it('distinguishes live decisions and rejects substituted, stale, cancelled and missing approvals', async () => {
  const confirm = vi.fn(() => true)
  vi.stubGlobal('confirm', confirm)
  const p = { sessionId: 's', requestId: 'r', decision: 'allow' }
  const pending = {
    sessionId: 's',
    pendingApprovals: [
      {
        sessionId: 's',
        event: { type: 'approval.requested', requestId: 'r', action: 'write', title: 'file' }
      }
    ]
  }
  const get = vi.fn(async (): Promise<unknown> => pending)
  const run = () => review('agent.approve', p, get, () => true)
  expect(await run()).toBe(true)
  expect(confirm.mock.calls.flat().join()).toContain('ALLOW')
  p.decision = 'deny'
  expect(await run()).toBe(true)
  expect(confirm.mock.calls.flat().join()).toContain('DENY')
  const swapped = structuredClone(pending)
  swapped.pendingApprovals[0]!.event.action = 'delete'
  get.mockResolvedValueOnce(pending).mockResolvedValueOnce(swapped)
  expect(await run()).toBe(false)
  get.mockResolvedValueOnce(pending).mockResolvedValueOnce({ sessionId: 's' })
  expect(await run()).toBe(false)
  get.mockResolvedValueOnce({ sessionId: 'other' })
  expect(await run()).toBe(false)
  confirm.mockReturnValue(false)
  expect(await run()).toBe(false)
  p.decision = 'malformed'
  expect(await run()).toBe(false)
  const config = { ...p, values: { model: 'secret', effort: 'secret' } }
  await review('settings.save', config, get, () => true)
  expect(confirm.mock.calls.flat().join()).toContain('effort, model')
  expect(confirm.mock.calls.flat().join()).not.toContain('secret')
})
it('only retries transient closes with bounded delay', () => {
  vi.useFakeTimers()
  sessionStorage.clear()
  const reload = vi.fn()
  vi.stubGlobal('location', { reload })
  for (const code of [4003, 4001, 1000, 4002]) recover(code)
  expect(vi.getTimerCount()).toBe(0)
  recover(1012)
  vi.advanceTimersByTime(1499)
  expect(reload).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  expect(reload).toHaveBeenCalledOnce()
  sessionStorage.setItem('harbor.boot.retry', '5')
  recover(1006)
  expect(vi.getTimerCount()).toBe(0)
})
it('requires a second visible action and revokes download URLs', () => {
  vi.useFakeTimers()
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:local')
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  for (const value of [null, 'http://x', 'https://user:pw@x', {}, 'https://x/' + 'x'.repeat(2048)])
    offer(value, () => true)
  expect(document.querySelector('dialog')).toBeNull()
  offer('https://example.invalid', () => true)
  offer('https://other.invalid', () => true)
  expect(document.querySelector('a')!.hostname).toBe('example.invalid')
  document.querySelector('button')!.click()
  for (const name of ['a.txt', 'b.exe']) {
    offer({ name, blob: new Blob(['ok']) }, () => false)
    const a = document.querySelector('a')!
    expect(a.download).toBe(name === 'a.txt' ? name : name + '.bin')
    const e = new MouseEvent('click', { cancelable: true })
    a.onclick!(e as PointerEvent)
    expect(e.defaultPrevented).toBe(true)
    vi.advanceTimersByTime(1000)
  }
  expect(revoke).toHaveBeenCalledTimes(2)
  offer('https://example.invalid', () => true)
  const e = new MouseEvent('click', { cancelable: true })
  document.querySelector('a')!.onclick!(e as PointerEvent)
  expect(e.defaultPrevented).toBe(false)
})

it('charges reload once even when online wins, stops after five starts or sixty seconds', () => {
  vi.useFakeTimers()
  sessionStorage.clear()
  const reload = vi.fn()
  const pause = vi.fn()
  vi.stubGlobal('location', { reload })
  for (let i = 1; i <= 5; i++) {
    recover(1006, pause)
    window.dispatchEvent(new Event('online'))
    document.dispatchEvent(new Event('visibilitychange'))
    vi.advanceTimersByTime(1600)
    expect(reload).toHaveBeenCalledTimes(i)
  }
  recover(1013, pause)
  expect(pause).toHaveBeenCalledOnce()
  vi.advanceTimersByTime(1800000)
  expect(reload).toHaveBeenCalledTimes(5)
  sessionStorage.setItem('harbor.boot.retry', JSON.stringify([Date.now() - 59999, 1]))
  recover(4005, pause)
  vi.advanceTimersByTime(1)
  expect(pause).toHaveBeenCalledTimes(2)
  expect(reload).toHaveBeenCalledTimes(5)
})

it('never reloads with invalid persistence or in background', () => {
  vi.useFakeTimers()
  const reload = vi.fn()
  const pause = vi.fn()
  vi.stubGlobal('location', { reload })
  sessionStorage.clear()
  const visibility = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  recover(1006, pause)
  window.dispatchEvent(new Event('online'))
  vi.advanceTimersByTime(30000)
  expect(reload).not.toHaveBeenCalled()
  visibility.mockReturnValue(false)
  document.dispatchEvent(new Event('visibilitychange'))
  expect(reload).toHaveBeenCalledOnce()
  for (const value of ['[0,-1]', '[-1,0]', '[1.5,0]', '[0,0.4]', '[0,9]', '[9999999999999,0]']) {
    sessionStorage.setItem('harbor.boot.retry', value)
    recover(1006, pause)
  }
  expect(pause).toHaveBeenCalledTimes(6)
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {} })
  recover(1006, pause)
  vi.advanceTimersByTime(1500)
  expect(pause).toHaveBeenCalledTimes(7)
  expect(reload).toHaveBeenCalledOnce()
})

it('ignores a timer callback already queued when online reloads', () => {
  vi.useFakeTimers()
  sessionStorage.clear()
  const reload = vi.fn()
  const timers = vi.spyOn(globalThis, 'setTimeout')
  recover(1012, vi.fn(), reload)
  const queued = timers.mock.lastCall![0] as () => void
  window.dispatchEvent(new Event('online'))
  queued()
  expect(reload).toHaveBeenCalledOnce()
})

it('keeps the deadline through repeated automatic reloads, separates fresh navigation and rejects future clocks', async () => {
  const { reloadDeadline } = await import('../../../../frontend/protocol-client/internal/boot-controls.js')
  const key = 'harbor.boot.retry'
  const nav = vi.spyOn(performance, 'getEntriesByType').mockReturnValue([])
  sessionStorage.clear()
  expect(reloadDeadline()).toBe(Infinity)
  sessionStorage.setItem(key, JSON.stringify([Date.now() + 100000, 1]))
  expect(reloadDeadline()).toBe(0)
  sessionStorage.setItem(key, JSON.stringify([Date.now() - 100000, 1]))
  const deadline = reloadDeadline()
  expect(deadline).toBeLessThan(Date.now())
  expect(reloadDeadline()).toBe(deadline)
  nav.mockReturnValue([{ type: 'navigate' } as PerformanceNavigationTiming])
  sessionStorage.setItem(key, JSON.stringify([0, 5]))
  expect(reloadDeadline()).toBe(Infinity)
  expect(sessionStorage.getItem(key)).toBeNull()
})

it('bounds manual cooldown to the next reload and tolerates unusable storage and clocks', async () => {
  const { manualRetryGate } = await import('../../../../frontend/protocol-client/internal/boot-controls.js')
  vi.useFakeTimers()
  const nav = vi.spyOn(performance, 'getEntriesByType').mockReturnValue([])
  const key = 'harbor.boot.manual'
  sessionStorage.clear()
  sessionStorage.setItem('harbor.boot.retry', '[123,5]')
  expect(manualRetryGate()()).toBe(true)
  const next = manualRetryGate()
  expect(sessionStorage.getItem(key)).toBeNull()
  vi.advanceTimersByTime(275)
  expect(next()).toBe(false)
  vi.advanceTimersByTime(375)
  expect(next()).toBe(false)
  vi.advanceTimersByTime(350)
  expect(next()).toBe(true)
  expect(sessionStorage.getItem('harbor.boot.retry')).toBe('[123,5]')
  for (const raw of ['broken', String(Date.now() + 1)]) {
    sessionStorage.setItem(key, raw)
    expect(manualRetryGate()()).toBe(true)
  }
  nav.mockReturnValue([{type:'navigate'} as PerformanceNavigationTiming])
  expect(manualRetryGate()()).toBe(true)
  nav.mockReturnValue([])
  vi.stubGlobal('location', { hash: '#pair=fixture' })
  expect(manualRetryGate()()).toBe(true)
  sessionStorage.clear()
  vi.stubGlobal('sessionStorage', { getItem() { throw Error('blocked') }, setItem() { throw Error('quota') } })
  expect(manualRetryGate()()).toBe(true)
})

it('limits direct opening to explicitly remembered origins, live clicks and this connection', () => {
  const origins = new Set<string>()
  const activation = { isActive: true }
  vi.stubGlobal('navigator', { language: 'zh-CN', userActivation: activation })
  const open = vi.spyOn(window, 'open').mockImplementation(() => { activation.isActive = false; return null })
  const url = 'https://docs.example.invalid/first?x=1'
  offer(url, () => true, origins)
  const remember = document.querySelector('input')!
  expect(remember.checked).toBe(false)
  remember.checked = true
  document.querySelector('a')!.onclick!(new MouseEvent('click') as PointerEvent)
  expect([...origins]).toEqual(['https://docs.example.invalid'])
  offer(url + '#next', () => true, origins)
  expect(open).toHaveBeenCalledWith(url + '#next', '_blank', 'noopener,noreferrer')
  expect(document.querySelector('dialog')).toBeNull()
  for (const [href, grants, gesture] of [
    [url, origins, false], [url, new Set<string>(), true],
    ['https://docs.example.invalid:8443/', origins, true],
    ['https://sub.docs.example.invalid/', origins, true], [url, undefined, true]
  ] as const) {
    activation.isActive = gesture
    offer(href, () => true, grants)
    expect(document.querySelector('dialog')).toBeTruthy()
    document.querySelector('dialog')!.close()
  }
  offer(url, () => false, origins)
  expect(document.querySelector('dialog')).toBeNull()
  expect(open).toHaveBeenCalledOnce()
})

it('keeps HTTP copy-only, and never remembers a cancelled or expired link', async () => {
  const origins = new Set<string>()
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { language: 'en', clipboard: { writeText } })
  offer('http://example.invalid/', () => true, origins)
  expect(document.querySelector('a, input')).toBeNull()
  document.querySelectorAll('button')[1]!.click()
  await Promise.resolve()
  expect(writeText).toHaveBeenCalledWith('http://example.invalid/')
  document.querySelector('dialog')!.close()
  let live = true
  offer('https://example.invalid/', () => live, origins)
  document.querySelector('input')!.checked = true
  live = false
  const click = new MouseEvent('click', { cancelable: true })
  document.querySelector('a')!.onclick!(click as PointerEvent)
  expect(click.defaultPrevented).toBe(true)
  expect(origins.size).toBe(0)
})

it.each(['zh-CN', 'en'])('falls back to selectable text on denied clipboard access (%s)', async language => {
  let live = true
  const writeText = vi.fn().mockRejectedValue(Error('clipboard denied'))
  vi.stubGlobal('navigator', { language, clipboard: { writeText } })
  const url = 'http://example.invalid/path'
  offer(url, () => live, new Set())
  const copy = document.querySelectorAll('button')[1]!
  const click = () => copy.onclick!(new MouseEvent('click') as PointerEvent)
  await click()
  expect(document.activeElement?.textContent).toBe(url)
  expect(copy.textContent).toBe(language === 'en' ? 'Copy manually' : '请手动复制')
  writeText.mockResolvedValueOnce(undefined)
  await click()
  expect(copy.textContent).toBe(language === 'en' ? 'Copied' : '已复制')
  const pending = click()
  document.querySelector('dialog')!.close()
  await pending
  live = false
  await click()
  expect(writeText).toHaveBeenCalledTimes(3)
})

it('shows the native link on popup exceptions but never prompts twice if activation is retained', () => {
  vi.stubGlobal('navigator', { language: 'zh', userActivation: { isActive: true } })
  const open = vi.spyOn(window, 'open').mockReturnValue(null)
  const url = 'https://docs.example.invalid'
  const grants = new Set([url])
  offer(url, () => true, grants)
  expect(open).toHaveBeenCalledOnce()
  expect(document.querySelector('dialog')).toBeNull()
  open.mockImplementationOnce(() => { throw Error('restricted') })
  offer(url, () => true, grants)
  expect(document.querySelector('a')?.href).toBe(url + '/')
  document.querySelector('dialog')!.close()
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:file')
  offer({ name: 'data.txt', blob: new Blob(['ok']) }, () => true)
  const click = new MouseEvent('click', { cancelable: true })
  document.querySelector('a')!.onclick!(click as PointerEvent)
  expect(click.defaultPrevented).toBe(false)
})
