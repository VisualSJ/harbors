import { ok, RPC_METHOD, type Result, type SessionRecord } from '@harbor/contracts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'
import {
  dispatchPtyData,
  subscribePtyChunks,
  subscribeRemoteSessionEvent,
  useTerminalsStore
} from '../../../../frontend/state-terminals/index.js'

const SESSION_A: SessionRecord = {
  sessionId: 'sess-a',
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

const SESSION_B: SessionRecord = {
  ...SESSION_A,
  sessionId: 'sess-b',
  title: 'shell',
  agentMode: 'none',
  agentKind: null
}

describe('workbench views and connection generations', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    useTerminalsStore.getState().reset()
  })

  it('isolates PTY observers and releases only the removed session', () => {
    const store = useTerminalsStore.getState()
    for (const session of [SESSION_A, SESSION_B]) store.applySessionEvent({ type: 'session.created', session })
    const receive = vi.fn()
    const chunk = { sessionId: SESSION_B.sessionId, seq: 1, fgPgid: 2, data: new Uint8Array([1]) }
    subscribePtyChunks(SESSION_A.sessionId, receive)
    subscribePtyChunks(SESSION_B.sessionId, () => { throw new Error('view disposed') })
    subscribePtyChunks(SESSION_B.sessionId, async () => { throw new Error('write failed') })
    subscribePtyChunks(SESSION_B.sessionId, receive)
    store.applySessionEvent({ type: 'session.removed', sessionId: SESSION_A.sessionId })
    dispatchPtyData({ ...chunk, sessionId: SESSION_A.sessionId })
    dispatchPtyData(chunk)
    expect(receive.mock.calls).toEqual([[chunk]])
    expect(useTerminalsStore.getState().sessions).toEqual([SESSION_B])
  })

  it('does not share listeners or their cleanups across hosts reusing a session id', () => {
    const sessionId = SESSION_B.sessionId
    const stale = vi.fn()
    const shared = vi.fn()
    subscribePtyChunks(sessionId, stale)
    const unsubscribe = subscribePtyChunks(sessionId, shared)
    useTerminalsStore.getState().reset()
    subscribePtyChunks(sessionId, shared)
    unsubscribe()
    dispatchPtyData({ sessionId, seq: 1, fgPgid: 2, data: new Uint8Array([1]) })
    expect(stale).not.toHaveBeenCalled()
    expect(shared).toHaveBeenCalledOnce()
  })

  it('ignores a stale create snapshot after a newer PTY chunk', async () => {
    const sessionId = SESSION_B.sessionId
    const receive = vi.fn()
    const chunk = { sessionId, seq: 2, fgPgid: 9, data: new Uint8Array([1]) }
    subscribePtyChunks(sessionId, receive)
    vi.spyOn(sharedProtocolClient, 'call').mockResolvedValue(ok({
      session: SESSION_B, snapshot: { sessionId, snapshotAnsi: 'earlier', seq: 1, fgPgid: 4 }
    }))
    const created = useTerminalsStore.getState().createTerminal({ workspaceId: SESSION_B.workspaceId })
    dispatchPtyData(chunk)
    expect(await created).toEqual(SESSION_B)
    dispatchPtyData(chunk)
    expect(receive).toHaveBeenCalledOnce()
    expect(useTerminalsStore.getState().fgPgidBySession[sessionId]).toBe(9)
  })

  it('ignores an old snapshot and stale cleanup when a terminal is immediately reopened', async () => {
    const connectedSnap = { state: 'connected' as const, wsUrl: '', error: null, serverInfo: null }
    vi.spyOn(sharedProtocolClient, 'getConnectionSnapshot').mockReturnValue(connectedSnap)
    const sessionId = SESSION_B.sessionId
    const oldOwner = Symbol()
    const newOwner = Symbol()
    const store = useTerminalsStore.getState()
    let finish!: (result: Result<unknown>) => void
    const pending = new Promise<Result<unknown>>(resolve => { finish = resolve })
    const snapshot = { sessionId, snapshotAnsi: 'new', seq: 12, fgPgid: 13 }
    const rpc = vi.spyOn(sharedProtocolClient, 'call')
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce(ok(snapshot))
      .mockResolvedValueOnce(ok(null))
    const oldAttach = store.attachSession(sessionId, 80, 24, oldOwner)
    const oldClose = store.detachSession(sessionId, oldOwner)
    expect(rpc).toHaveBeenCalledTimes(1)
    const newAttach = store.attachSession(sessionId, 90, 26, newOwner)
    expect(rpc).toHaveBeenCalledTimes(1)
    finish(ok({ ...snapshot, snapshotAnsi: 'old', seq: 11 }))
    expect(await oldAttach).toBeNull()
    expect(await newAttach).toEqual(snapshot)
    await oldClose
    await store.detachSession(sessionId, oldOwner)
    await store.resizeTerminal(sessionId, 90, 26, oldOwner)
    await store.resizeTerminal(sessionId, 0, 0, newOwner)
    const write = vi.spyOn(sharedProtocolClient, 'sendPtyWrite').mockReturnValue(ok(undefined))
    store.sendInput(sessionId, 'stale', oldOwner)
    store.sendInput(sessionId, 'current', newOwner)
    expect(write.mock.calls).toEqual([[sessionId, 'current']])
    expect(useTerminalsStore.getState().fgPgidBySession[sessionId]).toBe(snapshot.fgPgid)
    expect(rpc).toHaveBeenCalledTimes(2)
    await store.detachSession(sessionId, newOwner)
    await store.detachSession(sessionId, newOwner)
    expect(rpc).toHaveBeenCalledTimes(3)
    expect(rpc).toHaveBeenLastCalledWith(RPC_METHOD.TERMINAL_DETACH, { sessionId })
  })

  it('drops a stale session list and preserves concurrent lifecycle events', async () => {
    const store = useTerminalsStore.getState()
    const rpc = vi.spyOn(sharedProtocolClient, 'call').mockResolvedValue(ok([SESSION_A]))
    const stale = store.loadSessions()
    const current = store.loadSessions()
    store.applySessionEvent({ type: 'session.removed', sessionId: SESSION_A.sessionId })
    store.applySessionEvent({ type: 'session.created', session: SESSION_B })
    expect(await stale).toBe(false)
    expect(await current).toBe(true)
    rpc.mockResolvedValueOnce(ok([null]))
    expect(await store.loadSessions()).toBe(false)
    expect(useTerminalsStore.getState().sessions).toEqual([SESSION_B])
  })

  it('does not write to or detach a replacement connection with the same session id', async () => {
    const old = Symbol()
    const id = SESSION_B.sessionId
    const store = useTerminalsStore.getState()
    const rpc = vi.spyOn(sharedProtocolClient, 'call')
      .mockResolvedValue(ok({ sessionId: id, snapshotAnsi: '', seq: 0, fgPgid: 12 }))
    const write = vi.spyOn(sharedProtocolClient, 'sendPtyWrite')
    const before = sharedProtocolClient.getConnectionSnapshot()
    const pending = store.attachSession(id, 80, 24, old)
    vi.spyOn(sharedProtocolClient, 'getConnectionSnapshot').mockReturnValue({ ...before })
    expect(await pending).toBeNull()
    store.sendInput(id, 'test', old)
    await store.detachSession(id, old)
    expect(write).not.toHaveBeenCalled()
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(useTerminalsStore.getState().controlBySession[id]).toBeUndefined()
  })

  it('only delivers matching data and does not rewind the stream for a delayed snapshot', async () => {
    const sessionId = SESSION_B.sessionId
    const store = useTerminalsStore.getState()
    const receive = vi.fn()
    const off = subscribePtyChunks(sessionId, receive)
    const chunk = { sessionId, seq: 8, fgPgid: 3, data: new Uint8Array([8]) }
    vi.spyOn(sharedProtocolClient, 'call').mockResolvedValue(
      ok({ sessionId, snapshotAnsi: 'earlier', seq: 7, fgPgid: 2 })
    )
    try {
      const pending = store.attachSession(sessionId, 80, 24)
      dispatchPtyData({ ...chunk, sessionId: SESSION_A.sessionId })
      dispatchPtyData(chunk)
      await pending
      dispatchPtyData(chunk)
      expect(receive).toHaveBeenCalledTimes(1)
      expect(useTerminalsStore.getState().fgPgidBySession[sessionId]).toBe(3)
    } finally {
      off()
    }
    dispatchPtyData({ ...chunk, seq: 9 })
    expect(receive).toHaveBeenCalledTimes(1)
  })
})

