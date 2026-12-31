import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runDaemonCommand } from '../../../../cli/cmd-daemon/index.js'
import { resolveDaemonPaths, spawnDaemon } from '../../../../cli/daemon-launcher/index.js'

describe('daemon CLI flags and output', () => {
  let tempHome: string | null = null
  let childPid: number | null = null

  afterEach(() => {
    if (childPid !== null) {
      try {
        process.kill(childPid, 'SIGKILL')
      } catch {
        // already exited
      }
      childPid = null
    }
    if (tempHome) {
      rmSync(tempHome, { recursive: true, force: true })
      tempHome = null
    }
  })

  it('never sends a signal based on a stale host PID file', async () => {
    tempHome = mkdtempSync(join(tmpdir(), 'harbor-stale-'))
    const run = join(tempHome, 'run')
    mkdirSync(run, { mode: 0o700 })
    writeFileSync(join(run, 'process-host.pid'), JSON.stringify({ pid: 2147483647 }))
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true)
    try {
      for (const flags of [{}, { all: true }] as Record<string, boolean>[]) {
        const result = await runDaemonCommand({
          harborHome: tempHome, subcommand: 'stop', positionals: [], flags, json: false
        })
        expect(result.exitCode).toBe(0)
      }
      expect(kill).not.toHaveBeenCalled()
    } finally {
      kill.mockRestore()
    }
  })

  it('rejects invalid --host, --port, and --allowed-origins flags with exitCode 2', async () => {
    const invalidFlagCases: ReadonlyArray<Readonly<Record<string, string | boolean>>> = [
      { port: 'abc' },
      { port: '70000' },
      { port: '-1' },
      { port: true },
      { host: '' },
      { host: 'bad host' },
      { host: true },
      { 'allowed-origins': true },
      { 'allowed-origins': 'https://app.example.com/' },
      { 'allowed-origins': 'example.com' },
      { 'allowed-origins': 'https://app.example.com/path' },
      { 'allowed-origins': 'https://ok.example.com, bad-origin' }
    ]
    for (const flags of invalidFlagCases) {
      const res = await runDaemonCommand({
        subcommand: 'start',
        positionals: [],
        flags,
        json: false
      })
      expect(res.exitCode).toBe(2)
      expect(res.error?.code).toBe('INVALID_ARGUMENT')
    }
  })

  it('forwards env vars, exposes wsUrl/localWsUrl/tokenPath without leaking token, and warns when reusing running daemon with new flags', async () => {
    tempHome = mkdtempSync(join(tmpdir(), 'harbor-cli-daemon-'))
    const envDumpPath = join(tempHome, 'env-dump.json')
    const fakeServerPath = join(tempHome, 'fake-server.mjs')
    const tokenSecret = 'super-secret-daemon-token-value-must-not-leak'

    writeFileSync(
      fakeServerPath,
      `
import { createServer } from 'node:net'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const home = process.env.HARBOR_HOME
const runDir = join(home, 'run')
mkdirSync(runDir, { recursive: true, mode: 0o700 })
writeFileSync(
  ${JSON.stringify(envDumpPath)},
  JSON.stringify({
    HARBOR_WS_HOST: process.env.HARBOR_WS_HOST,
    HARBOR_WS_PORT: process.env.HARBOR_WS_PORT,
    HARBOR_ALLOWED_ORIGINS: process.env.HARBOR_ALLOWED_ORIGINS
  })
)
writeFileSync(join(runDir, 'daemon.token'), ${JSON.stringify(tokenSecret)}, { mode: 0o600 })
const socketPath = join(runDir, 'daemon.sock')
const server = createServer((socket) => {
  let buf = Buffer.alloc(0)
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk])
    while (buf.length >= 5) {
      const len = buf.readUInt32BE(0)
      if (buf.length < 5 + len) break
      const payload = buf.subarray(5, 5 + len)
      buf = buf.subarray(5 + len)
      const req = JSON.parse(payload.toString('utf8'))
      const result =
        req.method === 'hello'
          ? { authenticated: true, protocolVersion: 1, compatTag: 'harbor.compat.v1', wireVersion: 1, clientKind: 'cli' }
          : req.method === 'daemon.autostart'
            ? { supported: true, enabled: req.params?.action === 'enable', platform: 'darwin', servicePath: '/tmp/dev.harbors.daemon.plist' }
            : {
                pid: process.pid,
                bootId: 'boot-test',
                protocolVersion: 1,
                wsUrl: 'ws://0.0.0.0:45123/ws',
                activeSessions: 0
              }
      const body = Buffer.from(JSON.stringify({ id: req.id, result }), 'utf8')
      const header = Buffer.allocUnsafe(5)
      header.writeUInt32BE(body.length, 0)
      header.writeUInt8(2, 4)
      socket.write(Buffer.concat([header, body]))
    }
  })
})
server.listen(socketPath, () => {
  writeFileSync(
    join(runDir, 'daemon.pid'),
    JSON.stringify({
      pid: process.pid,
      bootId: 'boot-test',
      protocolVersion: 1,
      socketPath,
      wsUrl: 'ws://0.0.0.0:45123/ws',
      startedAtMs: Date.now()
    }),
    { mode: 0o600 }
  )
})
setInterval(() => {}, 1000)
`
    )

    const launch = await spawnDaemon({
      harborHome: tempHome,
      serverEntry: fakeServerPath,
      wsHost: '0.0.0.0',
      wsPort: 45123,
      wsAllowedOrigins: ['https://workbench.example.com', 'file://']
    })
    expect(launch.ok).toBe(true)
    if (!launch.ok) return
    childPid = launch.value.pid ?? null

    const dumped = JSON.parse(readFileSync(envDumpPath, 'utf8')) as Record<string, string>
    expect(dumped).toEqual({
      HARBOR_WS_HOST: '0.0.0.0',
      HARBOR_WS_PORT: '45123',
      HARBOR_ALLOWED_ORIGINS: 'https://workbench.example.com,file://'
    })

    const tokenPath = resolveDaemonPaths(tempHome).tokenPath

    // Reuse running daemon without flags -> no warning, prints wsUrl + local loopback URL + tokenPath
    const reusePlain = await runDaemonCommand({
      subcommand: 'start',
      positionals: [],
      flags: {},
      json: false,
      harborHome: tempHome
    })
    expect(reusePlain.exitCode).toBe(0)
    expect(reusePlain.text).toContain('ws://0.0.0.0:45123/ws')
    expect(reusePlain.text).toContain('local:   ws://127.0.0.1:45123/ws')
    expect(reusePlain.text).toContain(tokenPath)
    expect(reusePlain.text).not.toContain(tokenSecret)
    expect(reusePlain.text).not.toContain('warning:')
    expect((reusePlain.data as Record<string, unknown>).localWsUrl).toBe('ws://127.0.0.1:45123/ws')
    expect((reusePlain.data as Record<string, unknown>).warning).toBeUndefined()

    // Reuse running daemon WITH new flags -> warns that options were ignored
    const reuseWithFlags = await runDaemonCommand({
      subcommand: 'start',
      positionals: [],
      flags: {
        host: '127.0.0.1',
        port: '45124',
        'allowed-origins': 'https://workbench.example.com, , file://'
      },
      json: false,
      harborHome: tempHome
    })
    expect(reuseWithFlags.exitCode).toBe(0)
    expect(reuseWithFlags.text).toContain('harbor daemon stop')
    expect((reuseWithFlags.data as Record<string, unknown>).warning).toMatch(/already running/i)

    // Status exposes wsUrl, localWsUrl, and tokenPath without leaking secret
    const statusRes = await runDaemonCommand({
      subcommand: 'status',
      positionals: [],
      flags: {},
      json: false,
      harborHome: tempHome
    })
    expect(statusRes.exitCode).toBe(0)
    expect(statusRes.text).toContain('ws://0.0.0.0:45123/ws')
    expect(statusRes.text).toContain('local:   ws://127.0.0.1:45123/ws')
    expect(statusRes.text).toContain(tokenPath)
    expect(statusRes.text).not.toContain(tokenSecret)
    expect((statusRes.data as Record<string, unknown>).localWsUrl).toBe('ws://127.0.0.1:45123/ws')

    // Stop fake server and verify `harbor daemon autostart status` auto-starts cleanly when daemon was stopped
    if (childPid !== null) {
      try {
        process.kill(childPid, 'SIGKILL')
      } catch {
        // ignore
      }
      childPid = null
    }
    rmSync(join(tempHome, 'run'), { recursive: true, force: true })

    const autostartFromCold = await runDaemonCommand({
      subcommand: 'autostart',
      positionals: ['status'],
      flags: { 'server-entry': fakeServerPath },
      json: false,
      harborHome: tempHome
    })
    expect(autostartFromCold.exitCode).toBe(0)
    expect(autostartFromCold.text).toContain('Autostart (darwin): disabled')
    const respawnedPid = JSON.parse(readFileSync(resolveDaemonPaths(tempHome).pidPath, 'utf8')).pid as number
    childPid = respawnedPid
  })
})
