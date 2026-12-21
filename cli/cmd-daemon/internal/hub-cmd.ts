import {
  createHarborError,
  HUB_SECRET_MIN_LENGTH,
  RPC_METHOD,
  type HarborError,
  type HubInviteResult,
  type HubStatus,
  type HubVisibility
} from '@harbor/contracts'
import { connectRpcClient, resolveHarborHome } from '../../rpc-client/index.js'

async function readSecretFromStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new Error('Refusing to read --secret-stdin from an interactive TTY; pipe the secret via stdin or set HARBOR_HUB_SECRET')
  }
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.byteLength
    if (total > 4096) throw new Error('Secret from stdin exceeds maximum length')
    chunks.push(buf)
  }
  return Buffer.concat(chunks).toString('utf8').trim()
}

export interface HubCommandInput {
  readonly subcommand?: string
  readonly positionals: readonly string[]
  readonly flags: Readonly<Record<string, string | boolean>>
  readonly json: boolean
  readonly harborHome?: string
}

export interface HubCommandResult {
  readonly exitCode: number
  readonly data?: unknown
  readonly text?: string
  readonly error?: HarborError
}

function formatHubStatus(status: HubStatus): string {
  const officialLabel = !status.allowOfficial
    ? 'disabled'
    : status.officialOnline
      ? `enabled (online${status.officialRttMs !== undefined ? ` · ${status.officialRttMs}ms` : ''} · ${status.officialUrl})`
      : `enabled (connecting · ${status.officialUrl}${status.officialLastError ? ` · ${status.officialLastError}` : ''})`
  const lines = [
    `Harbor Hub Connectivity (${status.name ?? 'Harbor Host'})`,
    `  nodeId:   ${status.nodeId}`,
    `  lan:      ${status.allowLan ? `enabled (${status.lanUrls.join(', ') || 'listening'})` : 'disabled'}`,
    `  official: ${officialLabel}`
  ]
  if (status.pairWebBaseUrl) {
    lines.push(`  pairWeb:  ${status.pairWebBaseUrl}`)
  }
  if (status.securityPersistenceDegraded) {
    lines.push(`  WARNING:  ${status.securityPersistenceWarning || 'Security audit persistence degraded'}`)
  }
  if (status.restoreError) {
    lines.push(`  WARNING:  ${status.restoreError}`)
  }
  if (status.pairWebUrlWarning) {
    lines.push(`  WARNING:  ${status.pairWebUrlWarning}`)
  }
  if (status.allowLan && (status.lanInviteExpiresAtMs || status.lanInviteUrl)) {
    lines.push('  lanPair:  [hidden; run "harbor hub invite --hub lan" to generate a one-time link]')
  }
  if (status.allowOfficial && (status.officialInviteExpiresAtMs || status.officialInviteUrl)) {
    lines.push('  cloudPair:[hidden; run "harbor hub invite --hub official" to generate a one-time link]')
  }
  if (status.upstreams.length === 0) {
    lines.push('  upstreams: none')
  } else {
    lines.push(`  upstreams (${status.upstreams.length}):`)
    for (const u of status.upstreams) {
      const state = !u.enabled
        ? 'paused'
        : u.online
          ? `online${u.rttMs !== undefined ? ` · ${u.rttMs}ms` : ''}`
          : `offline${u.lastError ? ` (${u.lastError})` : ''}`
      lines.push(`    - ${u.hubId}  ${u.name}  ${u.url}  [${u.visibility}]  ${state}`)
    }
  }
  if (status.pending.length > 0) {
    lines.push(`  Verify the SAS before granting full control of this computer, including commands and device approvals. Pending SAS approvals (${status.pending.length}):`)
    for (const p of status.pending) {
      lines.push(`    - ${p.requestId}  [${p.kind}] ${p.name} via ${p.hubName}  SAS: ${p.code}`)
    }
  }
  if (status.devices.length > 0) {
    const nowMs = status.serverTimeMs ?? Date.now()
    lines.push(`  authorized browsers (${status.devices.length}):`)
    for (const d of status.devices) {
      const graceNote =
        d.graceExpiresAtMs !== undefined
          ? ` [grace · ${Math.max(0, Math.ceil((d.graceExpiresAtMs - nowMs) / 86_400_000))}d left]`
          : ''
      lines.push(`    - ${d.deviceId.slice(0, 12)}  ${d.name} (${d.hubName})${d.multiHost ? ' [multi-host]' : ''}${graceNote}`)
    }
  }
  return lines.join('\n')
}

