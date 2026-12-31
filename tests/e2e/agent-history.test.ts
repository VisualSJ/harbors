import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import { runAgentCommand } from '../../cli/cmd-agent/index.js'
import { connectRpcClient, type HarborRpcClient } from '../../cli/rpc-client/index.js'
import {
  FRAME_KIND, MAX_FRAME_PAYLOAD_BYTES, RPC_METHOD, type AgentEvent, type AgentHistoryPage,
  type Result, type SessionRecord
} from '../../contracts/index.js'
import { createSqliteStorage } from '../../core/storage/index.js'
import { startHarborDaemon } from '../../server/index.js'

const chunkBytes = 64 * 1024
const chunks = 272 // 17 MiB of actual message content per session
const prefix = 'OFFLINE_HISTORY_BODY_'
const ids = ['single-turn', 'archived'] as const
type Id = typeof ids[number]

function unwrap<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.message)
  return result.value
}

// Seed the original table directly, as on an upgrade. Neither session has
// a live process, a registered adapter or a working directory to resume.
async function seed(home: string) {
  const dir = join(home, 'data')
  await mkdir(dir, { mode: 0o700 })
  const file = join(dir, 'state.db')
  const storage = createSqliteStorage(file)
  try {
    for (const sessionId of ids) {
      storage.upsertSession({
        sessionId, workspaceId: 'fixture', cwd: join(home, 'missing'), title: sessionId,
        agentMode: 'structured', agentKind: 'offline-test-only', status: 'exited',
        management: sessionId === 'archived' ? 'archived' : 'active', runtimeState: 'exited',
        cols: 80, rows: 24, createdAtMs: 1, updatedAtMs: 1
      })
    }
  } finally {
    storage.close()
  }
  const tails = { 'single-turn': 0, archived: 0 }
  const db = new DatabaseSync(file)
  try {
    const insert = db.prepare("INSERT INTO agent_events VALUES (?, ?, 1, 'fixture', ?)")
    db.exec('BEGIN')
    for (const id of ids) {
      const push = (event: AgentEvent) => insert.run(id, ++tails[id], JSON.stringify(event))
      push({ type: 'config.updated', options: [] })
      const perTurn = id === 'archived' ? 4 : chunks
      for (let offset = 0; offset < chunks; offset += perTurn) {
        const turnId = id + '-' + offset
        push({ type: 'turn.started', turnId })
        for (let i = 0; i < perTurn; ++i) {
          const delta = (prefix + id + ':' + (tails[id] + 1) + ':').padEnd(chunkBytes, 'x')
          push({ type: 'message.delta', role: 'assistant', turnId, messageId: turnId, delta })
        }
        push({ type: 'turn.finished', turnId, outcome: 'completed' })
      }
      push({ type: 'session.status', status: 'exited' })
    }
    db.exec('COMMIT')
  } finally {
    db.close()
  }
  return tails
}

async function withClient(home: string, check: (client: HarborRpcClient) => Promise<void>) {
  const daemon = await startHarborDaemon({ harborHome: home, wsHost: '127.0.0.1', wsPort: 0 })
  let client: HarborRpcClient | undefined
  try {
    client = unwrap(await connectRpcClient({
      harborHome: home, socketPath: daemon.metadata.socketPath, token: daemon.token, autoStart: false
    }))
    await check(client)
  } finally {
    await client?.close()
    await daemon.shutdown()
  }
}

async function metadata(client: HarborRpcClient) {
  const frames: number[] = []
  let includesBody = false
  const off = client.onFrame(frame => {
    frames.push(frame.payload.byteLength)
    if (frame.kind !== FRAME_KIND.CTRL_RPC_RES || Buffer.from(frame.payload).includes(prefix)) includesBody = true
  })
  const sessions = unwrap(await client.call<SessionRecord[]>(RPC_METHOD.SESSION_LIST, { includeArchived: true }))
  off()
  expect(frames).toHaveLength(1)
  expect(includesBody).toBe(false)
  return { sessions, payloadBytes: frames[0]! }
}

async function checkList(client: HarborRpcClient) {
  const { sessions, payloadBytes } = await metadata(client)
  expect(payloadBytes).toBeLessThan(4096)
  expect(sessions.map(s => s.sessionId).sort()).toEqual([...ids].sort())
  expect(sessions.every(s => s.agentKind === 'offline-test-only' && s.runtimeState === 'exited')).toBe(true)
  expect(sessions.find(s => s.sessionId === 'archived')?.management).toBe('archived')
  return payloadBytes
}

