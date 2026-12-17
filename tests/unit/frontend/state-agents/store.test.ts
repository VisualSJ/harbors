import { createHarborError, err, ok, type SessionRecord } from '@harbor/contracts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'
import { useAgentsStore } from '../../../../frontend/state-agents/index.js'

const SESSION: SessionRecord = {
  sessionId: 'sess-agent-1',
  workspaceId: 'ws-1',
  cwd: '/tmp/repo',
  title: 'antigravity',
  agentMode: 'structured',
  agentKind: 'antigravity',
  status: 'idle',
  cols: 120,
  rows: 34,
  createdAtMs: 1000,
  updatedAtMs: 1000
}

describe('useAgentsStore', () => {
  it('retains failed drafts and removes only sent IDs, including after tab changes', async () => {
    const state = useAgentsStore.getState
    const file = new File(['a'], 'a.txt')
    const meta = { id: 'one', name: file.name, kind: 'file' as const, mimeType: 'text/plain', size: 1 }
    vi.spyOn(sharedProtocolClient, 'uploadChatAttachment')
      .mockResolvedValueOnce(ok(meta)).mockResolvedValue(ok({ ...meta, id: 'two' }))
    vi.spyOn(sharedProtocolClient, 'call')
      .mockResolvedValueOnce(err(createHarborError('UNAVAILABLE', 'offline'))).mockResolvedValue(ok({}))
    await state().queueAttachment('s', file, false)
    const options = { attachments: [{ id: 'one' }] }
    expect(await state().sendTurn('s', '', options)).toBe(false)
    expect(state().draftsBySession.s).toHaveLength(1)
    const send = state().sendTurn('s', '', options)
    await state().queueAttachment('s', file, false)
    expect(await send).toBe(true)
    expect(state().draftsBySession.s?.map(d => d.meta?.id)).toEqual(['two'])
    const pending = state().queueAttachment('s', file, false)
    const signal = state().draftsBySession.s![1]!.controller.signal
    state().removeAgentSession('s')
    await pending
    expect(signal.aborted).toBe(true)
    expect(state().draftsBySession.s).toBeUndefined()
  })

  beforeEach(() => {
    useAgentsStore.getState().reset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('publishes a thousand-session bootstrap once and skips an unchanged reconnect snapshot', () => {
    const store = useAgentsStore.getState()
    const records = Array.from({ length: 1000 }, (_, i) => ({ ...SESSION, sessionId: 's' + i }))
    store.removeAgentSession('removed')
    const listener = vi.fn()
    const stop = useAgentsStore.subscribe(listener)
    try {
      store.seedFromSessions([...records, { ...SESSION, sessionId: 'removed' }])
      const initial = useAgentsStore.getState().bySession
      expect(listener).toHaveBeenCalledOnce()
      expect(Object.keys(initial)).toHaveLength(1000)
      expect(initial.removed).toBeUndefined()
      store.seedFromSessions(records.map(row => ({ ...row })))
      expect(listener).toHaveBeenCalledOnce()
      expect(useAgentsStore.getState().bySession).toBe(initial)
      store.seedFromSessions([{ ...records[0]!, status: 'exited' }, records[1]!])
      const changed = useAgentsStore.getState().bySession
      expect(listener).toHaveBeenCalledTimes(2)
      expect(changed.s0?.status).toBe('exited')
      expect(initial.s0?.status).toBe('idle')
      expect(changed.s1).toBe(initial.s1)
    } finally { stop() }
  })

  it('distinguishes an omitted legacy binding from an explicit CLI or session unbind', () => {
    const { seedFromSession } = useAgentsStore.getState()
    const terminal: SessionRecord = { ...SESSION, agentMode: 'pty', agentKind: 'codex' }
    seedFromSession({ ...terminal, externalSessionId: 'cli' })
    seedFromSession(terminal)
    expect(useAgentsStore.getState().bySession[terminal.sessionId]?.externalSessionId).toBe('cli')
    seedFromSession({ ...terminal, agentMode: 'none', agentKind: null, externalSessionId: null })
    expect(useAgentsStore.getState().bySession[terminal.sessionId]).toMatchObject({
      mode: 'none', agentKind: null, externalSessionId: null
    })
  })

  it('does not offer another project’s history during a refresh or after a failed request', async () => {
    const store = useAgentsStore.getState()
    vi.spyOn(sharedProtocolClient, 'call')
      .mockResolvedValueOnce(ok([{ externalSessionId: 'first' }]))
      .mockResolvedValueOnce(err(createHarborError('UNAVAILABLE', 'cannot list second project')))
    await store.loadExternalSessions('first')
    expect(useAgentsStore.getState().externalSessions).toHaveLength(1)
    const second = store.loadExternalSessions('second')
    expect(useAgentsStore.getState()).toMatchObject({
      externalWorkspaceId: 'second', loadingExternal: true, externalSessions: []
    })
    await second
    expect(useAgentsStore.getState()).toMatchObject({
      externalWorkspaceId: null, loadingExternal: false, externalSessions: [], error: 'cannot list second project'
    })
  })

  it('ignores late history responses from a previous project and after reset', async () => {
    const store = useAgentsStore.getState()
    let finish!: () => void
    const rpc = vi.spyOn(sharedProtocolClient, 'call')
      .mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve(ok([{ externalSessionId: 'first' }]))
      }))
      .mockResolvedValue(ok([{ externalSessionId: 'second' }]))
    const first = store.loadExternalSessions('a')
    await store.loadExternalSessions('b')
    finish()
    await first
    expect(rpc).toHaveBeenLastCalledWith('agent.listExternal', { workspaceId: 'b' })
    expect(useAgentsStore.getState()).toMatchObject({
      externalWorkspaceId: 'b', externalSessions: [{ externalSessionId: 'second' }]
    })
    const late = store.loadExternalSessions('b')
    store.reset()
    await late
    expect(useAgentsStore.getState()).toMatchObject({ externalWorkspaceId: null, externalSessions: [] })
  })

  it('keeps matching external IDs in other projects when an earlier import finishes', async () => {
    const store = useAgentsStore.getState()
    const previous = { workspaceId: SESSION.workspaceId, agentKind: 'codex', externalSessionId: 'same' }
    const other = { ...previous, workspaceId: 'second' }
    vi.spyOn(sharedProtocolClient, 'call')
      .mockResolvedValueOnce(ok([other]))
      .mockResolvedValueOnce(ok(SESSION))
    await store.loadExternalSessions('second')
    await store.importExternalSession(previous)
    expect(useAgentsStore.getState().externalSessions).toEqual([other])
  })

  it('ignores late catalog results from a previous refresh or daemon', async () => {
    const store = useAgentsStore.getState()
    let finish!: () => void
    vi.spyOn(sharedProtocolClient, 'call')
      .mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve(ok([{ kind: 'previous' }]))
      }))
      .mockResolvedValueOnce(ok([{ kind: 'current' }]))
      .mockResolvedValueOnce(err(createHarborError('UNAVAILABLE', 'old daemon')))
    const previous = store.loadCatalog()
    await store.loadCatalog()
    finish()
    await previous
    expect(useAgentsStore.getState().catalog).toEqual([{ kind: 'current' }])
    const late = store.loadCatalog()
    store.reset()
    await late
    expect(useAgentsStore.getState()).toMatchObject({ catalog: [], loadingCatalog: false, error: null })
  })

  it('rejects wrong-project and malformed replies before binding a session', async () => {
    const store = useAgentsStore.getState()
    const input = { workspaceId: 'other-workspace', agentKind: 'codex' }
    vi.spyOn(sharedProtocolClient, 'call')
      .mockResolvedValueOnce(ok({ session: SESSION }))
      .mockResolvedValueOnce(ok({ session: { workspaceId: input.workspaceId } }))
    expect(await store.createAgent(input)).toBeNull()
    expect(useAgentsStore.getState().error).toContain('agent.create')
    expect(await store.importExternalSession({ ...input, externalSessionId: 'previous' })).toBeNull()
    expect(useAgentsStore.getState().error).toContain('agent.importExternal')
    expect(useAgentsStore.getState().bySession).toEqual({})
  })

  it('preserves an unopened session update received before the create reply', async () => {
    const store = useAgentsStore.getState()
    vi.spyOn(sharedProtocolClient, 'call').mockResolvedValue(ok(SESSION))
    const creating = store.createAgent({ workspaceId: SESSION.workspaceId, agentKind: 'antigravity' })
    store.seedFromSession({ ...SESSION, status: 'exited', capabilities: ['archive'] })
    await creating
    expect(useAgentsStore.getState().bySession[SESSION.sessionId]).toMatchObject({ lastSeq: 0, status: 'exited' })
  })

  it('does not restore created or imported sessions after a store reset', async () => {
    const store = useAgentsStore.getState()
    const input = { workspaceId: SESSION.workspaceId, agentKind: 'codex' }
    vi.spyOn(sharedProtocolClient, 'call').mockResolvedValue(ok(SESSION))
    const creating = store.createAgent(input)
    const importing = store.importExternalSession({ ...input, externalSessionId: 'same' })
    store.reset()
    expect(await Promise.all([creating, importing])).toEqual([null, null])
    expect(useAgentsStore.getState().bySession).toEqual({})
  })

  it('exposes an unconfirmed write only on its session and clears it with the operation error', async () => {
    vi.spyOn(sharedProtocolClient, 'call').mockResolvedValue(err(createHarborError('OUTCOME_UNKNOWN', 'Check state')))
    const { sendTurn, clearSessionError, removeAgentSession, seedFromSession } = useAgentsStore.getState()
    seedFromSession({ ...SESSION, sessionId: 'a' })
    expect(await sendTurn('a', 'hello')).toBe(false)
    expect(useAgentsStore.getState().outcomeUnknownBySession).toEqual({ a: true })
    clearSessionError('a')
    expect(useAgentsStore.getState().outcomeUnknownBySession.a).toBe(false)
    await sendTurn('a', 'again')
    const before = useAgentsStore.getState()
    expect(before.bySession.a).toBeDefined()
    expect(before.busyBySession.a).toBe(false)
    expect(before.errorBySession.a).toBe('Check state')
    removeAgentSession('a')
    const after = useAgentsStore.getState()
    for (const fields of [after.bySession, after.busyBySession, after.errorBySession, after.outcomeUnknownBySession]) {
      expect(fields).not.toHaveProperty('a')
    }
  })

  it('stores exact error message in errorBySession when sendTurn fails and never swallows it', async () => {
    const spy = vi
      .spyOn(sharedProtocolClient, 'call')
      .mockResolvedValueOnce(
        err(createHarborError('CONFLICT', 'Structured agent session has already exited'))
      )

    const result = await useAgentsStore.getState().sendTurn('sess-agent-1', 'hello world')

    expect(result).toBe(false)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(useAgentsStore.getState().busyBySession['sess-agent-1']).toBe(false)
    expect(useAgentsStore.getState().error).toBe('Structured agent session has already exited')
    expect(useAgentsStore.getState().errorBySession['sess-agent-1']).toBe(
      'Structured agent session has already exited'
    )
  })

  it('clears errorBySession cleanly via clearSessionError and on subsequent successful sendTurn', async () => {
    vi.spyOn(sharedProtocolClient, 'call')
      .mockResolvedValueOnce(err(createHarborError('INTERNAL', 'RPC connection dropped')))
      .mockResolvedValueOnce(err(createHarborError('CONFLICT', 'Session busy')))
      .mockResolvedValueOnce(ok({ accepted: true }))

    await useAgentsStore.getState().sendTurn('sess-agent-1', 'first attempt')
    expect(useAgentsStore.getState().errorBySession['sess-agent-1']).toBe('RPC connection dropped')

    useAgentsStore.getState().clearSessionError('sess-agent-1')
    expect(useAgentsStore.getState().errorBySession['sess-agent-1']).toBeNull()
    expect(useAgentsStore.getState().error).toBeNull()

    await useAgentsStore.getState().sendTurn('sess-agent-1', 'second attempt')
    expect(useAgentsStore.getState().errorBySession['sess-agent-1']).toBe('Session busy')

    const okResult = await useAgentsStore.getState().sendTurn('sess-agent-1', 'third attempt')
    expect(okResult).toBe(true)
    expect(useAgentsStore.getState().errorBySession['sess-agent-1']).toBeNull()
  })

  it('updates configOptions on setConfigOption success and surfaces errors on failure', async () => {
    useAgentsStore.getState().seedFromSession(SESSION)
    vi.spyOn(sharedProtocolClient, 'call')
      .mockResolvedValueOnce(
        ok({
          sessionId: 'sess-agent-1',
          options: [
            {
              id: 'thought_level',
              name: 'Thinking Level',
              category: 'thought_level',
              type: 'select',
              currentValue: 'low',
              options: [
                { value: 'low', name: 'Low' },
                { value: 'high', name: 'High' }
              ]
            }
          ]
        })
      )
      .mockResolvedValueOnce(
        err(createHarborError('CONFLICT', 'Session has already exited'))
      )

    const okRes = await useAgentsStore
      .getState()
      .setConfigOption('sess-agent-1', 'thought_level', 'low')
    expect(okRes).toBe(true)
    expect(useAgentsStore.getState().updatingConfigBySession['sess-agent-1']).toBe(false)
    expect(
      useAgentsStore.getState().bySession['sess-agent-1']?.configOptions[0]?.currentValue
    ).toBe('low')

    const errRes = await useAgentsStore.getState().setConfigOption('sess-agent-1', 'mode', 'auto')
    expect(errRes).toBe(false)
    expect(useAgentsStore.getState().updatingConfigBySession['sess-agent-1']).toBe(false)
    expect(useAgentsStore.getState().errorBySession['sess-agent-1']).toBe(
      'Session has already exited'
    )
  })

  it('ignores a late hibernate acknowledgement after another client resumes or the daemon changes', async () => {
    const store = useAgentsStore.getState()
    store.seedFromSession(SESSION)
    vi.spyOn(sharedProtocolClient, 'call').mockResolvedValue(ok({}))
    const operation = store.hibernateSession(SESSION.sessionId)
    store.seedFromSession({ ...SESSION, status: 'running' })
    await operation
    expect(useAgentsStore.getState().bySession[SESSION.sessionId]?.status).toBe('running')
    const old = store.hibernateSession(SESSION.sessionId)
    store.reset()
    await old
    expect(useAgentsStore.getState().busyBySession).toEqual({})
  })
})
