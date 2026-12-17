import { expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInteractions, interactionAnswer } from '../../../../core/session/internal/interactions.js'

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

it('validates every choice and permits a bare checkpoint confirmation', () => {
  const card = { id: 'r', kind: 'confirm' as const, text: 'Deploy?',
    choices: [{ question: 'Where?', options: ['local', 'test'] }] }
  const reply = { sessionId: 's', requestId: 'r', action: 'confirm' as const }
  expect(() => interactionAnswer(card, reply)).toThrow('请回答全部问题')
  expect(() => interactionAnswer(card, { ...reply, selections: [2] })).toThrow('选项已变更')
  expect(interactionAnswer(card, { ...reply, selections: [1] })).toBe('Where? → test')
  expect(interactionAnswer(card, { ...reply, selections: ['custom'] })).toBe('Where? → custom')
  expect(interactionAnswer({ ...card, choices: [], checkpoint: true }, reply)).toBe('')
})

it('keeps discussion open, then rejects or accepts a review exactly once', async () => {
  const store = createInteractions(':memory:')
  const sessionId = 's'
  const send = vi.fn(async () => {})
  try {
    const requestId = store.request({ sessionId, kind: 'confirm', text: 'Proceed?' })
    const input = { sessionId, requestId }
    await store.respond({ ...input, action: 'discuss', note: 'why?' }, send)
    expect(send).toHaveBeenCalledWith(expect.stringContaining('why?'), true)
    expect(store.pending(sessionId)?.id).toBe(requestId)
    const review = { sessionId, kind: 'review' as const, text: 'Ready' }
    expect(() => store.request({ ...review, replace: requestId })).toThrow('已有待处理请求')
    store.remove(sessionId)
    const reject = { sessionId, requestId: store.request(review), action: 'reject' as const }
    await expect(store.respond(reject, send)).rejects.toThrow('请填写回答')
    await store.respond({ ...reject, note: 'fix' }, send)
    expect(send).toHaveBeenLastCalledWith(expect.stringContaining('fix'), false)
    const accept = { sessionId, requestId: store.request(review), action: 'accept' as const }
    await store.respond(accept, send)
    await expect(store.respond(accept, send)).rejects.toThrow('请求已处理')
    expect(send).toHaveBeenCalledTimes(2)
  } finally {
    store.close()
  }
})

it('rolls back replacement when a new card cannot be serialized', () => {
  const store = createInteractions(':memory:')
  try {
    const card = { sessionId: 's', kind: 'confirm' as const, text: 'original' }
    const replace = store.request(card)
    const choices = [{ question: 'where', options: ['local'], toJSON() { throw Error('invalid choices') } }]
    expect(() => store.request({ ...card, replace, choices })).toThrow('invalid choices')
    expect(store.pending('s')?.id).toBe(replace)
  } finally {
    store.close()
  }
})