async function readAll(client: HarborRpcClient, sessionId: Id, tail: number, forward = false) {
  let pages = 0
  let maxFrame = 0
  let bytes = 0
  let cursor = forward ? 0 : tail + 1
  const off = client.onFrame(frame => { maxFrame = Math.max(maxFrame, frame.payload.byteLength) })
  try {
    while (forward ? cursor < tail : cursor > 1) {
      const page = unwrap(await client.call<AgentHistoryPage>(
        pages ? RPC_METHOD.AGENT_HISTORY : RPC_METHOD.AGENT_SUBSCRIBE, {
          sessionId,
          ...(pages ? { throughSeq: tail } : { paged: true }),
          ...(forward ? { afterSeq: cursor, maxBytes: MAX_FRAME_PAYLOAD_BYTES } : pages ? { beforeSeq: cursor } : {})
        }
      ))
      expect(page.sessionId).toBe(sessionId)
      expect(page.throughSeq).toBe(tail)
      expect(page.gaps).toEqual([])
      expect(page.events.length).toBeGreaterThan(0)
      expect(page.events.length).toBe(page.toSeq - page.fromSeq + 1)
      expect(forward ? page.fromSeq : page.toSeq).toBe(cursor + (forward ? 1 : -1))
      expect(page.hasOlder).toBe(page.fromSeq > 1)
      expect(page.hasNewer).toBe(page.toSeq < tail)
      if (!pages) {
        expect(page.pendingApprovals).toEqual([])
        if (sessionId === 'single-turn') expect(forward ? page.partialEnd : page.partialStart).toBe(true)
      }
      for (const [index, env] of page.events.entries()) {
        expect(env.sessionId).toBe(sessionId)
        expect(env.seq).toBe(page.fromSeq + index)
        if (env.event.type !== 'message.delta') continue
        expect(env.event.delta.startsWith(prefix + sessionId + ':' + env.seq + ':')).toBe(true)
        bytes += Buffer.byteLength(env.event.delta)
      }
      pages++
      cursor = forward ? page.toSeq : page.fromSeq
    }
  } finally {
    off()
  }
  expect(bytes).toBe(chunks * chunkBytes)
  expect(bytes).toBeGreaterThan(MAX_FRAME_PAYLOAD_BYTES)
  expect(maxFrame).toBeLessThan((forward ? 2048 : 512) * 1024 + 4096)
  unwrap(await client.call(RPC_METHOD.AGENT_UNSUBSCRIBE, { sessionId }))
  return { pages, bytes, maxFrame }
}

it('pages a larger-than-frame turn and archive over real Unix RPC without starting an agent, including after restart', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hb-ah-'))
  try {
    const tails = await seed(home)
    await withClient(home, async client => {
      const list = await checkList(client)
      for (const sessionId of ['all', ...ids]) {
        const result = await client.call(RPC_METHOD.AGENT_SUBSCRIBE, { sessionId })
        expect(result.ok ? 'unexpected replay' : result.error.code).toBe('BACKPRESSURE')
      }
      const summary = await client.call(RPC_METHOD.AGENT_READ_SUMMARY, { sessionId: 'single-turn' })
      expect(summary.ok ? 'unexpected summary' : summary.error.code).toBe('BACKPRESSURE')
      for (const id of ids) {
        const stats = await readAll(client, id, tails[id])
        if (process.env.HARBOR_HISTORY_STATS) console.info('older', id, list, stats)
      }
    })
    await withClient(home, async client => {
      const list = await checkList(client)
      for (const id of ids) {
        const stats = await readAll(client, id, tails[id], true)
        if (process.env.HARBOR_HISTORY_STATS) console.info('newer', id, list, stats)
      }
    })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}, 30_000)

