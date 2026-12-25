import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { dirname, join } from 'node:path'
import {
  createHarborError,
  parseAllowedOrigins,
  RPC_METHOD,
  type DaemonAutostartResult,
  type HarborError,
  type PluginStatus
} from '@harbor/contracts'
import {
  connectRpcClient,
  probeDaemonSocket,
  readDaemonPid,
  resolveDaemonPaths,
  checkBusinessCompatibility,
  resolveServerEntry,
  resolveHarborHome,
  spawnDaemon
} from '../../rpc-client/index.js'

export interface DaemonCommandInput {
  readonly subcommand?: string
  readonly positionals: readonly string[]
  readonly flags: Readonly<Record<string, string | boolean>>
  readonly json: boolean
  readonly harborHome?: string
}

export interface DaemonCommandResult {
  readonly exitCode: number
  readonly data?: unknown
  readonly text?: string
  readonly error?: HarborError
}

function resolveLocalConnectUrl(wsUrl: unknown): string | undefined {
  if (typeof wsUrl !== 'string' || !wsUrl) return undefined
  try {
    const parsed = new URL(wsUrl)
    if (parsed.hostname === '0.0.0.0') {
      parsed.hostname = '127.0.0.1'
      return parsed.toString()
    }
    if (parsed.hostname === '[::]') {
      parsed.hostname = '[::1]'
      return parsed.toString()
    }
    return undefined
  } catch {
    return undefined
  }
}

function formatStatusText(data: Record<string, unknown>): string {
  const running = Boolean(data.running)
  if (!running) {
    return `Harbor daemon is stopped (socket: ${String(data.socketPath ?? '')})`
  }
  const lines = [
    `Harbor daemon is running`,
    `  pid:     ${String(data.pid ?? 'unknown')}`,
    `  socket:  ${String(data.socketPath ?? '')}`
  ]
  if (data.wsUrl) {
    lines.push(`  ws:      ${String(data.wsUrl)}`)
    const localWsUrl = resolveLocalConnectUrl(data.wsUrl)
    if (localWsUrl) {
      lines.push(`  local:   ${localWsUrl}`)
    }
  }
  if (data.tokenPath) {
    lines.push(`  token:   ${String(data.tokenPath)}`)
  }
  if (data.bootId) {
    lines.push(`  bootId:  ${String(data.bootId)}`)
  }
  if (typeof data.activeSessions === 'number') {
    lines.push(`  sessions:${String(data.activeSessions)}`)
  }
  if (data.processHost && typeof data.processHost === 'object') {
    const ph = data.processHost as Record<string, unknown>
    lines.push(
      `  host:    mode=${String(ph.mode ?? 'unknown')} pid=${String(ph.pid ?? 'none')} hosted=${String(ph.hostedCount ?? 0)}`
    )
  }
  return lines.join('\n')
}

function parseDaemonStartOptions(
  flags: Readonly<Record<string, string | boolean>>
):
  | {
      readonly ok: true
      readonly wsHost?: string
      readonly wsPort?: number
      readonly wsAllowedOrigins?: string
    }
  | { readonly ok: false; readonly error: HarborError } {
  let wsHost: string | undefined
  if (flags.host !== undefined) {
    if (typeof flags.host !== 'string' || flags.host.trim().length === 0 || /\s/.test(flags.host.trim())) {
      return {
        ok: false,
        error: createHarborError('INVALID_ARGUMENT', 'Invalid --host value; expected a non-empty hostname or IP address')
      }
    }
    wsHost = flags.host.trim()
  }

  let wsPort: number | undefined
  if (flags.port !== undefined) {
    if (typeof flags.port !== 'string' || !/^\d+$/.test(flags.port.trim())) {
      return {
        ok: false,
        error: createHarborError('INVALID_ARGUMENT', 'Invalid --port value; expected an integer between 0 and 65535')
      }
    }
    const parsed = Number.parseInt(flags.port.trim(), 10)
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
      return {
        ok: false,
        error: createHarborError('INVALID_ARGUMENT', `Invalid --port value "${flags.port}"; expected 0..65535`)
      }
    }
    wsPort = parsed
  }

  let wsAllowedOrigins: string | undefined
  if (flags['allowed-origins'] !== undefined) {
    if (typeof flags['allowed-origins'] !== 'string') {
      return {
        ok: false,
        error: createHarborError(
          'INVALID_ARGUMENT',
          'Invalid --allowed-origins value; expected a comma-separated list of origins'
        )
      }
    }
    const parsedOrigins = parseAllowedOrigins(flags['allowed-origins'])
    if (parsedOrigins.invalid.length > 0) {
      return {
        ok: false,
        error: createHarborError(
          'INVALID_ARGUMENT',
          `Invalid --allowed-origins value(s): ${parsedOrigins.invalid.join(', ')}`
        )
      }
    }
    wsAllowedOrigins = flags['allowed-origins']
  }

  return { ok: true, wsHost, wsPort, wsAllowedOrigins }
}

