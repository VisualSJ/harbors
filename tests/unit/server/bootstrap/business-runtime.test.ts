import { expect, it, vi } from 'vitest'
import { createBusinessRuntime } from '../../../../server/bootstrap/internal/business-runtime.js'

it('rejects duplicate registrations, unwinds failed activation and fences stale callbacks', () => {
  const cleanup = vi.fn()
  const tick = vi.fn()
  let duplicate = true
  let late!: () => void
  const runtime = createBusinessRuntime([{
    id: 'task', activate(scope) {
      scope.cleanup(cleanup)
      scope.job('one', tick)
      late = () => scope.job('two', tick)
      if (duplicate) scope.job('one', tick)
    }
  }])
  expect(() => runtime.setEnabled('task', true)).toThrow('Duplicate')
  expect(runtime.available('task')).toBe(false)
  expect(cleanup).toHaveBeenCalledTimes(1)
  duplicate = false
  runtime.setEnabled('task', true)
  runtime.setEnabled('task', true)
  expect(late).toThrow('closed')
  runtime.tick()
  runtime.setEnabled('task', false)
  runtime.tick()
  expect(tick).toHaveBeenCalledTimes(1)
  expect(cleanup).toHaveBeenCalledTimes(2)
  expect(() => runtime.setEnabled('bot', true)).toThrow('Unknown')
  runtime.close()
  expect(() => runtime.setEnabled('task', true)).toThrow()
})

it('checks owner, host and version and does not let an old release affect a new lease', () => {
  const host = () => createBusinessRuntime([
    { id: 'bot', activate: scope => scope.provide('bot.execute', 1) },
    { id: 'task', activate: scope => scope.provide('bot.execute', 1) }
  ])
  const a = host()
  const b = host()
  a.setEnabled('bot', true)
  expect(() => a.setEnabled('task', true)).toThrow('Invalid provider')
  expect(b.supports('bot.execute', 1)).toBe(false)
  expect(() => a.acquire('bot.execute', 2)).toThrow('incompatible')
  const old = a.acquire('bot.execute', 1)
  old()
  a.setEnabled('bot', false)
  expect(a.supports('bot.execute', 1)).toBe(false)
  a.setEnabled('bot', true)
  const release = a.acquire('bot.execute', 1)
  old()
  expect(() => a.setEnabled('bot', false)).toThrow('in progress')
  release()
  a.close()
  b.close()
})
