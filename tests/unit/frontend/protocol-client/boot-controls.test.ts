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