async function handleStart(input: DaemonCommandInput): Promise<DaemonCommandResult> {
  const parsedOpts = parseDaemonStartOptions(input.flags)
  if (!parsedOpts.ok) {
    return { exitCode: 2, error: parsedOpts.error }
  }

  const harborHome = input.harborHome ?? resolveHarborHome()
  const serverEntry =
    typeof input.flags['server-entry'] === 'string' ? input.flags['server-entry'] : undefined
  const launch = await spawnDaemon({
    harborHome,
    serverEntry,
    wsHost: parsedOpts.wsHost,
    wsPort: parsedOpts.wsPort,
    wsAllowedOrigins: parsedOpts.wsAllowedOrigins
  })
  if (!launch.ok) {
    return { exitCode: 1, error: launch.error }
  }

  let statusPayload: Record<string, unknown> = {}
  const clientRes = await connectRpcClient({ harborHome, autoStart: false })
  if (clientRes.ok) {
    try {
      const statusRes = await clientRes.value.call<Record<string, unknown>>(
        RPC_METHOD.DAEMON_STATUS
      )
      if (statusRes.ok && statusRes.value && typeof statusRes.value === 'object') {
        statusPayload = statusRes.value
      }
    } finally {
      await clientRes.value.close()
    }
  }

  const wsUrl = launch.value.metadata?.wsUrl ?? statusPayload.wsUrl
  const localWsUrl = resolveLocalConnectUrl(wsUrl)
  const hasStartOverrides =
    parsedOpts.wsHost !== undefined ||
    parsedOpts.wsPort !== undefined ||
    parsedOpts.wsAllowedOrigins !== undefined
  const warning =
    !launch.value.started && hasStartOverrides
      ? 'Harbor daemon is already running; new --host/--port/--allowed-origins options were ignored. Run "harbor daemon stop" first and start again.'
      : undefined

  const data = {
    running: true,
    started: launch.value.started,
    pid: launch.value.pid ?? statusPayload.pid,
    socketPath: launch.value.paths.socketPath,
    tokenPath: launch.value.paths.tokenPath,
    wsUrl,
    ...(localWsUrl ? { localWsUrl } : {}),
    bootId: launch.value.metadata?.bootId ?? statusPayload.bootId,
    ...statusPayload,
    ...(warning ? { warning } : {})
  }

  const prefix = launch.value.started
    ? 'Started Harbor daemon'
    : 'Harbor daemon is already running'
  const lines = [`${prefix} (pid: ${String(data.pid ?? 'unknown')}, socket: ${data.socketPath})`]
  if (data.wsUrl) {
    lines.push(`  ws:      ${String(data.wsUrl)}`)
    if (localWsUrl) {
      lines.push(`  local:   ${localWsUrl}`)
    }
  }
  lines.push(`  token:   ${data.tokenPath}`)
  if (warning) {
    lines.push(`  warning: ${warning}`)
  }
  return { exitCode: 0, data, text: lines.join('\n') }
}

async function waitStopped(path: string): Promise<boolean> {
  for (let i = 0; i < 100; i++) {
    if (await probeDaemonSocket(path, 100) === 'dead') return true
    await delay(50)
  }
  return false
}

