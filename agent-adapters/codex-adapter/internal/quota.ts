import { spawn } from 'node:child_process'
import {
  ok,
  type AgentQuotaCredit,
  type AgentQuotaQueryOptions,
  type AgentQuotaSnapshot,
  type AgentQuotaWindow,
  type Result
} from '@harbor/contracts'
import {
  asNumber,
  asRecord,
  asString,
  clampPercent,
  createLineParser,
  deriveQuotaWindowState,
  formatWindowDurationLabel,
  normalizeUnixTimestampMs
} from '../../event-normalizer/index.js'
import { resolveCodexBinary } from './binary.js'

const DEFAULT_TIMEOUT_MS = 8000

function capitalizePlan(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  if (trimmed.toLowerCase() === 'api' || trimmed.toLowerCase() === 'none') return undefined
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1)
}

function formatCreditBalance(raw: unknown): string | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw.toLocaleString('en-US', { maximumFractionDigits: 2 })
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Number(raw.trim())
    if (Number.isFinite(parsed)) {
      return parsed.toLocaleString('en-US', { maximumFractionDigits: 2 })
    }
  }
  return undefined
}

function isAuthErrorMessage(text: string): boolean {
  return /(unauthenticated|not logged in|login required|auth.*required|invalid.*token|sign in|unauthorized|401)/i.test(
    text
  )
}

function isNotApplicableMessage(text: string): boolean {
  return /(api key|not supported for api|no subscription|pay-as-you-go|usage limits unavailable for api)/i.test(
    text
  )
}

function extractBucketWindow(
  rawWindow: unknown,
  id: string,
  fallbackLabel: string,
  group: string | undefined,
  spendControlReached: boolean
): AgentQuotaWindow | null {
  const rec = asRecord(rawWindow)
  if (!rec) return null

  const rawUsed = asNumber(rec.usedPercent) ?? asNumber(rec.used_percent)
  const rawRemaining = asNumber(rec.remainingPercent) ?? asNumber(rec.remaining_percent)
  let usedPercent: number | undefined
  let remainingPercent: number | undefined
  if (rawUsed !== undefined) {
    usedPercent = clampPercent(rawUsed)
    remainingPercent = clampPercent(100 - usedPercent)
  } else if (rawRemaining !== undefined) {
    remainingPercent = clampPercent(rawRemaining)
    usedPercent = clampPercent(100 - remainingPercent)
  }

  const windowMinutes =
    asNumber(rec.windowDurationMins) ?? asNumber(rec.window_duration_mins)
  const resetsAtMs = normalizeUnixTimestampMs(rec.resetsAt ?? rec.resets_at)
  const label = formatWindowDurationLabel(windowMinutes) ?? fallbackLabel

  return {
    id,
    label,
    ...(group ? { group } : {}),
    ...(remainingPercent !== undefined ? { remainingPercent } : {}),
    ...(usedPercent !== undefined ? { usedPercent } : {}),
    ...(windowMinutes !== undefined ? { windowMinutes } : {}),
    ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
    state: deriveQuotaWindowState({
      remainingPercent,
      exhausted: spendControlReached || (remainingPercent !== undefined && remainingPercent <= 0)
    })
  }
}

export function parseCodexRateLimitsResult(
  rawResult: unknown,
  nowMs: number = Date.now()
): AgentQuotaSnapshot {
  const result = asRecord(rawResult)
  if (!result) {
    return {
      agentKind: 'codex',
      source: 'active',
      supportsActiveRefresh: true,
      status: 'unavailable',
      windows: [],
      updatedAtMs: nowMs,
      reason: 'Unrecognized Codex rate limit payload'
    }
  }

  const byLimitId = asRecord(result.rateLimitsByLimitId)
  const entries: Array<readonly [string, Record<string, unknown>]> = []
  if (byLimitId) {
    for (const [key, value] of Object.entries(byLimitId)) {
      const rec = asRecord(value)
      if (rec) entries.push([key, rec])
    }
  }
  if (entries.length === 0) {
    const single = asRecord(result.rateLimits)
    if (single) {
      entries.push([asString(single.limitId) ?? 'codex', single])
    }
  }

  const windows: AgentQuotaWindow[] = []
  const credits: AgentQuotaCredit[] = []
  let planLabel: string | undefined
  let sawApiPlan = false
  const multipleGroups = entries.length > 1

  for (const [limitKey, bucket] of entries) {
    const rawPlan = asString(bucket.planType) ?? asString(bucket.plan_type)
    if (rawPlan?.trim().toLowerCase() === 'api') {
      sawApiPlan = true
    }
    planLabel ??= capitalizePlan(rawPlan)

    const limitName = asString(bucket.limitName)?.trim()
    const group = limitName || (multipleGroups ? limitKey : undefined)
    const spendControlReached = bucket.spendControlReached === true

    const primary = extractBucketWindow(
      bucket.primary,
      `${limitKey}:primary`,
      'Primary',
      group,
      spendControlReached
    )
    if (primary) windows.push(primary)

    const secondary = extractBucketWindow(
      bucket.secondary,
      `${limitKey}:secondary`,
      'Secondary',
      group,
      spendControlReached
    )
    if (secondary) windows.push(secondary)

    const creditsRec = asRecord(bucket.credits)
    if (creditsRec && creditsRec.hasCredits === true) {
      const unlimited = creditsRec.unlimited === true
      const balanceText = unlimited ? undefined : formatCreditBalance(creditsRec.balance)
      if (unlimited || balanceText) {
        credits.push({
          label: 'Credits',
          ...(unlimited ? { unlimited: true } : {}),
          ...(balanceText ? { balanceText } : {})
        })
      }
    }
  }

  if (windows.length === 0 && credits.length === 0) {
    return {
      agentKind: 'codex',
      source: 'active',
      supportsActiveRefresh: true,
      status: 'not_applicable',
      ...(planLabel ? { planLabel } : {}),
      windows: [],
      updatedAtMs: nowMs,
      reason: sawApiPlan
        ? 'API key billing does not expose subscription windows'
        : 'No subscription rate-limit windows reported'
    }
  }

  return {
    agentKind: 'codex',
    source: 'active',
    supportsActiveRefresh: true,
    status: 'available',
    ...(planLabel ? { planLabel } : {}),
    windows,
    ...(credits.length > 0 ? { credits } : {}),
    updatedAtMs: nowMs
  }
}

