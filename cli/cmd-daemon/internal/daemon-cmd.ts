import { createHarborError, RPC_METHOD, type HarborError } from '@harbor/contracts'
import {
  connectRpcClient,
  probeDaemonSocket,
  readDaemonPid,
  resolveDaemonPaths,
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
  }
  if (data.bootId) {
    lines.push(`  bootId:  ${String(data.bootId)}`)
  }
  if (typeof data.activeSessions === 'number') {
    lines.push(`  sessions:${String(data.activeSessions)}`)
  }
  return lines.join('\n')
}

async function handleStart(input: DaemonCommandInput): Promise<DaemonCommandResult> {
  const harborHome = input.harborHome ?? resolveHarborHome()
  const serverEntry =
    typeof input.flags['server-entry'] === 'string' ? input.flags['server-entry'] : undefined
  const launch = await spawnDaemon({ harborHome, serverEntry })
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

  const data = {
    running: true,
    started: launch.value.started,
    pid: launch.value.pid ?? statusPayload.pid,
    socketPath: launch.value.paths.socketPath,
    wsUrl: launch.value.metadata?.wsUrl ?? statusPayload.wsUrl,
    bootId: launch.value.metadata?.bootId ?? statusPayload.bootId,
    ...statusPayload
  }

  const prefix = launch.value.started
    ? 'Started Harbor daemon'
    : 'Harbor daemon is already running'
  const text = `${prefix} (pid: ${String(data.pid ?? 'unknown')}, socket: ${data.socketPath})`
  return { exitCode: 0, data, text }
}

async function handleStop(input: DaemonCommandInput): Promise<DaemonCommandResult> {
  const harborHome = input.harborHome ?? resolveHarborHome()
  const paths = resolveDaemonPaths(harborHome)
  const probe = await probeDaemonSocket(paths.socketPath)

  if (probe === 'dead') {
    return {
      exitCode: 0,
      data: { running: false, stopped: false, socketPath: paths.socketPath },
      text: 'Harbor daemon is not running'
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
    const shutdownRes = await clientRes.value.call(RPC_METHOD.DAEMON_SHUTDOWN)
    if (!shutdownRes.ok) {
      return { exitCode: 1, error: shutdownRes.error }
    }
    return {
      exitCode: 0,
      data: { running: false, stopped: true, socketPath: paths.socketPath },
      text: 'Harbor daemon stopped'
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
    const data: Record<string, unknown> = {
      running: true,
      socketPath: paths.socketPath,
      ...(pidRes.ok ? pidRes.value : {}),
      ...statusObj
    }
    return { exitCode: 0, data, text: formatStatusText(data) }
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
    case 'stop':
      return handleStop(input)
    case 'status':
      return handleStatus(input)
    default:
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          `Unknown daemon subcommand "${input.subcommand ?? ''}". Usage: harbor daemon <start|stop|status> [--json]`
        )
      }
  }
}