it('lists 1,000 small offline sessions without message bodies and opens only the requested history', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hb-ah-'))
  try {
    const dir = join(home, 'data')
    await mkdir(dir, { mode: 0o700 })
    const file = join(dir, 'state.db')
    createSqliteStorage(file).close()
    const db = new DatabaseSync(file)
    try {
      db.exec(`
        BEGIN;
        WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x < 1000)
        INSERT INTO sessions (session_id, workspace_id, cwd, title, session_kind, runtime_kind,
          runtime_state, agent_mode, agent_kind, status, cols, rows, created_at_ms, updated_at_ms)
          SELECT 'compact-' || x, 'fixture', '/unused', 'Offline', 'agent', 'structured',
            'exited', 'structured', 'offline-test-only', 'exited', 80, 24, x, x FROM n;
        INSERT INTO agent_events
          SELECT session_id, 1, 1, workspace_id, json_object('type', 'message.delta', 'turnId', 't',
            'messageId', 'm', 'role', 'assistant', 'delta', '${prefix}' || session_id) FROM sessions;
        INSERT INTO agent_events
          SELECT session_id, 2, 2, workspace_id, '{"type":"session.status","status":"exited"}' FROM sessions;
        COMMIT;
      `)
    } finally {
      db.close()
    }
    await withClient(home, async client => {
      const { sessions, payloadBytes } = await metadata(client)
      expect(sessions).toHaveLength(1000)
      expect(payloadBytes).toBeLessThan(1024 * 1024)
      const sessionId = 'compact-618'
      const page = unwrap(await client.call<AgentHistoryPage>(RPC_METHOD.AGENT_SUBSCRIBE, { sessionId, paged: true }))
      expect(page.events.map(e => e.sessionId)).toEqual([sessionId, sessionId])
      expect(page.events[0]?.event).toMatchObject({ type: 'message.delta', delta: prefix + sessionId })
      expect(page.gaps).toEqual([])
      const inspect = new DatabaseSync(file, { readOnly: true })
      try {
        expect(inspect.prepare('SELECT session_id FROM agent_event_suffix').all()).toEqual([{ session_id: sessionId }])
      } finally {
        inspect.close()
      }
      if (process.env.HARBOR_HISTORY_STATS) console.info('small', sessions.length, payloadBytes, page.events.length)
    })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

it('scopes managed history to the connection and projects only visible messages', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hb-visible-'))
  try {
    const dir = join(home, 'data')
    await mkdir(dir, { mode: 0o700 })
    const storage = createSqliteStorage(join(dir, 'state.db'))
    const sessionId = 'mine'
    const workspaceId = 'fixture'
    storage.upsertSession({
      sessionId, workspaceId, cwd: home, title: sessionId, agentMode: 'structured', agentKind: 'fixture',
      management: 'active', status: 'dormant', cols: 80, rows: 24, createdAtMs: 1, updatedAtMs: 1
    })
    storage.upsertSession({
      sessionId: 'other', sideOfSessionId: sessionId, workspaceId, cwd: home, title: 'Side chat',
      agentMode: 'structured', agentKind: 'fixture', management: 'active', status: 'dormant',
      cols: 80, rows: 24, createdAtMs: 1, updatedAtMs: 1
    })
    let seq = 0
    const push = (event: AgentEvent) => storage.appendAgentEvent({ sessionId, workspaceId, seq: ++seq, timestampMs: 1, event })
    const turnId = 'secret-id'
    push({ type: 'turn.started', turnId, userPrompt: 'hello' })
    for (const role of ['thinking', 'system', 'assistant', 'assistant'] as const) {
      push({ type: 'message.delta', role, turnId, messageId: 'secret', delta: role === 'assistant' ? 'visible' : 'secret' })
    }
    push({ type: 'turn.finished', turnId, outcome: 'completed' })
    push({ type: 'turn.started', turnId: 'two', userPrompt: 'another' })
    storage.close()
    const daemon = await startHarborDaemon({ harborHome: home, wsHost: '127.0.0.1', wsPort: 0 })
    try {
      const client = unwrap(await connectRpcClient({ harborHome: home, socketPath: daemon.metadata.socketPath,
        token: daemon.token, autoStart: false, managedAgent: true, managedSessionId: sessionId }))
      try {
        vi.stubEnv('HARBOR_HOME', home)
        vi.stubEnv('HARBOR_SESSION_ID', sessionId)
        vi.stubEnv('HARBOR_MANAGED_AGENT', '1')
        const cli = (positionals: string[]) => runAgentCommand({ subcommand: 'history', json: true,
          positionals, flags: { search: 'hello' }, harborHome: home })
        try {
          expect(await cli([])).toMatchObject({ exitCode: 0, data: { items: [{ text: 'hello' }] } })
          expect(await cli(['missing'])).toMatchObject({ exitCode: 1, error: { code: 'NOT_FOUND' } })
          expect(await cli(['other'])).toMatchObject({ exitCode: 1, error: { code: 'UNAUTHORIZED' } })
        } finally {
          vi.unstubAllEnvs()
        }
        const history = (query: Record<string, unknown>) => client.call(RPC_METHOD.SESSION_HISTORY, { sessionId, ...query })
        expect(await history({ sessionId: 'other', fromBotSession: 'other' })).toMatchObject({ ok: false, error: { code: 'UNAUTHORIZED' } })
        expect((await client.call(RPC_METHOD.AGENT_HISTORY, { sessionId })).ok).toBe(false)
        expect((await history({ limit: 101 })).ok).toBe(false)
        const page = unwrap(await history({ from: 1, to: 6, limit: 1 }))
        expect(page).toMatchObject({ nextBefore: 4, items: [{ seq: 4, text: 'visiblevisible' }] })
        expect(JSON.stringify(unwrap(await history({})))).not.toContain('secret')
        expect(unwrap(await history({ recent: 1 }))).toMatchObject({ items: [{ text: 'another' }] })
        expect(unwrap(await history({ search: 'BLEVIS' }))).toMatchObject({ items: [{ seq: 4 }] })
        expect(unwrap(await history({ detail: 4, offset: 3 }))).toMatchObject({ items: [{ text: 'iblevisible' }] })
        expect(unwrap(await history({ detail: 1 }))).toMatchObject({ items: [{ text: 'hello' }] })
        expect(unwrap(await history({ before: 4 }))).toMatchObject({ items: [{ seq: 1 }] })
      } finally {
        await client.close()
      }
    } finally {
      await daemon.shutdown()
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
