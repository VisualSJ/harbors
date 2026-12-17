import { expect, it, vi } from 'vitest'
import type { AgentEvent, AgentEventEnvelope, SessionRecord } from '@harbor/contracts'
import { createExecutionPort } from '../../../../server/bootstrap/internal/execution-port.js'

function fixture(stoppedByUser?: (id: string, seq: number) => boolean) {
  const events: AgentEventEnvelope[] = []
  const emit = (event: AgentEvent) => events.push({
    sessionId: 'p', workspaceId: 'w', seq: events.length + 1, timestampMs: events.length, event
  })
  const release = vi.fn()
  const send = vi.fn(async () => {})
  const readLatestSummary = vi.fn().mockReturnValue({ ok: true, value: { assistantReply: 'E2 result' } })
  const acquire = vi.fn(() => release)
  const session = vi.fn((): SessionRecord | undefined => ({ status: 'idle', botId: 'owner' }) as SessionRecord)
  const port = createExecutionPort({
    stoppedByUser,
    storage: { latestAgentEvent: (id, type, through = Infinity) =>
      events.findLast(e => e.sessionId === id && e.event.type === type && e.seq <= through) },
    supervisor: { readLatestSummary, hibernate: vi.fn(), hasLiveSession: vi.fn() },
    session,
    acquire, start: vi.fn(async () => 'p'), send
  })
  return { port, session, emit, readLatestSummary, send, acquire, release }
}

it('correlates durable turn facts after a late E1 result without accepting a task', () => {
  const { port, emit, readLatestSummary } = fixture()
  emit({ type: 'turn.started', turnId: 'E1', userPrompt: 'first' })
  emit({ type: 'turn.started', turnId: 'E2', userPrompt: 'second' })
  emit({ type: 'turn.finished', turnId: 'E1', outcome: 'completed' })
  expect(port.inspect('p').status).toBe('running')
  expect(port.turnFinished!('p', 2)).toBe(false)
  expect(port.latestTurn!('p')?.finished).toBe(false)
  expect(readLatestSummary).not.toHaveBeenCalled()
  emit({ type: 'turn.finished', turnId: 'E2', outcome: 'completed' })
  expect(port.turnFinished!('p', 1)).toBe(false)
  expect(port.turnFinished!('p', 2)).toBe(true)
  expect(port.latestTurn!('p', 1)?.finished).toBe(true)
  expect(port.inspect('p')).toEqual({ status: 'finished', text: 'E2 result' })
  emit({ type: 'turn.finished', turnId: 'E1', outcome: 'failed' })
  expect(port.turnFinished!('p', 2)).toBe(true)
  expect(port.inspect('p')).toEqual({ status: 'finished', text: 'E2 result' })
  expect(readLatestSummary).toHaveBeenLastCalledWith('p', 4)
  expect(port).not.toHaveProperty('merge')
  expect(port).not.toHaveProperty('review')
})

it('keeps the execution lease until settlement, fences duplicates and never retries uncertainty', async () => {
  const { port, send, acquire, release } = fixture()
  let fail!: (e: Error) => void
  send.mockImplementationOnce(() => new Promise<void>((_, reject) => { fail = reject }))
  const guard = () => false
  const first = port.send('p', 'goal', guard)
  await expect(port.send('p', 'goal', guard)).rejects.toMatchObject({ uncertain: true })
  expect(send).toHaveBeenCalledWith('p', 'goal', guard)
  expect(release).not.toHaveBeenCalled()
  fail(Object.assign(Error('timeout'), { uncertain: true }))
  await expect(first).rejects.toMatchObject({ uncertain: true })
  expect(release).toHaveBeenCalledTimes(1)
  expect(() => port.checkResume!('p', 'other')).toThrow()
  acquire.mockImplementation(() => { throw Error('disabled') })
  await expect(port.send('p', 'new', guard)).rejects.toThrow('disabled')
  await expect(port.start('owner', 'new')).rejects.toThrow('disabled')
  expect(send).toHaveBeenCalledTimes(1)
})

it('reports waiting and failed execution facts independently of delivery or acceptance', () => {
  const { port, session, emit, send, readLatestSummary } = fixture()
  for (const status of ['waiting_input', 'waiting_approval'] as const) {
    session.mockReturnValueOnce({ status } as SessionRecord)
    expect(port.inspect('p')).toEqual({ status: 'waiting' })
  }
  emit({ type: 'turn.started', turnId: 'E3', userPrompt: 'synthetic' })
  emit({ type: 'turn.finished', turnId: 'E3', outcome: 'failed', errorMessage: 'stopped' })
  for (let i = 0; i < 2; i++) expect(port.inspect('p')).toEqual({ status: 'failed', text: 'stopped' })
  session.mockReturnValueOnce(undefined)
  expect(port.inspect('p').status).toBe('failed')
  expect(send).not.toHaveBeenCalled()
  expect(readLatestSummary).not.toHaveBeenCalled()
})

it('only treats an interruption recorded for this exact turn as a user stop', () => {
  const { port, emit } = fixture((id, seq) => id === 'p' && seq === 1)
  for (const turnId of ['one', 'two']) {
    emit({type:'turn.started', turnId, userPrompt:'work'})
    emit({type:'turn.finished', turnId, outcome:'interrupted'})
    expect(port.inspect('p').status).toBe(turnId === 'one' ? 'stopped' : 'failed')
  }
})
