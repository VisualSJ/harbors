import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { NodeOperation, RPC_METHOD } from '@harbor/contracts'
import {
  LAUNCH_AGENT_FILENAME,
  SYSTEMD_UNIT_FILENAME,
  createAutostartManager,
  renderLaunchAgentPlist,
  renderSystemdUserUnit
} from '../../../../server/bootstrap/internal/autostart.js'
import { createSystemHandlers } from '../../../../server/rpc-dispatcher/internal/handlers-system.js'
import type { DispatcherContext } from '../../../../server/rpc-dispatcher/internal/rpc-helpers.js'

describe('daemon autostart manager (isolated temp dirs only)', () => {
  it('manages macOS LaunchAgent plist safely in temp dir without touching host OS', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-autostart-mac-'))
    const calls: { cmd: string; args: readonly string[] }[] = []
    try {
      const mgr = createAutostartManager({
        platform: 'darwin',
        homeDir: dir,
        harborHome: join(dir, '.harbor'),
        execPath: '/usr/local/bin/node',
        entryPath: '/opt/harbors/dist/server/index.js',
        runCommand: async (cmd, args) => {
          calls.push({ cmd, args })
          return { code: 0, stdout: '', stderr: '' }
        }
      })

      expect(await mgr.status()).toMatchObject({
        supported: true,
        enabled: false,
        platform: 'darwin',
        servicePath: join(dir, 'Library', 'LaunchAgents', LAUNCH_AGENT_FILENAME)
      })

      const enabled = await mgr.handle('enable')
      expect(enabled).toMatchObject({ supported: true, enabled: true, platform: 'darwin' })
      expect(existsSync(enabled.servicePath!)).toBe(true)
      const content = readFileSync(enabled.servicePath!, 'utf8')
      expect(content).toContain('<string>dev.harbors.daemon</string>')
      expect(content).toContain('<string>/opt/harbors/dist/server/index.js</string>')
      expect(content).toContain(join(dir, '.harbor', 'data', 'logs', 'daemon-autostart.out.log'))
      expect(calls.some((c) => c.cmd === 'launchctl' && c.args[0] === 'load')).toBe(true)

      const disabled = await mgr.handle('disable')
      expect(disabled).toMatchObject({ supported: true, enabled: false, platform: 'darwin' })
      expect(existsSync(disabled.servicePath!)).toBe(false)
      expect(calls.some((c) => c.cmd === 'launchctl' && c.args[0] === 'unload')).toBe(true)

      // XML escaping sanity
      expect(
        renderLaunchAgentPlist({
          execPath: '/bin/node',
          entryPath: '/tmp/a&b.js',
          harborHome: '/tmp/<home>',
          logDir: '/tmp/logs'
        })
      ).toContain('/tmp/a&amp;b.js')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('manages Linux systemd user unit safely without --now conflict', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-autostart-linux-'))
    const calls: { cmd: string; args: readonly string[] }[] = []
    try {
      const mgr = createAutostartManager({
        platform: 'linux',
        homeDir: dir,
        harborHome: join(dir, '.harbor'),
        execPath: '/usr/bin/node',
        entryPath: '/opt/harbors/dist/server/index.js',
        runCommand: async (cmd, args) => {
          calls.push({ cmd, args })
          return { code: 0, stdout: '', stderr: '' }
        }
      })

      const enabled = await mgr.handle('enable')
      expect(enabled).toMatchObject({
        supported: true,
        enabled: true,
        platform: 'linux',
        servicePath: join(dir, '.config', 'systemd', 'user', SYSTEMD_UNIT_FILENAME)
      })
      const unit = readFileSync(enabled.servicePath!, 'utf8')
      expect(unit).toContain('ExecStart="/usr/bin/node" "/opt/harbors/dist/server/index.js"')
      expect(unit).toContain('WantedBy=default.target')
      expect(calls.some((c) => c.args.join(' ') === `--user enable ${SYSTEMD_UNIT_FILENAME}`)).toBe(true)
      expect(calls.some((c) => c.args.includes('--now'))).toBe(false)

      const disabled = await mgr.handle('disable')
      expect(disabled.enabled).toBe(false)
      expect(existsSync(enabled.servicePath!)).toBe(false)

      expect(
        renderSystemdUserUnit({
          execPath: '/usr/bin/node',
          entryPath: '/tmp/server.js',
          harborHome: '/tmp/100%'
        })
      ).toContain('HARBOR_HOME=/tmp/100%%')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('returns unsupported gracefully on win32 and requires trust for remote mutations', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-autostart-win-'))
    try {
      const mgr = createAutostartManager({
        platform: 'win32',
        homeDir: dir,
        harborHome: dir,
        entryPath: 'C:\\harbor\\index.js'
      })
      expect(await mgr.status()).toMatchObject({ supported: false, enabled: false, platform: 'win32' })
      expect(await mgr.enable()).toMatchObject({ supported: false, enabled: false, platform: 'win32' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }

    // The peer protocol admits the operation; authorization still requires trust.
    expect(
      NodeOperation.safeParse({ op: 'workbench', method: 'daemon.autostart', params: { action: 'status' } }).success
    ).toBe(true)

    const manageAutostart = vi.fn(async (action: 'status' | 'enable' | 'disable') => ({
      supported: true,
      enabled: action === 'enable',
      platform: 'darwin'
    }))
    const handlers = createSystemHandlers({
      deps: {
        manageAutostart,
        sessionService: { listSessions: () => [] },
        ptyRuntime: { listSessionIds: () => [] },
        getMetadata: () => ({}),
        onShutdown: () => {}
      }
    } as unknown as DispatcherContext)
    const call = handlers[RPC_METHOD.DAEMON_AUTOSTART]!

    // Untrusted/revoked remote connection and managed agent denied for status and enable
    const untrustedRemote = await call({
      id: '1',
      method: RPC_METHOD.DAEMON_AUTOSTART,
      params: { action: 'status' },
      conn: { id: 'c1', transport: 'ws', clientKind: 'remote', deviceId: 'revoked-1', trusted: false },
      state: {},
      remote: true
    } as never)
    expect(untrustedRemote.error?.code).toBe('UNAUTHORIZED')

    const managedCall = await call({
      id: '2',
      method: RPC_METHOD.DAEMON_AUTOSTART,
      params: { action: 'enable' },
      conn: { id: 'c-managed', transport: 'unix', clientKind: 'cli', managedAgent: true },
      state: {},
      remote: false
    } as never)
    expect(managedCall.error?.code).toBe('UNAUTHORIZED')

    // Paired personal phone and peer workbench allowed status and enable
    const phoneStatus = await call({
      id: '3',
      method: RPC_METHOD.DAEMON_AUTOSTART,
      params: { action: 'status' },
      conn: { id: 'c2', transport: 'ws', clientKind: 'remote', deviceId: 'phone-1', trusted: true },
      state: {},
      remote: true
    } as never)
    expect(phoneStatus.result).toMatchObject({ supported: true, enabled: false })

    const trustedEnable = await call({
      id: 'trusted', method: RPC_METHOD.DAEMON_AUTOSTART, params: { action: 'enable' },
      conn: { id: 'c2', transport: 'ws', clientKind: 'remote', deviceId: 'phone-1', trusted: true },
      state: {}, remote: true
    } as never)
    expect(trustedEnable.result).toMatchObject({ enabled: true })

    // Local desktop allowed enable
    const localEnable = await call({
      id: '4',
      method: RPC_METHOD.DAEMON_AUTOSTART,
      params: { action: 'enable' },
      conn: { id: 'c3', transport: 'ws', clientKind: 'frontend' },
      state: {},
      remote: false
    } as never)
    expect(localEnable.result).toMatchObject({ supported: true, enabled: true })
    expect(manageAutostart).toHaveBeenCalledTimes(3)
  })
})