export async function runHubCommand(input: HubCommandInput): Promise<HubCommandResult> {
  if (process.env.HARBOR_MANAGED_AGENT === '1' || process.env.HARBOR_SESSION_ID) {
    return {
      exitCode: 1,
      error: createHarborError('UNAUTHORIZED', '受管 Agent 子进程无权调用 harbor hub 连接管理命令')
    }
  }

  const sub = input.subcommand ?? 'status'
  const harborHome = input.harborHome ?? resolveHarborHome()
  const serverEntry =
    typeof input.flags['server-entry'] === 'string' ? input.flags['server-entry'] : undefined

  const clientRes = await connectRpcClient({
    harborHome,
    ...(serverEntry ? { serverEntry } : {})
  })
  if (!clientRes.ok) {
    return { exitCode: 1, error: clientRes.error }
  }
  const rpc = clientRes.value

  try {
    switch (sub) {
      case 'status': {
        const res = await rpc.call<HubStatus>(RPC_METHOD.HUB_STATUS, {})
        if (!res.ok) return { exitCode: 1, error: res.error }
        return { exitCode: 0, data: res.value, text: formatHubStatus(res.value) }
      }
      case 'lan': {
        const toggle = input.positionals[0]
        if (toggle !== 'on' && toggle !== 'off') {
          return {
            exitCode: 2,
            error: createHarborError('INVALID_ARGUMENT', 'Usage: harbor hub lan <on|off> [--json]')
          }
        }
        const host = typeof input.flags.host === 'string' ? input.flags.host.trim() : undefined
        const res = await rpc.call<HubStatus>(RPC_METHOD.HUB_MANAGE, {
          action: 'setLan',
          enabled: toggle === 'on',
          ...(host ? { host } : {})
        })
        if (!res.ok) return { exitCode: 1, error: res.error }
        return { exitCode: 0, data: res.value, text: formatHubStatus(res.value) }
      }
      case 'official': {
        const toggle = input.positionals[0]
        if (toggle !== 'on' && toggle !== 'off') {
          return {
            exitCode: 2,
            error: createHarborError('INVALID_ARGUMENT', 'Usage: harbor hub official <on|off> [--json]')
          }
        }
        const res = await rpc.call<HubStatus>(RPC_METHOD.HUB_MANAGE, {
          action: 'setOfficial',
          enabled: toggle === 'on'
        })
        if (!res.ok) return { exitCode: 1, error: res.error }
        return { exitCode: 0, data: res.value, text: formatHubStatus(res.value) }
      }
      case 'add': {
        const url = input.positionals[0]?.trim()
        const secretFromStdin = input.flags['secret-stdin'] === true
        let secret = ''
        if (secretFromStdin) {
          try {
            secret = await readSecretFromStdin()
          } catch (error) {
            return {
              exitCode: 2,
              error: createHarborError('INVALID_ARGUMENT', error instanceof Error ? error.message : 'Failed to read secret from stdin')
            }
          }
        } else if (typeof input.flags.secret === 'string') {
          secret = input.flags.secret.trim()
        } else if (process.env.HARBOR_HUB_SECRET?.trim()) {
          secret = process.env.HARBOR_HUB_SECRET.trim()
        }
        const isPublicFlag = input.flags.public === true
        if (!url || (isPublicFlag && secret.length > 0)) {
          return {
            exitCode: 2,
            error: createHarborError(
              'INVALID_ARGUMENT',
              'Usage: harbor hub add <ws-or-wss-url> [--secret-stdin | --secret <hubSecret> | --public] [--name <label>] [--visibility paired_only|discoverable] (or set HARBOR_HUB_SECRET)'
            )
          }
        }
        if (secret.length > 0 && secret.length < HUB_SECRET_MIN_LENGTH) {
          return {
            exitCode: 2,
            error: createHarborError(
              'INVALID_ARGUMENT',
              `Invalid secret; expected at least ${HUB_SECRET_MIN_LENGTH} characters (or omit for --public Hub)`
            )
          }
        }
        const rawVis = typeof input.flags.visibility === 'string' ? input.flags.visibility.trim() : undefined
        if (rawVis !== undefined && rawVis !== 'paired_only' && rawVis !== 'discoverable') {
          return {
            exitCode: 2,
            error: createHarborError('INVALID_ARGUMENT', 'Invalid --visibility; expected paired_only or discoverable')
          }
        }
        let defaultName = 'External Hub'
        try {
          defaultName = new URL(/^[a-z]+:\/\//i.test(url) ? url : `ws://${url}`).host
        } catch {
          // Use fallback
        }
        const name = typeof input.flags.name === 'string' && input.flags.name.trim() ? input.flags.name.trim() : defaultName
        const res = await rpc.call<HubStatus>(RPC_METHOD.HUB_MANAGE, {
          action: 'addUpstream',
          name,
          url,
          ...(secret ? { secret } : {}),
          ...(rawVis ? { visibility: rawVis as HubVisibility } : {})
        })
        if (!res.ok) return { exitCode: 1, error: res.error }
        return { exitCode: 0, data: res.value, text: formatHubStatus(res.value) }
      }
      case 'remove':
      case 'rm': {
        const hubId = input.positionals[0]?.trim()
        if (!hubId) {
          return {
            exitCode: 2,
            error: createHarborError('INVALID_ARGUMENT', 'Usage: harbor hub remove <hubId>')
          }
        }
        const res = await rpc.call<HubStatus>(RPC_METHOD.HUB_MANAGE, {
          action: 'removeUpstream',
          hubId
        })
        if (!res.ok) return { exitCode: 1, error: res.error }
        return { exitCode: 0, data: res.value, text: formatHubStatus(res.value) }
      }
      case 'invite': {
        const hubId = typeof input.flags.hub === 'string' ? input.flags.hub.trim() : undefined
        const host = typeof input.flags.host === 'string' ? input.flags.host.trim() : undefined
        const kind = input.flags.kind === 'node' ? 'node' : 'device'
        const res = await rpc.call<HubStatus & { readonly invite?: HubInviteResult }>(RPC_METHOD.HUB_MANAGE, {
          action: 'createInvite',
          kind,
          ...(hubId ? { hubId } : {}),
          ...(host ? { host } : {})
        })
        if (!res.ok) return { exitCode: 1, error: res.error }
        const invite = res.value.invite
        return {
          exitCode: 0,
          data: invite ?? res.value,
          text: invite
            ? `Pairing link (${invite.hubName}, valid for 120s, single-use):\n  ${invite.url}${
                invite.pairWebWarning ? `\n  WARNING: ${invite.pairWebWarning}` : ''
              }`
            : formatHubStatus(res.value)
        }
      }
      case 'decide': {
        const requestId = input.positionals[0]?.trim()
        const allow = input.flags.allow === true
        const deny = input.flags.deny === true
        if (!requestId || allow === deny || allow !== (input.flags['full-trust'] === true)) {
          return {
            exitCode: 2,
            error: createHarborError(
              'INVALID_ARGUMENT',
              'Usage: harbor hub decide <requestId> <--allow --full-trust|--deny>. Full trust grants control of this computer, commands, settings and new devices. Verify the SAS first.'
            )
          }
        }
        const res = await rpc.call<HubStatus>(RPC_METHOD.HUB_MANAGE, {
          action: 'decidePairing',
          requestId,
          allow,
          ...(allow ? { fullTrust: true } : {})
        })
        if (!res.ok) return { exitCode: 1, error: res.error }
        return { exitCode: 0, data: res.value, text: formatHubStatus(res.value) }
      }
      case 'frontend': {
        const rawUrl = input.positionals[0]?.trim()
        if (!rawUrl) {
          return {
            exitCode: 2,
            error: createHarborError('INVALID_ARGUMENT', 'Usage: harbor hub frontend <https-url|clear>')
          }
        }
        const res = await rpc.call<HubStatus>(RPC_METHOD.HUB_MANAGE, {
          action: 'setPairWebBaseUrl',
          url: rawUrl === 'clear' ? null : rawUrl
        })
        if (!res.ok) return { exitCode: 1, error: res.error }
        return { exitCode: 0, data: res.value, text: formatHubStatus(res.value) }
      }
      case 'revoke': {
        const deviceId = input.positionals[0]?.trim()
        if (!deviceId) {
          return {
            exitCode: 2,
            error: createHarborError('INVALID_ARGUMENT', 'Usage: harbor hub revoke <deviceId>')
          }
        }
        const res = await rpc.call<HubStatus>(RPC_METHOD.HUB_MANAGE, {
          action: 'revokeDevice',
          deviceId
        })
        if (!res.ok) return { exitCode: 1, error: res.error }
        return { exitCode: 0, data: res.value, text: formatHubStatus(res.value) }
      }
      default:
        return {
          exitCode: 2,
          error: createHarborError(
            'INVALID_ARGUMENT',
            `Unknown hub subcommand "${sub}". Usage: harbor hub <status|lan|official|add|remove|invite|decide|revoke>`
          )
        }
    }
  } finally {
    await rpc.close()
  }
}
