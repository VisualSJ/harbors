import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { encodeHarborAgentPackage } from '../../agent-adapters/plugin-loader/index.js'
import {
  FRAME_KIND, RPC_METHOD, decodeJsonPayload, decodePtyDataPayload,
  type PluginStatus, type AgentEventEnvelope, type Result, type ServerEvent, type SessionLifecycleEvent,
  type SessionRecord, type TerminalSnapshot, type WorkspaceInfo
} from '../../contracts/index.js'
import { connectRpcClient, type HarborRpcClient } from '../../cli/rpc-client/index.js'
import { startHarborDaemon } from '../../server/index.js'

function unwrap<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
  return result.value
}

// Closing both connections before shutdown also exercises a fresh authentication
// and an empty subscription set on the next boot of the same SQLite database.
async function withClients<T>(
  harborHome: string,
  run: (writer: HarborRpcClient, reader: HarborRpcClient, events: SessionLifecycleEvent[]) => Promise<T>
) {
  const daemon = await startHarborDaemon({ harborHome, wsHost: '127.0.0.1', wsPort: 0 })
  const clients: HarborRpcClient[] = []
  async function connect() {
    const client = unwrap(await connectRpcClient({
      harborHome, socketPath: daemon.metadata.socketPath, token: daemon.token, autoStart: false
    }))
    clients.push(client)
    return client
  }
  try {
    const writer = await connect()
    const reader = await connect()
    const events: SessionLifecycleEvent[] = []
    reader.onFrame(frame => {
      if (frame.kind !== FRAME_KIND.CTRL_EVENT) return
      const event = decodeJsonPayload<ServerEvent>(frame.payload)
      if (event.ok && event.value.kind === 'session') events.push(event.value.payload)
    })
    return await run(writer, reader, events)
  } finally {
    await Promise.all(clients.map(client => client.close()))
    await daemon.shutdown()
  }
}

