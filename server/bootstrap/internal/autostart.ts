import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { DaemonAutostartParams, DaemonAutostartResult } from '@harbor/contracts'

const execFileAsync = promisify(execFile)

export const LAUNCH_AGENT_LABEL = 'dev.harbors.daemon'
export const LAUNCH_AGENT_FILENAME = `${LAUNCH_AGENT_LABEL}.plist`
export const SYSTEMD_UNIT_FILENAME = 'harbors-daemon.service'

export interface AutostartCommandResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

export interface AutostartManagerOptions {
  readonly platform?: string
  readonly homeDir?: string
  readonly execPath?: string
  readonly entryPath?: string
  readonly harborHome: string
  readonly runCommand?: (cmd: string, args: readonly string[]) => Promise<AutostartCommandResult>
}

function xmlEscape(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function systemdQuote(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%')}"`
}

export function renderLaunchAgentPlist(input: {
  readonly execPath: string
  readonly entryPath: string
  readonly harborHome: string
  readonly logDir: string
}): string {
  const outLog = join(input.logDir, 'daemon-autostart.out.log')
  const errLog = join(input.logDir, 'daemon-autostart.err.log')
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${LAUNCH_AGENT_LABEL}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${xmlEscape(input.execPath)}</string>`,
    `    <string>${xmlEscape(input.entryPath)}</string>`,
    '  </array>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>HARBOR_HOME</key>',
    `    <string>${xmlEscape(input.harborHome)}</string>`,
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key>',
    '    <false/>',
    '  </dict>',
    '  <key>StandardOutPath</key>',
    `  <string>${xmlEscape(outLog)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${xmlEscape(errLog)}</string>`,
    '</dict>',
    '</plist>',
    ''
  ].join('\n')
}

export function renderSystemdUserUnit(input: {
  readonly execPath: string
  readonly entryPath: string
  readonly harborHome: string
}): string {
  return [
    '[Unit]',
    'Description=Harbor background daemon',
    'After=network.target',
    '',
    '[Service]',
    'Type=simple',
    `Environment=${systemdQuote(`HARBOR_HOME=${input.harborHome}`)}`,
    `ExecStart=${systemdQuote(input.execPath)} ${systemdQuote(input.entryPath)}`,
    'Restart=on-failure',
    'RestartSec=5',
    '',
    '[Install]',
    'WantedBy=default.target',
    ''
  ].join('\n')
}

async function defaultRunCommand(cmd: string, args: readonly string[]): Promise<AutostartCommandResult> {
  try {
    const res = await execFileAsync(cmd, [...args], { timeout: 10_000 })
    return { code: 0, stdout: res.stdout, stderr: res.stderr }
  } catch (error) {
    const err = error as { code?: number | string; stdout?: string; stderr?: string; message?: string }
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? err.message ?? ''
    }
  }
}

export function createAutostartManager(options: AutostartManagerOptions) {
  const platform = options.platform ?? process.platform
  const homeDir = options.homeDir ?? homedir()
  const execPath = options.execPath ?? process.execPath
  const entryPath = options.entryPath ?? ''
  const harborHome = options.harborHome
  const runCommand = options.runCommand ?? defaultRunCommand

  const servicePath =
    platform === 'darwin'
      ? join(homeDir, 'Library', 'LaunchAgents', LAUNCH_AGENT_FILENAME)
      : platform === 'linux'
        ? join(homeDir, '.config', 'systemd', 'user', SYSTEMD_UNIT_FILENAME)
        : undefined

  function unsupported(): DaemonAutostartResult {
    return {
      supported: false,
      enabled: false,
      state: 'disabled',
      platform,
      reason: 'Autostart is supported on macOS (LaunchAgents) and Linux (systemd --user) only.'
    }
  }

  async function status(): Promise<DaemonAutostartResult> {
    if (!servicePath) return unsupported()
    try {
      const enabled = existsSync(servicePath)
      return {
        supported: true,
        enabled,
        state: enabled ? 'enabled' : 'disabled',
        platform,
        servicePath
      }
    } catch (error) {
      const lastError = error instanceof Error ? error.message : String(error)
      return {
        supported: true,
        enabled: false,
        state: 'unknown',
        lastError,
        reason: lastError,
        platform,
        servicePath
      }
    }
  }

  async function enable(): Promise<DaemonAutostartResult> {
    if (!servicePath) return unsupported()
    if (!entryPath) {
      const reason = 'Daemon entry path is unavailable. Run from a built Harbor installation.'
      return {
        supported: false,
        enabled: false,
        state: 'error',
        lastError: reason,
        platform,
        reason
      }
    }
    try {
      mkdirSync(dirname(servicePath), { recursive: true })
      if (platform === 'darwin') {
        const logDir = join(harborHome, 'data', 'logs')
        mkdirSync(logDir, { recursive: true })
        writeFileSync(
          servicePath,
          renderLaunchAgentPlist({ execPath, entryPath, harborHome, logDir }),
          'utf8'
        )
        await runCommand('launchctl', ['unload', '-w', servicePath])
        const loaded = await runCommand('launchctl', ['load', '-w', servicePath])
        if (loaded.code !== 0) {
          const lastError =
            loaded.stderr.trim() || loaded.stdout.trim() || `launchctl load exited with code ${loaded.code}`
          return {
            supported: true,
            enabled: false,
            state: 'error',
            lastError,
            reason: lastError,
            platform,
            servicePath
          }
        }
        return {
          supported: true,
          enabled: true,
          state: 'enabled',
          platform,
          servicePath
        }
      }
      writeFileSync(
        servicePath,
        renderSystemdUserUnit({ execPath, entryPath, harborHome }),
        'utf8'
      )
      const reloaded = await runCommand('systemctl', ['--user', 'daemon-reload'])
      if (reloaded.code !== 0) {
        const lastError =
          reloaded.stderr.trim() ||
          reloaded.stdout.trim() ||
          `systemctl daemon-reload exited with code ${reloaded.code}`
        return {
          supported: true,
          enabled: false,
          state: 'error',
          lastError,
          reason: lastError,
          platform,
          servicePath
        }
      }
      const enabled = await runCommand('systemctl', ['--user', 'enable', SYSTEMD_UNIT_FILENAME])
      if (enabled.code !== 0) {
        const lastError =
          enabled.stderr.trim() ||
          enabled.stdout.trim() ||
          `systemctl enable exited with code ${enabled.code}`
        return {
          supported: true,
          enabled: false,
          state: 'error',
          lastError,
          reason: lastError,
          platform,
          servicePath
        }
      }
      return {
        supported: true,
        enabled: true,
        state: 'enabled',
        platform,
        servicePath
      }
    } catch (error) {
      const lastError = error instanceof Error ? error.message : String(error)
      return {
        supported: true,
        enabled: false,
        state: 'error',
        lastError,
        reason: lastError,
        platform,
        servicePath
      }
    }
  }

  async function disable(): Promise<DaemonAutostartResult> {
    if (!servicePath) return unsupported()
    try {
      if (platform === 'darwin') {
        if (existsSync(servicePath)) {
          const unloaded = await runCommand('launchctl', ['unload', '-w', servicePath])
          rmSync(servicePath, { force: true })
          if (unloaded.code !== 0 && existsSync(servicePath)) {
            const lastError =
              unloaded.stderr.trim() || `launchctl unload exited with code ${unloaded.code}`
            return {
              supported: true,
              enabled: true,
              state: 'error',
              lastError,
              reason: lastError,
              platform,
              servicePath
            }
          }
        }
        return { supported: true, enabled: false, state: 'disabled', platform, servicePath }
      }
      if (existsSync(servicePath)) {
        const disabled = await runCommand('systemctl', ['--user', 'disable', SYSTEMD_UNIT_FILENAME])
        rmSync(servicePath, { force: true })
        await runCommand('systemctl', ['--user', 'daemon-reload'])
        if (disabled.code !== 0 && existsSync(servicePath)) {
          const lastError =
            disabled.stderr.trim() || `systemctl disable exited with code ${disabled.code}`
          return {
            supported: true,
            enabled: true,
            state: 'error',
            lastError,
            reason: lastError,
            platform,
            servicePath
          }
        }
      }
      return { supported: true, enabled: false, state: 'disabled', platform, servicePath }
    } catch (error) {
      const lastError = error instanceof Error ? error.message : String(error)
      return {
        supported: true,
        enabled: existsSync(servicePath),
        state: 'error',
        lastError,
        reason: lastError,
        platform,
        servicePath
      }
    }
  }

  async function handle(action: DaemonAutostartParams['action']): Promise<DaemonAutostartResult> {
    if (action === 'enable') return enable()
    if (action === 'disable') return disable()
    return status()
  }

  return { servicePath, status, enable, disable, handle }
}