async function handleStop(input: DaemonCommandInput): Promise<DaemonCommandResult> {
  const harborHome = input.harborHome ?? resolveHarborHome()
  const paths = resolveDaemonPaths(harborHome)
  if (input.flags.preserve && input.flags.all) {
    return { exitCode: 2, error: createHarborError('INVALID_ARGUMENT', 'Choose --all or --preserve') }
  }
  if (input.flags.preserve !== undefined && input.flags.preserve !== true) {
    return { exitCode: 2, error: createHarborError('INVALID_ARGUMENT', 'Use --preserve without a value') }
  }
  const stopProcessHost = !input.flags.preserve
  const hostSocket = join(paths.runDir, 'process-host.sock')
  const failed = (message: string) => ({ exitCode: 1, error: createHarborError('UNAVAILABLE', message) })
  const probe = await probeDaemonSocket(paths.socketPath)

  if (probe === 'dead') {
    const stoppedHost = stopProcessHost && await probeDaemonSocket(hostSocket) !== 'dead'
    if (stoppedHost) {
      try {
        const entry = join(dirname(resolveServerEntry()), 'process-host.js')
        await promisify(execFile)(process.execPath, [entry, '--stop-orphan', paths.runDir], { timeout: 5000 })
        if (!await waitStopped(hostSocket)) return failed('Process host did not stop')
      } catch {
        return failed('Could not confirm shutdown of the detached process host')
      }
    }
    return {
      exitCode: 0,
      data: {
        running: false,
        stopped: stoppedHost,
        stoppedProcessHost: stoppedHost,
        socketPath: paths.socketPath
      },
      text: stoppedHost
        ? 'Harbor daemon was not running; stopped process-host sidecar'
        : 'Harbor daemon is not running'
    }
  }

  if (probe === 'indeterminate') {
    return {
      exitCode: 1,
      error: createHarborError(
        'UNAVAILABLE',
        `Cannot reach daemon socket ${paths.socketPath} (state indeterminate)`
      )
    }
  }

  const clientRes = await connectRpcClient({ harborHome, autoStart: false })
  if (!clientRes.ok) {
    return { exitCode: 1, error: clientRes.error }
  }

  try {
    const shutdownRes = await clientRes.value.call(RPC_METHOD.DAEMON_SHUTDOWN, {
      stopProcessHost
    })
    if (!shutdownRes.ok) {
      return { exitCode: 1, error: shutdownRes.error }
    }
    if (!await waitStopped(paths.socketPath)) return failed('Daemon did not stop')
    if (stopProcessHost && !await waitStopped(hostSocket)) return failed('Process host did not stop')
    return {
      exitCode: 0,
      data: {
        running: false,
        stopped: true,
        stopProcessHost,
        socketPath: paths.socketPath
      },
      text: stopProcessHost
        ? 'Harbor daemon and process-host sidecar stopped'
        : 'Harbor daemon stopped (live sessions preserved in process-host)'
    }
  } finally {
    await clientRes.value.close()
  }
}

async function handleStatus(input: DaemonCommandInput): Promise<DaemonCommandResult> {
  const harborHome = input.harborHome ?? resolveHarborHome()
  const paths = resolveDaemonPaths(harborHome)
  const probe = await probeDaemonSocket(paths.socketPath)

  if (probe === 'dead') {
    const data = { running: false, socketPath: paths.socketPath }
    return { exitCode: 0, data, text: formatStatusText(data) }
  }

  if (probe === 'indeterminate') {
    return {
      exitCode: 1,
      error: createHarborError(
        'UNAVAILABLE',
        `Daemon socket ${paths.socketPath} probe was indeterminate`
      )
    }
  }

  const pidRes = await readDaemonPid(paths.pidPath)
  const clientRes = await connectRpcClient({ harborHome, autoStart: false })
  if (!clientRes.ok) {
    return { exitCode: 1, error: clientRes.error }
  }

  try {
    const statusRes = await clientRes.value.call<Record<string, unknown>>(
      RPC_METHOD.DAEMON_STATUS
    )
    if (!statusRes.ok) {
      return { exitCode: 1, error: statusRes.error }
    }
    const statusObj =
      statusRes.value && typeof statusRes.value === 'object' ? statusRes.value : {}
    const wsUrl = statusObj.wsUrl ?? (pidRes.ok ? pidRes.value.wsUrl : undefined)
    const localWsUrl = resolveLocalConnectUrl(wsUrl)
    const data: Record<string, unknown> = {
      running: true,
      socketPath: paths.socketPath,
      tokenPath: paths.tokenPath,
      ...(pidRes.ok ? pidRes.value : {}),
      ...statusObj,
      ...(localWsUrl ? { localWsUrl } : {})
    }
    return { exitCode: 0, data, text: formatStatusText(data) }
  } finally {
    await clientRes.value.close()
  }
}

async function handleAutostart(input: DaemonCommandInput): Promise<DaemonCommandResult> {
  const action = input.positionals[0] ?? 'status'
  if (action !== 'status' && action !== 'enable' && action !== 'disable') {
    return {
      exitCode: 2,
      error: createHarborError(
        'INVALID_ARGUMENT',
        `Unknown autostart action "${action}". Usage: harbor daemon autostart <status|enable|disable> [--json]`
      )
    }
  }
  const harborHome = input.harborHome ?? resolveHarborHome()
  const serverEntry =
    typeof input.flags['server-entry'] === 'string' ? input.flags['server-entry'] : undefined
  const clientRes = await connectRpcClient({ harborHome, ...(serverEntry ? { serverEntry } : {}) })
  if (!clientRes.ok) {
    return { exitCode: 1, error: clientRes.error }
  }
  try {
    const res = await clientRes.value.call<DaemonAutostartResult>(RPC_METHOD.DAEMON_AUTOSTART, { action })
    if (!res.ok) return { exitCode: 1, error: res.error }
    const data = res.value
    const lines = !data.supported
      ? [`Autostart unsupported on ${data.platform}: ${data.reason ?? 'unknown reason'}`]
      : [
          `Autostart (${data.platform}): ${data.enabled ? 'enabled' : 'disabled'}`,
          ...(data.servicePath ? [`  file: ${data.servicePath}`] : []),
          ...(data.reason ? [`  note: ${data.reason}`] : [])
        ]
    return { exitCode: 0, data, text: lines.join('\n') }
  } finally {
    await clientRes.value.close()
  }
}