it('preserves a PTY session and its history through archive, restart and restore until confirmed deletion', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hb-sl-'))
  const repoPath = await mkdtemp(join(tmpdir(), 'hb-ws-'))
  try {
    const file = join(repoPath, 'keep.txt')
    await writeFile(file, 'untouched')
    const saved = await withClients(home, async (writer, reader, events) => {
      const { workspaceId } = unwrap(await writer.call<WorkspaceInfo>(RPC_METHOD.WORKSPACE_REGISTER, { repoPath }))
      const { session, snapshot } = unwrap(await writer.call<{ session: SessionRecord; snapshot: TerminalSnapshot }>(
        RPC_METHOD.TERMINAL_CREATE, { workspaceId, command: '/bin/sh' }
      ))
      const { sessionId } = session
      const target = { sessionId }
      const caps = unwrap(await reader.call<string[]>(RPC_METHOD.SESSION_CAPABILITIES, target))
      expect(caps).toEqual(expect.arrayContaining(['rename', 'stop', 'attach']))
      expect(caps).not.toContain('archive')
      expect(caps).not.toContain('delete')

      const conflict = { ok: false, error: { code: 'CONFLICT' } }
      expect(await writer.call(RPC_METHOD.SESSION_ARCHIVE, target)).toMatchObject(conflict)
      expect(await writer.call(RPC_METHOD.TERMINAL_KILL, { sessionId, remove: true })).toMatchObject(conflict)
      const attached = unwrap(await reader.call<TerminalSnapshot>(RPC_METHOD.TERMINAL_ATTACH, target))
      expect(attached.fgPgid).toBe(snapshot.fgPgid)
      let output = ''
      const unsubscribe = reader.onFrame(frame => {
        if (frame.kind !== FRAME_KIND.PTY_DATA) return
        const chunk = decodePtyDataPayload(frame.payload)
        if (chunk.ok && chunk.value.sessionId === sessionId) output += new TextDecoder().decode(chunk.value.data)
      })
      // A split marker distinguishes actual command output from PTY input echo.
      unwrap(reader.sendPtyWrite(sessionId, "printf '%s_%s\\n' shell alive\n"))
      await expect.poll(() => output, { timeout: 3000 }).toContain('shell_alive')
      unsubscribe()

      unwrap(await writer.call(RPC_METHOD.SESSION_RENAME, { sessionId, title: 'Stable shell' }))
      for (const agentKind of ['claude', 'codex']) {
        unwrap(await writer.call(RPC_METHOD.AGENT_HOOK, { sessionId, agentKind, hookName: 'SessionStart', payload: {} }))
        expect(unwrap(await reader.call(RPC_METHOD.SESSION_GET, target))).toMatchObject({
          sessionId, sessionKind: 'terminal', runtimeKind: 'pty', agentKind, title: 'Stable shell'
        })
      }
      expect(unwrap(await writer.call(RPC_METHOD.SESSION_STOP, target))).toMatchObject({ runtimeState: 'stopped' })
      const history = unwrap(await reader.call<AgentEventEnvelope[]>(RPC_METHOD.AGENT_SUBSCRIBE, target))
      expect(history.filter(entry => entry.event.type === 'agent.detected')).toHaveLength(2)
      expect(await writer.call(RPC_METHOD.SESSION_DELETE, { sessionId, confirm: true })).toMatchObject({ ok: false })

      let replies = 0
      const off = reader.onFrame(frame => {
        if (frame.kind === FRAME_KIND.CTRL_RPC_RES) replies++
      })
      unwrap(await writer.call(RPC_METHOD.SESSION_ARCHIVE, target))
      unwrap(await writer.call(RPC_METHOD.SESSION_ARCHIVE, target))
      // A response on the second connection is a barrier for its earlier broadcast frames.
      expect(unwrap(await reader.call(RPC_METHOD.SESSION_LIST, { workspaceId }))).toEqual([])
      off()
      expect(replies).toBe(1)
      expect(events.filter(event => event.type === 'session.archived')).toEqual([
        { type: 'session.archived', session: expect.objectContaining({ sessionId, management: 'archived' }) }
      ])
      expect(unwrap(await reader.call(RPC_METHOD.AGENT_SUBSCRIBE, target))).toEqual(history)
      return { workspaceId, sessionId, history }
    })

    const { sessionId, workspaceId, history } = saved
    const target = { sessionId }
    await withClients(home, async (writer, reader, events) => {
      expect(unwrap(await reader.call(RPC_METHOD.SESSION_LIST, { workspaceId, includeArchived: true }))).toEqual([
        expect.objectContaining({ sessionId, management: 'archived', title: 'Stable shell', runtimeState: 'stopped' })
      ])
      expect(unwrap(await reader.call(RPC_METHOD.AGENT_SUBSCRIBE, target))).toEqual(history)
      expect(unwrap(await reader.call(RPC_METHOD.SESSION_CAPABILITIES, target))).toEqual(
        expect.arrayContaining(['restore', 'delete'])
      )
      expect(await writer.call(RPC_METHOD.TERMINAL_KILL, { sessionId, remove: true })).toMatchObject({ ok: false })
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(unwrap(await writer.call(RPC_METHOD.SESSION_RESTORE, target))).toMatchObject({
          management: 'active', runtimeState: 'stopped'
        })
      }
      expect(await reader.call(RPC_METHOD.TERMINAL_ATTACH, target)).toMatchObject({ ok: false })
      expect(events.filter(event => event.type === 'session.restored')).toHaveLength(1)
      expect(events.some(event => event.type === 'session.created')).toBe(false)
      expect(unwrap(await reader.call(RPC_METHOD.AGENT_SUBSCRIBE, target))).toEqual(history)

      const other = unwrap(await writer.call<{ session: SessionRecord }>(
        RPC_METHOD.TERMINAL_CREATE, { workspaceId, command: '/bin/sh' }
      ))
      unwrap(await writer.call(RPC_METHOD.SESSION_ARCHIVE, target))
      for (const confirm of [undefined, false, 'true']) {
        expect(await reader.call(RPC_METHOD.SESSION_DELETE, { sessionId, confirm })).toMatchObject({ ok: false })
      }
      expect(unwrap(await writer.call(RPC_METHOD.SESSION_DELETE, { sessionId, confirm: true }))).toEqual(target)
      expect(await reader.call(RPC_METHOD.SESSION_DELETE, { sessionId, confirm: true })).toMatchObject({
        ok: false, error: { code: 'NOT_FOUND' }
      })
      expect(events.filter(event => event.type === 'session.removed')).toEqual([{ type: 'session.removed', sessionId }])
      expect(await writer.call(RPC_METHOD.SESSION_RESTORE, target)).toMatchObject({ ok: false })
      expect(await writer.call(RPC_METHOD.AGENT_HOOK, {
        sessionId, agentKind: 'claude', hookName: 'SessionStart', payload: {}
      })).toMatchObject({ ok: false })
      expect(unwrap(await reader.call(RPC_METHOD.SESSION_LIST, { workspaceId, includeArchived: true }))).toEqual([
        expect.objectContaining({ sessionId: other.session.sessionId, runtimeState: 'online' })
      ])
      expect(unwrap(await reader.call(RPC_METHOD.AGENT_SUBSCRIBE, { sessionId: 'all' }))).toEqual([])
      unwrap(await reader.call(RPC_METHOD.TERMINAL_ATTACH, { sessionId: other.session.sessionId }))
      unwrap(reader.sendPtyWrite(other.session.sessionId, 'exit\n'))
      await expect.poll(async () => unwrap(await writer.call<SessionRecord>(
        RPC_METHOD.SESSION_GET, { sessionId: other.session.sessionId }
      )).runtimeState).toBe('exited')
    })

    await withClients(home, async (writer, reader) => {
      expect(await writer.call(RPC_METHOD.SESSION_GET, target)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
      expect(unwrap(await reader.call(RPC_METHOD.SESSION_LIST, { workspaceId, includeArchived: true }))).toEqual([
        expect.objectContaining({ runtimeState: 'exited' })
      ])
    })
    expect(await readFile(file, 'utf8')).toBe('untouched')
  } finally {
    await Promise.all([home, repoPath].map(dir => rm(dir, { recursive: true, force: true })))
  }
}, 30_000)