export async function queryCodexQuota(
  options: AgentQuotaQueryOptions = {}
): Promise<Result<AgentQuotaSnapshot>> {
  const nowMs = Date.now()
  const env = options.env ? { ...process.env, ...options.env } : process.env
  const resolved = await resolveCodexBinary({
    commandOverride: options.commandOverride,
    env
  })
  if (!resolved) {
    const cmd = options.commandOverride?.trim() || 'codex'
    return ok({
      agentKind: 'codex',
      source: 'active',
      supportsActiveRefresh: true,
      status: 'unavailable',
      windows: [],
      updatedAtMs: nowMs,
      reason: `Executable "${cmd}" not found`
    })
  }

  return new Promise<Result<AgentQuotaSnapshot>>((resolve) => {
    let settled = false
    let stderrBytes = 0
    const stderrChunks: Buffer[] = []
    let readRequested = false

    const child = spawn(resolved, ['app-server'], {
      env,
      stdio: ['pipe', 'pipe', 'pipe']
    })

    const terminateChild = (): void => {
      try {
        child.kill('SIGKILL')
      } catch {
        // already exited
      }
    }

    const finish = (snapshot: AgentQuotaSnapshot): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      terminateChild()
      resolve(ok(snapshot))
    }

    const onAbort = (): void => {
      finish({
        agentKind: 'codex',
        source: 'active',
        supportsActiveRefresh: true,
        status: 'unavailable',
        windows: [],
        updatedAtMs: Date.now(),
        reason: 'Quota query cancelled'
      })
    }

    if (options.signal?.aborted) {
      onAbort()
      return
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    const timer = setTimeout(() => {
      finish({
        agentKind: 'codex',
        source: 'active',
        supportsActiveRefresh: true,
        status: 'unavailable',
        windows: [],
        updatedAtMs: Date.now(),
        reason: 'Codex app-server quota query timed out'
      })
    }, DEFAULT_TIMEOUT_MS)
    timer.unref()

    const writeFrame = (frame: unknown): void => {
      if (!child.stdin || child.stdin.destroyed) return
      try {
        child.stdin.write(`${JSON.stringify(frame)}\n`)
      } catch {
        // exit/error handler will settle
      }
    }

    const lineParser = createLineParser((parsed) => {
      if (settled) return
      const msg = asRecord(parsed)
      if (!msg) return
      const id = msg.id

      if (id === 1 && !readRequested) {
        const rpcErr = asRecord(msg.error)
        if (rpcErr) {
          const message = asString(rpcErr.message) ?? 'Codex app-server initialize failed'
          finish({
            agentKind: 'codex',
            source: 'active',
            supportsActiveRefresh: true,
            status: isAuthErrorMessage(message) ? 'unauthenticated' : 'unavailable',
            windows: [],
            updatedAtMs: Date.now(),
            reason: message.slice(0, 200)
          })
          return
        }
        readRequested = true
        writeFrame({ jsonrpc: '2.0', method: 'initialized', params: {} })
        writeFrame({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: {} })
        return
      }

      if (id === 2) {
        const rpcErr = asRecord(msg.error)
        if (rpcErr) {
          const message = asString(rpcErr.message) ?? 'Failed to read Codex rate limits'
          const status = isAuthErrorMessage(message)
            ? 'unauthenticated'
            : isNotApplicableMessage(message)
              ? 'not_applicable'
              : 'unavailable'
          finish({
            agentKind: 'codex',
            source: 'active',
            supportsActiveRefresh: true,
            status,
            windows: [],
            updatedAtMs: Date.now(),
            reason: message.slice(0, 200)
          })
          return
        }
        finish(parseCodexRateLimitsResult(msg.result, Date.now()))
      }
    })

    child.stdout?.on('data', (chunk: Buffer) => {
      lineParser.push(chunk)
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes < 8192) {
        const remaining = 8192 - stderrBytes
        const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk
        stderrBytes += slice.byteLength
        stderrChunks.push(slice)
      }
    })

    child.on('error', (spawnErr) => {
      finish({
        agentKind: 'codex',
        source: 'active',
        supportsActiveRefresh: true,
        status: 'unavailable',
        windows: [],
        updatedAtMs: Date.now(),
        reason: spawnErr.message
      })
    })

    child.on('close', (code) => {
      lineParser.flush()
      if (settled) return
      const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim()
      const reason = stderrText || `Codex app-server exited with code ${code ?? 'unknown'}`
      finish({
        agentKind: 'codex',
        source: 'active',
        supportsActiveRefresh: true,
        status: isAuthErrorMessage(reason) ? 'unauthenticated' : 'unavailable',
        windows: [],
        updatedAtMs: Date.now(),
        reason: reason.slice(0, 200)
      })
    })

    writeFrame({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'harbors-quota', version: '0.1.0' } }
    })
  })
}
