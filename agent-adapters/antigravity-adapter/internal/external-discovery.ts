import path from 'node:path'
import {
  createHarborError,
  err,
  ok,
  type ExternalAgentSessionSummary,
  type Result
} from '@harbor/contracts'
import { asRecord, asString, createLineParser } from '../../event-normalizer/index.js'
import { resolveAntigravityBinary } from './binary.js'
import { encodeAntigravityJsonRpcRequest, type JsonRpcId } from './parser.js'
import { spawnAntigravityProcess } from './process.js'

export interface ListAntigravitySessionsOptions {
  readonly cwd: string
  readonly env?: Readonly<Record<string, string>>
  readonly commandOverride?: string
  readonly ttlMs?: number
}

interface CachedDiscoveryEntry {
  readonly summaries: readonly ExternalAgentSessionSummary[]
  readonly expiresAtMs: number
}

const DEFAULT_DISCOVERY_CACHE_TTL_MS = 10_000
const discoveryCache = new Map<string, CachedDiscoveryEntry>()
const inFlightDiscovery = new Map<string, Promise<Result<readonly ExternalAgentSessionSummary[]>>>()

export function clearAntigravitySessionDiscoveryCache(): void {
  discoveryCache.clear()
  inFlightDiscovery.clear()
}

export async function listAntigravitySessionsViaAcp(
  listOpts: ListAntigravitySessionsOptions
): Promise<Result<readonly ExternalAgentSessionSummary[]>> {
  const resolved = await resolveAntigravityBinary({
    commandOverride: listOpts.commandOverride,
    env: listOpts.env
  })
  const command = resolved ?? listOpts.commandOverride ?? 'agy'
  const spawned = await spawnAntigravityProcess({
    sessionId: `ext-list-${Date.now()}`,
    command,
    args: ['acp'],
    cwd: listOpts.cwd,
    env: listOpts.env,
    missingCommandHint: `Executable "${listOpts.commandOverride ?? 'agy'}" was not found on PATH.`,
    launchErrorPrefix: ''
  })
  if (!spawned.ok) {
    return spawned
  }

  const proc = spawned.value
  const { exitPromise } = proc

  const pendingRpc = new Map<JsonRpcId, (msg: Record<string, unknown>) => void>()
  const lineParser = createLineParser((parsed) => {
    const rec = asRecord(parsed)
    if (!rec) return
    const method = asString(rec.method)
    const rpcId = typeof rec.id === 'string' || typeof rec.id === 'number' ? rec.id : undefined
    if (method === undefined && rpcId !== undefined) {
      const waiter = pendingRpc.get(rpcId)
      if (waiter) {
        pendingRpc.delete(rpcId)
        waiter(rec)
      }
    }
  })

  proc.onStdout((chunk) => lineParser.push(Buffer.from(chunk.data)))
  proc.onClose(() => {
    lineParser.flush()
  })

  const spawnReady = await proc.waitForSpawn()
  if (!spawnReady.ok) {
    return spawnReady
  }

  const callRpc = (
    id: JsonRpcId,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number
  ): Promise<Result<Record<string, unknown>>> =>
    new Promise((resolve) => {
      let settled = false
      const finish = (res: Result<Record<string, unknown>>): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        pendingRpc.delete(id)
        resolve(res)
      }
      const timer = setTimeout(() => {
        finish(err(createHarborError('TIMEOUT', `Antigravity ACP ${method} timed out`)))
      }, timeoutMs)
      timer.unref()
      pendingRpc.set(id, (msg) => finish(ok(msg)))
      void exitPromise.then(() => {
        finish(err(createHarborError('UNAVAILABLE', `Antigravity exited during ${method}`)))
      })
      void proc.write(encodeAntigravityJsonRpcRequest(id, method, params)).then((w) => {
        if (!w.ok) finish(w)
      })
    })

  try {
    const initRes = await callRpc(
      1,
      'initialize',
      { protocolVersion: 1, clientCapabilities: {} },
      6000
    )
    if (!initRes.ok) return initRes
    const listRes = await callRpc(2, 'session/list', { cwd: listOpts.cwd }, 8000)
    if (!listRes.ok) return listRes

    const rpcErr = asRecord(listRes.value.error)
    if (rpcErr !== null) {
      return err(
        createHarborError(
          'UNAVAILABLE',
          asString(rpcErr.message) ?? 'Failed to list Antigravity sessions'
        )
      )
    }

    const resultRec = asRecord(listRes.value.result)
    const rawSessions = Array.isArray(resultRec?.sessions) ? resultRec.sessions : []
    const summaries: ExternalAgentSessionSummary[] = []
    for (const rawItem of rawSessions) {
      const item = asRecord(rawItem)
      if (!item) continue
      const sid = asString(item.sessionId) ?? asString(item.session_id)
      if (!sid) continue
      const cwd = asString(item.cwd) ?? listOpts.cwd
      const title = asString(item.title)?.trim() || `Antigravity (${sid.slice(0, 8)})`
      const updatedAtRaw = asString(item.updatedAt) ?? asString(item.updated_at)
      const parsedTs = updatedAtRaw ? Date.parse(updatedAtRaw) : Number.NaN
      summaries.push({
        externalSessionId: sid,
        agentKind: 'antigravity',
        cwd,
        title,
        ...(Number.isFinite(parsedTs) ? { updatedAtMs: parsedTs } : {})
      })
    }
    summaries.sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0))
    return ok(summaries)
  } finally {
    await proc.terminate()
  }
}

export async function listCachedAntigravitySessions(
  listOpts: ListAntigravitySessionsOptions,
  loader: (opts: ListAntigravitySessionsOptions) => Promise<Result<readonly ExternalAgentSessionSummary[]>> = listAntigravitySessionsViaAcp
): Promise<Result<readonly ExternalAgentSessionSummary[]>> {
  const ttlMs = Math.max(0, listOpts.ttlMs ?? DEFAULT_DISCOVERY_CACHE_TTL_MS)
  const key = `${listOpts.commandOverride?.trim() || 'agy'}::${path.resolve(listOpts.cwd)}`
  const now = Date.now()

  if (ttlMs > 0) {
    const cached = discoveryCache.get(key)
    if (cached && now < cached.expiresAtMs) {
      return ok(cached.summaries)
    }
  }

  const pending = inFlightDiscovery.get(key)
  if (pending) return pending

  const run = loader(listOpts)
    .then((res) => {
      if (res.ok && ttlMs > 0) {
        discoveryCache.set(key, {
          summaries: res.value,
          expiresAtMs: Date.now() + ttlMs
        })
      }
      return res
    })
    .finally(() => {
      inFlightDiscovery.delete(key)
    })

  inFlightDiscovery.set(key, run)
  return run
}

export async function listAntigravityExternalSessions(
  listOpts: ListAntigravitySessionsOptions
): Promise<Result<readonly ExternalAgentSessionSummary[]>> {
  return listCachedAntigravitySessions(listOpts, listAntigravitySessionsViaAcp)
}
