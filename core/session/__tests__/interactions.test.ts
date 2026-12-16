import { expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInteractions } from '../internal/interactions.js'

it('recovers pending input, rejects stale replies and never repeats a concurrent send', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'harbor-cards-'))
  const file = join(dir, 'session.db')
  let store = createInteractions(file)
  try {
    const sessionId = 'chat'
    const question = { sessionId, kind: 'confirm' as const, text: 'Where?' }
    const old = store.request(question)
    const requestId = store.request({ ...question, replace: old, text: 'Which environment?' })
    store.close()
    store = createInteractions(file)
    expect(store.pending(sessionId)?.id).toBe(requestId)
    const input = { sessionId, requestId, action: 'confirm' as const, note: 'Local' }
    const send = vi.fn(async () => {})
    await expect(store.respond({ ...input, requestId: old }, send)).rejects.toThrow()
    await expect(store.respond({ ...input, action: 'accept' }, send)).rejects.toThrow()
    send.mockRejectedValueOnce(Error('offline'))
    await expect(store.respond(input, send)).rejects.toThrow('offline')
    expect(store.pending(sessionId)?.busy).toBe(false)
    const first = store.respond(input, send)
    await expect(store.respond(input, send)).rejects.toThrow()
    await first
    expect(send).toHaveBeenCalledTimes(2)
    expect(store.pending(sessionId)).toBeUndefined()
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