async function handleModules(input: DaemonCommandInput): Promise<DaemonCommandResult> {
  const action = input.positionals[0] ?? 'status'
  const harborHome = input.harborHome ?? resolveHarborHome()
  if (action === 'check-downgrade') {
    const explicitServerEntry =
      typeof input.flags['server-entry'] === 'string' ? input.flags['server-entry'] : undefined
    const compat = await checkBusinessCompatibility(harborHome, explicitServerEntry)
    if (!compat.ok) return { exitCode: 1, error: compat.error }
    return {
      exitCode: 0,
      data: { compatible: true },
      text: 'Business selection compatibility verified'
    }
  }
  const toggle = action === 'enable' || action === 'disable'
  const target = input.positionals[1]
  if (toggle && target !== 'task' && target !== 'bot') {
    return {
      exitCode: 2,
      error: createHarborError(
        'INVALID_ARGUMENT',
        'Expected "task" or "bot". Usage: harbor daemon modules <status|enable|disable|check-downgrade> [task|bot]'
      )
    }
  }
  if (!toggle && action !== 'status') {
    return {
      exitCode: 2,
      error: createHarborError(
        'INVALID_ARGUMENT',
        `Unknown modules action "${action}". Usage: harbor daemon modules <status|enable|disable|check-downgrade> [task|bot]`
      )
    }
  }
  const clientRes = await connectRpcClient({ harborHome, autoStart: false })
  if (!clientRes.ok) {
    return { exitCode: 1, error: clientRes.error }
  }
  try {
    const statusRes = await clientRes.value.call<PluginStatus[]>(RPC_METHOD.DAEMON_PLUGINS, {
      action: 'status',
      businessVersion: 1
    })
    if (!statusRes.ok) return { exitCode: 1, error: statusRes.error }
    if (!toggle) {
      return {
        exitCode: 0,
        data: statusRes.value,
        text: JSON.stringify(statusRes.value, null, 2)
      }
    }
    const row = statusRes.value.find((item) => item.id === target)
    if (
      row?.business?.version !== 1 ||
      typeof row.business.generation !== 'string' ||
      !row.business.generation ||
      !row.revision
    ) {
      return {
        exitCode: 1,
        error: createHarborError('UNAVAILABLE', 'Host does not support business control v1')
      }
    }
    const reply = await clientRes.value.call<PluginStatus[]>(RPC_METHOD.DAEMON_PLUGINS, {
      action: 'setEnabled',
      businessVersion: 1,
      id: target,
      enabled: action === 'enable',
      generation: row.business.generation,
      revision: row.revision
    })
    if (!reply.ok) return { exitCode: 1, error: reply.error }
    return {
      exitCode: 0,
      data: reply.value,
      text: JSON.stringify(reply.value, null, 2)
    }
  } finally {
    await clientRes.value.close()
  }
}

export async function runDaemonCommand(
  input: DaemonCommandInput
): Promise<DaemonCommandResult> {
  switch (input.subcommand) {
    case 'start':
      return handleStart(input)
    case 'restart': {
      const parsed = parseDaemonStartOptions(input.flags)
      if (!parsed.ok) return { exitCode: 2, error: parsed.error }
      const compatible = await checkBusinessCompatibility(input.harborHome ?? resolveHarborHome(), resolveServerEntry())
      if (!compatible.ok) return { exitCode: 1, error: compatible.error }
      const stopped = await handleStop({ ...input, flags: { ...input.flags, preserve: true } })
      if (stopped.exitCode !== 0) return stopped
      if ((stopped.data as { stopped: boolean }).stopped) {
        const path = resolveDaemonPaths(input.harborHome).pidPath
        for (let i = 0; i < 100 && (await readDaemonPid(path)).ok; i++) await delay(50)
        if ((await readDaemonPid(path)).ok) {
          return { exitCode: 1, error: createHarborError('TIMEOUT', 'Previous daemon has not finished shutdown') }
        }
      }
      return handleStart(input)
    }
    case 'stop':
      return handleStop(input)
    case 'status':
      return handleStatus(input)
    case 'autostart':
      return handleAutostart(input)
    case 'modules':
      return handleModules(input)
    default:
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          `Unknown daemon subcommand "${input.subcommand ?? ''}". Usage: harbor daemon <start|restart|stop|status|autostart|modules> [--json]`
        )
      }
  }
}