it.each([false, true])('hot-updates .harbor-agent packages without replacing the PTY or breaking active sessions (both disabled=%s)', async disabled => {
  const home = await mkdtemp(join(tmpdir(), 'hb-pl-'))
  const repoPath = await mkdtemp(join(tmpdir(), 'hb-git-'))
  try {
    execFileSync('git', ['init', '-q', repoPath])
    if (disabled) await withClients(home, async writer => {
      for (const id of ['bot', 'task']) {
        const rows = unwrap(await writer.call<PluginStatus[]>(RPC_METHOD.DAEMON_PLUGINS, { action: 'status', businessVersion: 1 }))
        const row = rows.find(item => item.id === id)!
        unwrap(await writer.call(RPC_METHOD.DAEMON_PLUGINS, {
          action: 'setEnabled', businessVersion: 1, id, revision: row.revision,
          generation: row.business!.generation, enabled: false
        }))
      }
    })
    await withClients(home, async (writer, reader) => {
      if (disabled) {
        const rows = unwrap(await writer.call<PluginStatus[]>(RPC_METHOD.DAEMON_PLUGINS, { action: 'status', businessVersion: 1 }))
        expect(rows.filter(row => row.business?.enabled === false)).toHaveLength(2)
      }
      const installAdapterRelease = async (version: string, tag: string) => {
        const bundle = `
          import { appendFileSync } from 'node:fs'
          export function createAdapter() {
            return {
              async spawnStructured({ sessionId, onEvent }) {
                onEvent({ type: 'agent.detected', mode: 'structured', confidence: 1, detectedBy: 'adapter' })
                return {
                  ok: true,
                  value: {
                    sessionId,
                    stop: async () => ({ ok: true, value: undefined }),
                    async sendTurn(prompt) {
                      appendFileSync(${JSON.stringify(join(home, 'turns'))}, ${JSON.stringify(tag)})
                      onEvent({ type: 'turn.started', turnId: 't-1', userPrompt: prompt })
                      onEvent({ type: 'turn.finished', turnId: 't-1', outcome: 'completed' })
                      onEvent({ type: 'session.status', status: 'idle' })
                      return { ok: true, value: undefined }
                    }
                  }
                }
              }
            }
          }
        `
        const packed = unwrap(
          encodeHarborAgentPackage({
            manifest: {
              id: 'hot-demo',
              displayName: 'Hot Demo',
              version,
              adapterApiVersion: '1.0',
              description: 'Hot-update demo adapter',
              driver: 'custom',
              entry: './index.mjs',
              defaultCommand: 'sh',
              supportsStructured: true,
              supportsPty: false,
              supportsResume: false
            },
            bundle
          })
        )
        unwrap(
          await writer.call(RPC_METHOD.AGENT_PLUGINS, {
            action: 'installPackage',
            packageBase64: packed.bytes.toString('base64')
          })
        )
      }

      const { workspaceId } = unwrap(
        await writer.call<WorkspaceInfo>(RPC_METHOD.WORKSPACE_REGISTER, { repoPath })
      )
      const { session } = unwrap(
        await writer.call<{ session: SessionRecord }>(RPC_METHOD.TERMINAL_CREATE, {
          workspaceId,
          command: '/bin/sh'
        })
      )
      const { sessionId } = session
      unwrap(await reader.call(RPC_METHOD.TERMINAL_ATTACH, { sessionId }))
      let output = ''
      reader.onFrame(frame => {
        if (frame.kind !== FRAME_KIND.PTY_DATA) return
        const chunk = decodePtyDataPayload(frame.payload)
        if (chunk.ok && chunk.value.sessionId === sessionId) {
          output += new TextDecoder().decode(chunk.value.data)
        }
      })
      unwrap(reader.sendPtyWrite(sessionId, 'marker=before\n'))

      const start = async () =>
        unwrap(
          await writer.call<SessionRecord>(RPC_METHOD.AGENT_CREATE, {
            workspaceId,
            agentKind: 'hot-demo'
          })
        ).sessionId

      await installAdapterRelease('1.0.0', 'A')
      const first = await start()
      unwrap(await writer.call(RPC_METHOD.AGENT_SEND_TURN, { sessionId: first, content: 'offline-1' }))

      await installAdapterRelease('1.1.0', 'B')
      const second = await start()
      unwrap(await writer.call(RPC_METHOD.AGENT_SEND_TURN, { sessionId: second, content: 'offline-2' }))

      await installAdapterRelease('1.2.0', 'C')
      const third = await start()
      unwrap(await writer.call(RPC_METHOD.AGENT_SEND_TURN, { sessionId: third, content: 'offline-3' }))

      expect(await readFile(join(home, 'turns'), 'utf8')).toBe('ABC')
      unwrap(reader.sendPtyWrite(sessionId, "printf '%s_after\\n' \"$marker\"\n"))
      await expect.poll(() => output, { timeout: 3000 }).toContain('before_after')
    })
  } finally {
    for (const dir of [home, repoPath]) await rm(dir, { recursive: true, force: true })
  }
})