describe('persistent session commands', () => {
  const active: SessionRecord = {
    ...SESSION_A, management: 'active', runtimeState: 'dormant', status: 'dormant',
    capabilities: ['rename', 'archive', 'send']
  }
  const archived: SessionRecord = {
    ...active, management: 'archived', capabilities: ['restore', 'delete']
  }
  beforeEach(() => useTerminalsStore.getState().reset())
  afterEach(() => { vi.restoreAllMocks() })

  it('merges archive facts into the list and never replays a shell on restore', async () => {
    const store = useTerminalsStore.getState()
    const id = active.sessionId
    store.applySessionEvent({ type: 'session.created', session: active })
    const rpc = vi.spyOn(sharedProtocolClient, 'call').mockResolvedValueOnce(ok([active, SESSION_B]))
    const pending = store.loadSessions()
    store.applySessionEvent({ type: 'session.archived', session: archived })
    expect(await pending).toBe(true)
    expect(rpc).toHaveBeenCalledWith('session.list', { includeArchived: true })
    store.applySessionEvent({ type: 'session.exited', sessionId: id, exitCode: 0 })
    store.applySessionEvent({ type: 'session.updated', session: active })
    expect(useTerminalsStore.getState().sessions).toEqual([archived, SESSION_B])
    rpc.mockResolvedValueOnce(ok(active))
    expect((await store.manageSession(id, { action: 'restore' })).ok).toBe(true)
    expect(rpc).toHaveBeenLastCalledWith('session.restore', { sessionId: id })
    expect(useTerminalsStore.getState().sessions).toEqual([active, SESSION_B])
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  it('sends explicit stop and archive commands, never the legacy kill-and-remove request', async () => {
    const store = useTerminalsStore.getState()
    const id = SESSION_B.sessionId
    const live: SessionRecord = { ...SESSION_B, capabilities: ['stop', 'attach'] }
    const ended: SessionRecord = { ...live, capabilities: ['archive'], status: 'exited' }
    const rpc = vi.spyOn(sharedProtocolClient, 'call')
      .mockResolvedValueOnce(ok(ended))
      .mockResolvedValueOnce(ok({ ...ended, management: 'archived' }))
    store.applySessionEvent({ type: 'session.created', session: live })
    expect((await store.manageSession(id, { action: 'archive' })).ok).toBe(false)
    expect((await store.manageSession(id, { action: 'stop' })).ok).toBe(true)
    expect((await store.manageSession(id, { action: 'archive' })).ok).toBe(true)
    expect(rpc.mock.calls).toEqual([
      ['session.stop', { sessionId: id }],
      ['session.archive', { sessionId: id }]
    ])
    expect(useTerminalsStore.getState().sessions[0]?.management).toBe('archived')
  })

  it('obeys capability and confirmation gates and never resurrects a deleted record', async () => {
    const store = useTerminalsStore.getState()
    const id = active.sessionId
    const rpc = vi.spyOn(sharedProtocolClient, 'call').mockResolvedValueOnce(ok({ sessionId: id }))
    store.applySessionEvent({ type: 'session.created', session: active })
    expect((await store.manageSession(id, { action: 'delete', confirm: true })).ok).toBe(false)
    store.applySessionEvent({ type: 'session.archived', session: archived })
    expect((await store.manageSession(id, { action: 'delete', confirm: true })).ok).toBe(true)
    expect(rpc.mock.calls).toEqual([['session.delete', { sessionId: id, confirm: true }]])
    store.applySessionEvent({ type: 'session.restored', session: active })
    store.applySessionEvent({ type: 'session.created', session: active })
    store.applySessionEvent({ type: 'session.updated', session: active })
    dispatchPtyData({ sessionId: id, seq: 3, fgPgid: 50, data: new Uint8Array([8]) })
    expect(useTerminalsStore.getState().sessions).toEqual([])
    expect(useTerminalsStore.getState().fgPgidBySession).toEqual({})
  })

  it('ignores stale replies when another client archives or deletes during a rename', async () => {
    const store = useTerminalsStore.getState()
    const id = active.sessionId
    store.applySessionEvent({ type: 'session.created', session: active })
    const rpc = vi.spyOn(sharedProtocolClient, 'call').mockResolvedValue(ok({ ...active, title: 'New title' }))
    const rename = store.manageSession(id, { action: 'rename', title: 'New title' })
    store.applySessionEvent({ type: 'session.archived', session: archived })
    expect((await rename).ok).toBe(true)
    expect(rpc).toHaveBeenCalledWith('session.rename', { sessionId: id, title: 'New title' })
    expect(useTerminalsStore.getState().sessions).toEqual([archived])
    const restore = store.manageSession(id, { action: 'restore' })
    store.applySessionEvent({ type: 'session.removed', sessionId: id })
    await restore
    expect(useTerminalsStore.getState().sessions).toEqual([])
  })
})

it('drops PTY control state for records deleted by another client during disconnect', async () => {
  const store = useTerminalsStore.getState()
  store.reset()
  const sessionId = SESSION_B.sessionId
  store.applySessionEvent({ type: 'session.created', session: SESSION_B })
  const rpc = vi.spyOn(sharedProtocolClient, 'call')
    .mockResolvedValueOnce(ok({ sessionId, snapshotAnsi: 'old', fgPgid: 12, seq: 7 }))
    .mockResolvedValueOnce(ok([]))
  try {
    await store.attachSession(sessionId, 80, 24)
    expect(useTerminalsStore.getState().controlBySession[sessionId]).toBeDefined()
    await store.loadSessions()
    store.applySessionEvent({ type: 'session.updated', session: SESSION_B })
    expect(useTerminalsStore.getState().controlBySession).toEqual({})
    expect(useTerminalsStore.getState().fgPgidBySession).toEqual({})
    expect(useTerminalsStore.getState().sessions).toEqual([])
  } finally {
    rpc.mockRestore()
    store.reset()
  }
})

describe('LAN terminal views', () => {
  const sessionId = SESSION_B.sessionId
  const owner = Symbol()
  const initial = { sessionId, revision: 1, writable: false, remoteControlled: false }
  const granted = { ...initial, revision: 2, writable: true, remoteControlled: true }
  const released = { ...initial, revision: 3 }
  const snapshot = { sessionId, snapshotAnsi: 'live', seq: 42, cols: 120, rows: 34, control: initial }
  beforeEach(() => {
    useTerminalsStore.getState().reset()
    vi.stubGlobal('document', { querySelector: () => ({}) })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    useTerminalsStore.getState().reset()
  })

  it('attaches without sizing, sends only after explicit takeover, and ignores stale grants', async () => {
    const connectedSnap = { state: 'connected' as const, wsUrl: '', error: null, serverInfo: null }
    vi.spyOn(sharedProtocolClient, 'getConnectionSnapshot').mockReturnValue(connectedSnap)
    const store = useTerminalsStore.getState()
    const write = vi.spyOn(sharedProtocolClient, 'sendPtyWrite').mockReturnValue(ok(undefined))
    const rpc = vi.spyOn(sharedProtocolClient, 'call')
      .mockResolvedValueOnce(ok(snapshot))
      .mockResolvedValueOnce(ok(granted))
      .mockResolvedValueOnce(ok(null))
      .mockResolvedValueOnce(ok(released))
    const attempt = async (text: string) => {
      store.sendInput(sessionId, text, owner)
      await store.resizeTerminal(sessionId, 32, 20, owner)
    }
    expect(store.isRemote()).toBe(true)
    await store.attachSession(sessionId, 32, 20, owner)
    await attempt('observer')
    await store.changeTerminalControl(sessionId, 'take', owner)
    await attempt('controller')
    await store.changeTerminalControl(sessionId, 'release', owner)
    store.applyTerminalControl(granted)
    await attempt('released')
    expect(write.mock.calls).toEqual([[sessionId, 'controller']])
    expect(rpc.mock.calls).toEqual([
      ['terminal.attach', { sessionId }],
      ['terminal.control', { sessionId, action: 'take' }],
      ['terminal.resize', { sessionId, cols: 32, rows: 20 }],
      ['terminal.control', { sessionId, action: 'release' }]
    ])
    expect(useTerminalsStore.getState().controlBySession[sessionId]).toEqual(released)
  })

  it('drops stale replies and relinquishes before a quick reopen on the same socket', async () => {
    const store = useTerminalsStore.getState()
    const rpc = vi.spyOn(sharedProtocolClient, 'call')
      .mockResolvedValueOnce(ok(snapshot))
      .mockResolvedValueOnce(ok(granted))
      .mockResolvedValueOnce(ok(null))
      .mockResolvedValueOnce(ok({ ...snapshot, control: released }))
    await store.attachSession(sessionId, 32, 20, owner)
    const taking = store.changeTerminalControl(sessionId, 'take', owner)
    store.applyTerminalControl(granted)
    const closing = store.detachSession(sessionId, owner)
    expect(useTerminalsStore.getState().controlBySession[sessionId]).toBeUndefined()
    const replacement = Symbol()
    const opening = store.attachSession(sessionId, 48, 30, replacement)
    store.applyTerminalControl(granted)
    await Promise.all([taking, closing, opening])
    expect(rpc.mock.calls.map(([name]) => name)).toEqual([
      'terminal.attach', 'terminal.control', 'terminal.detach', 'terminal.attach'
    ])
    expect(useTerminalsStore.getState().controlBySession[sessionId]).toEqual(released)
    store.applySessionEvent({ type: 'session.removed', sessionId })
    store.applyTerminalControl({ ...granted, revision: 4 })
    expect(useTerminalsStore.getState().controlBySession[sessionId]).toBeUndefined()
  })

  it('keeps newer reclaim facts during an outstanding grant and reattaches read-only after reconnect', async () => {
    const store = useTerminalsStore.getState()
    const rpc = vi.spyOn(sharedProtocolClient, 'call')
      .mockResolvedValueOnce(ok(snapshot))
      .mockResolvedValueOnce(ok(granted))
      .mockResolvedValueOnce(ok(snapshot))
    const write = vi.spyOn(sharedProtocolClient, 'sendPtyWrite')
    await store.attachSession(sessionId, 32, 20, owner)
    const taking = store.changeTerminalControl(sessionId, 'take', owner)
    store.applyTerminalControl(released)
    await taking
    store.sendInput(sessionId, 'reclaimed', owner)
    const before = sharedProtocolClient.getConnectionSnapshot()
    vi.spyOn(sharedProtocolClient, 'getConnectionSnapshot').mockReturnValue({ ...before })
    store.applyTerminalControl({ ...granted, revision: 4 })
    await store.attachSession(sessionId, 48, 20, owner)
    store.sendInput(sessionId, 'offline', owner)
    expect(write).not.toHaveBeenCalled()
    expect(rpc).toHaveBeenCalledTimes(3)
    expect(useTerminalsStore.getState().controlBySession[sessionId]).toEqual(initial)
  })
})

describe('cross-host streaming agent session hints', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    useTerminalsStore.getState().reset()
  })

  it('updates cross-host sessions with capabilities from live turn/status events and notifies remote catalog subscribers while keeping local capability sessions server-authoritative', () => {
    const store = useTerminalsStore.getState()
    const peerHost = 'd'.repeat(64)
    const remoteSession: SessionRecord = {
      ...SESSION_A,
      sessionId: `@${peerHost}/sess_remote_1`,
      workspaceId: `@${peerHost}/ws_remote`,
      status: 'error',
      capabilities: ['rename', 'send'],
      updatedAtMs: 1_000
    }
    const localSession: SessionRecord = {
      ...SESSION_A,
      sessionId: 'sess_local_1',
      status: 'idle',
      capabilities: ['rename', 'send'],
      updatedAtMs: 1_000
    }
    store.applySessionEvent({ type: 'session.created', session: remoteSession })
    store.applySessionEvent({ type: 'session.created', session: localSession })

    const remoteEvents: Array<{ type: string; session?: SessionRecord }> = []
    const unsub = subscribeRemoteSessionEvent((ev) => {
      remoteEvents.push(ev.type === 'upsert' ? { type: ev.type, session: ev.session } : { type: ev.type })
    })

    try {
      // Local session with capabilities ignores hint (waits for authoritative session.updated)
      store.applyAgentSessionHint({
        sessionId: localSession.sessionId,
        workspaceId: localSession.workspaceId,
        seq: 1,
        timestampMs: 2_000,
        event: { type: 'turn.started', turnId: 't_local' }
      })
      expect(
        useTerminalsStore.getState().sessions.find((s) => s.sessionId === localSession.sessionId)?.status
      ).toBe('idle')

      // Cross-host session immediately reflects turn.started -> running and turn.finished -> idle
      store.applyAgentSessionHint({
        sessionId: remoteSession.sessionId,
        workspaceId: remoteSession.workspaceId,
        seq: 10,
        timestampMs: 3_000,
        event: { type: 'turn.started', turnId: 't_remote_recover' }
      })
      expect(
        useTerminalsStore.getState().sessions.find((s) => s.sessionId === remoteSession.sessionId)
      ).toMatchObject({ status: 'running', updatedAtMs: 3_000 })

      store.applyAgentSessionHint({
        sessionId: remoteSession.sessionId,
        workspaceId: remoteSession.workspaceId,
        seq: 11,
        timestampMs: 4_000,
        event: { type: 'turn.finished', turnId: 't_remote_recover', outcome: 'completed' }
      })
      expect(
        useTerminalsStore.getState().sessions.find((s) => s.sessionId === remoteSession.sessionId)
      ).toMatchObject({ status: 'idle', updatedAtMs: 4_000 })
      expect(remoteEvents.map((e) => e.session?.status)).toEqual(['running', 'idle'])
    } finally {
      unsub()
    }
  })
})
