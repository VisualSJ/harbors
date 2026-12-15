import {
  createHarborError,
  RPC_METHOD,
  type HarborError,
  type SessionRecord,
  type TerminalSnapshot
} from '@harbor/contracts'
import { connectRpcClient } from '../../rpc-client/index.js'

export interface TerminalCommandInput {
  readonly subcommand?: string
  readonly positionals: readonly string[]
  readonly flags: Readonly<Record<string, string | boolean>>
  readonly json: boolean
  readonly harborHome?: string
}

export interface TerminalCommandResult {
  readonly exitCode: number
  readonly data?: unknown
  readonly text?: string
  readonly error?: HarborError
}

function stringFlag(
  flags: Readonly<Record<string, string | boolean>>,
  ...names: string[]
): string | undefined {
  for (const name of names) {
    const value = flags[name]
    if (typeof value === 'string' && value.length > 0) {
      return value
    }
  }
  return undefined
}

function parseIntFlag(
  flags: Readonly<Record<string, string | boolean>>,
  name: string
): number | undefined {
  const raw = flags[name]
  if (typeof raw !== 'string') return undefined
  const parsed = Number.parseInt(raw, 10)
  return Number.isNaN(parsed) ? undefined : parsed
}

function formatSessionList(sessions: readonly SessionRecord[]): string {
  if (sessions.length === 0) {
    return 'No terminal sessions found.'
  }
  return sessions
    .map(
      (s) =>
        `${s.sessionId}\t${s.workspaceId}\t${s.execution?.status ?? s.status}\t${s.agentMode}${s.agentKind ? `:${s.agentKind}` : ''}\t${s.title || s.cwd}`
    )
    .join('\n')
}

export async function runTerminalCommand(
  input: TerminalCommandInput
): Promise<TerminalCommandResult> {
  const sub = input.subcommand
  if (!sub || !['new', 'ls', 'list', 'send', 'kill'].includes(sub)) {
    return {
      exitCode: 2,
      error: createHarborError(
        'INVALID_ARGUMENT',
        `Unknown term subcommand "${sub ?? ''}". Usage: harbor term <new|ls|send|kill> [--json]`
      )
    }
  }

  if (sub === 'new') {
    const workspaceId = stringFlag(input.flags, 'ws', 'workspace') ?? input.positionals[0]
    if (!workspaceId) {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          'Missing workspaceId. Usage: harbor term new --ws <workspaceId> [--cols <n>] [--rows <n>] [--cmd <command>]'
        )
      }
    }

    const cols = parseIntFlag(input.flags, 'cols') ?? process.stdout.columns ?? 120
    const rows = parseIntFlag(input.flags, 'rows') ?? process.stdout.rows ?? 36
    const command = stringFlag(input.flags, 'cmd', 'command')

    const clientRes = await connectRpcClient({ harborHome: input.harborHome })
    if (!clientRes.ok) return { exitCode: 1, error: clientRes.error }

    try {
      const res = await clientRes.value.call<TerminalSnapshot>(RPC_METHOD.TERMINAL_CREATE, {
        workspaceId,
        cols,
        rows,
        ...(command ? { command } : {})
      })
      if (!res.ok) return { exitCode: 1, error: res.error }
      const snap = res.value
      return {
        exitCode: 0,
        data: snap,
        text: `Created terminal session ${snap.sessionId} (${snap.cols}x${snap.rows}, cwd: ${snap.cwd})`
      }
    } finally {
      await clientRes.value.close()
    }
  }

  if (sub === 'ls' || sub === 'list') {
    const workspaceFilter = stringFlag(input.flags, 'ws', 'workspace')
    const clientRes = await connectRpcClient({ harborHome: input.harborHome })
    if (!clientRes.ok) return { exitCode: 1, error: clientRes.error }

    try {
      const res = await clientRes.value.call<readonly SessionRecord[]>(RPC_METHOD.SESSION_LIST)
      if (!res.ok) return { exitCode: 1, error: res.error }
      const all = Array.isArray(res.value) ? res.value : []
      const sessions = workspaceFilter
        ? all.filter((s) => s.workspaceId === workspaceFilter)
        : all
      return {
        exitCode: 0,
        data: sessions,
        text: formatSessionList(sessions)
      }
    } finally {
      await clientRes.value.close()
    }
  }

  if (sub === 'send') {
    const sessionId = stringFlag(input.flags, 'session') ?? input.positionals[0]
    const textParts =
      typeof input.flags.session === 'string' ? input.positionals : input.positionals.slice(1)
    const rawText = textParts.join(' ')

    if (!sessionId || rawText.length === 0) {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          'Missing sessionId or input text. Usage: harbor term send <sessionId> <text> [--fg-pgid <n>] [--enter]'
        )
      }
    }

    const appendNewline = Boolean(input.flags.enter) || Boolean(input.flags.newline)
    const payload = appendNewline ? `${rawText}\r` : rawText

    const fgPgidRaw = input.flags['fg-pgid']
    let expectedFgPgid: number | undefined
    if (typeof fgPgidRaw === 'string') {
      expectedFgPgid = Number.parseInt(fgPgidRaw, 10)
      if (Number.isNaN(expectedFgPgid)) {
        return {
          exitCode: 2,
          error: createHarborError('INVALID_ARGUMENT', `Invalid --fg-pgid value: ${fgPgidRaw}`)
        }
      }
    }

    const clientRes = await connectRpcClient({ harborHome: input.harborHome })
    if (!clientRes.ok) return { exitCode: 1, error: clientRes.error }

    try {
      const writeRes =
        expectedFgPgid !== undefined
          ? clientRes.value.sendPtyFencedWrite(sessionId, expectedFgPgid, payload)
          : clientRes.value.sendPtyWrite(sessionId, payload)

      if (!writeRes.ok) {
        return { exitCode: 1, error: writeRes.error }
      }

      return {
        exitCode: 0,
        data: {
          sessionId,
          bytes: Buffer.byteLength(payload, 'utf8'),
          fenced: expectedFgPgid !== undefined,
          ...(expectedFgPgid !== undefined ? { expectedFgPgid } : {})
        },
        text:
          expectedFgPgid !== undefined
            ? `Sent fenced input to ${sessionId} (expectedFgPgid=${expectedFgPgid})`
            : `Sent input to ${sessionId}`
      }
    } finally {
      await clientRes.value.close()
    }
  }

  // kill
  const sessionId = stringFlag(input.flags, 'session') ?? input.positionals[0]
  if (!sessionId) {
    return {
      exitCode: 2,
      error: createHarborError(
        'INVALID_ARGUMENT',
        'Missing sessionId. Usage: harbor term kill <sessionId> [--signal <sig>]'
      )
    }
  }
  const signal = stringFlag(input.flags, 'signal')

  const clientRes = await connectRpcClient({ harborHome: input.harborHome })
  if (!clientRes.ok) return { exitCode: 1, error: clientRes.error }

  try {
    const res = await clientRes.value.call(RPC_METHOD.TERMINAL_KILL, {
      sessionId,
      ...(signal ? { signal } : {})
    })
    if (!res.ok) return { exitCode: 1, error: res.error }
    return {
      exitCode: 0,
      data: { sessionId, killed: true, ...(signal ? { signal } : {}) },
      text: `Killed terminal session ${sessionId}`
    }
  } finally {
    await clientRes.value.close()
  }
}
