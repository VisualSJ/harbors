import {
  createHarborError,
  err,
  type ExternalAgentSessionSummary,
  type IStructuredAgentSession,
  type Result,
  type StructuredAgentAttachOptions,
  type StructuredAgentSpawnOptions
} from '@harbor/contracts'
import { createAcpRpcTransport, performAcpHandshake } from '../../acp-client.js'
import { resolveAntigravityBinary } from '../../binary.js'
import {
  listAntigravitySessionsViaAcp,
  listCachedAntigravitySessions,
  type ListAntigravitySessionsOptions
} from '../../external-discovery.js'
import { attachAntigravityProcess, spawnAntigravityProcess } from '../../process.js'
import { createAntigravitySession } from '../../session.js'

export const ANTIGRAVITY_LEGACY_EFFORT_LEVELS = ['low', 'medium', 'high'] as const

export function buildLegacyAntigravityArgs(
  options: StructuredAgentSpawnOptions
): readonly string[] {
  if (options.argsOverride !== undefined) {
    return options.argsOverride
  }
  const args = ['acp']
  if (options.replyOnly) {
    return args
  }
  if (options.safetyMode === 'bypass') {
    args.push('--dangerously-skip-permissions')
  }
  if (options.attachmentDir) {
    args.push('--add-dir', options.attachmentDir)
  }
  return args
}

export async function listLegacyAntigravityExternalSessions(
  listOpts: ListAntigravitySessionsOptions
): Promise<Result<readonly ExternalAgentSessionSummary[]>> {
  return listCachedAntigravitySessions(listOpts, listAntigravitySessionsViaAcp)
}

export async function spawnLegacyAntigravitySession(
  options: StructuredAgentSpawnOptions,
  resolvedBinary?: string | null
): Promise<Result<IStructuredAgentSession>> {
  const command =
    resolvedBinary ??
    (await resolveAntigravityBinary({
      commandOverride: options.commandOverride,
      env: options.env
    })) ??
    options.commandOverride ??
    'agy'
  const args = buildLegacyAntigravityArgs(options)
  const spawned = await spawnAntigravityProcess({
    sessionId: options.sessionId,
    command,
    args,
    cwd: options.cwd,
    env: options.env,
    processHost: options.processHost,
    meta: {
      kind: 'pipe',
      agentKind: 'antigravity',
      workspaceId: options.workspaceId,
      cwd: options.cwd,
      command,
      args,
      custom: { driver: 'acp-legacy' }
    },
    missingCommandHint: `Executable "${options.commandOverride ?? 'agy'}" was not found on PATH. Install Antigravity CLI (agy) or specify a command override.`,
    launchErrorPrefix: 'Failed to launch Antigravity CLI: '
  })
  if (!spawned.ok) {
    return spawned
  }

  const proc = spawned.value
  const transport = createAcpRpcTransport(proc)
  const spawnReady = await proc.waitForSpawn()
  if (!spawnReady.ok) {
    return spawnReady
  }
  const handshake = await performAcpHandshake(proc, transport, options)
  if (!handshake.ok) {
    return handshake
  }

  return createAntigravitySession(proc, transport, handshake.value, options, args, {
    driverId: 'acp-legacy',
    legacyEffortFallback: true
  })
}

export async function attachLegacyAntigravitySession(
  options: StructuredAgentAttachOptions
): Promise<Result<IStructuredAgentSession>> {
  const acpSessionId = options.hostedProcess.meta.externalSessionId
  if (!acpSessionId) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `Cannot reattach Antigravity session "${options.hostedProcess.sessionId}": missing externalSessionId metadata`
      )
    )
  }

  const attached = await options.processHost.attach(
    options.hostedProcess.sessionId,
    options.hostedProcess.meta.ackSeq ?? 0
  )
  if (!attached.ok) {
    return attached
  }

  const proc = attachAntigravityProcess(attached.value, options.processHost)
  const transport = createAcpRpcTransport(proc, { startInRuntimePhase: true })
  return createAntigravitySession(
    proc,
    transport,
    { acpSessionId, sessionNewResult: null },
    {
      sessionId: options.hostedProcess.sessionId,
      acpSessionId,
      sessionNewResult: null,
      reattachFrom: attached.value.info
    },
    undefined,
    {
      driverId: 'acp-legacy',
      legacyEffortFallback: true
    }
  )
}
