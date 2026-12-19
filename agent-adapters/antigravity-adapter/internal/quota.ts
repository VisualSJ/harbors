import { spawn } from 'node:child_process'
import {
  ok,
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
  deriveQuotaWindowState,
  normalizeUnixTimestampMs,
  probeExecutablePath
} from '../../event-normalizer/index.js'

const DEFAULT_TIMEOUT_MS = 8000
const MAX_OUTPUT_BYTES = 512 * 1024

function windowLabelAndMinutes(
  windowRaw: string | undefined,
  nameRaw: string | undefined
): { readonly label: string; readonly windowMinutes?: number } {
  const normalized = (windowRaw ?? '').trim().toLowerCase()
  if (normalized === '5h' || normalized === 'five_hour' || normalized === '5_hour') {
    return { label: '5h', windowMinutes: 300 }
  }
  if (normalized === 'weekly' || normalized === '7d' || normalized === 'seven_day') {
    return { label: '7d', windowMinutes: 10080 }
  }
  if (normalized === 'daily' || normalized === '1d' || normalized === '24h') {
    return { label: '24h', windowMinutes: 1440 }
  }
  const hourMatch = /^(\d+)h$/.exec(normalized)
  if (hourMatch) {
    const hours = Number(hourMatch[1])
    return { label: `${hours}h`, windowMinutes: hours * 60 }
  }
  const dayMatch = /^(\d+)d$/.exec(normalized)
  if (dayMatch) {
    const days = Number(dayMatch[1])
    return { label: `${days}d`, windowMinutes: days * 1440 }
  }
  return { label: windowRaw?.trim() || nameRaw?.trim() || 'Quota' }
}

function isAuthErrorText(text: string): boolean {
  return /(not logged in|unauthenticated|sign in|login required|agy login|auth.*expired|invalid.*credential)/i.test(
    text
  )
}

export function parseAntigravityUsageOutput(
  stdout: string,
  nowMs: number = Date.now()
): AgentQuotaSnapshot {
  const trimmed = stdout.trim()
  if (!trimmed) {
    return {
      agentKind: 'antigravity',
      source: 'active',
      supportsActiveRefresh: true,
      status: 'unavailable',
      windows: [],
      updatedAtMs: nowMs,
      reason: 'Empty response from agy usage'
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0)
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        parsed = JSON.parse(lines[i]!)
        break
      } catch {
        // continue scanning
      }
    }
  }

  const root = asRecord(parsed)
  if (!root) {
    return {
      agentKind: 'antigravity',
      source: 'active',
      supportsActiveRefresh: true,
      status: isAuthErrorText(trimmed) ? 'unauthenticated' : 'unavailable',
      windows: [],
      updatedAtMs: nowMs,
      reason: isAuthErrorText(trimmed) ? 'Not logged in to Antigravity' : 'Unrecognized agy usage output'
    }
  }

  const statusText = asString(root.status)?.toUpperCase()
  const errorText = asString(root.error) ?? asString(asRecord(root.error)?.message) ?? asString(root.message)
  if (statusText && statusText !== 'SUCCESS' && statusText !== 'OK') {
    const reason = errorText ?? `agy usage returned ${statusText}`
    return {
      agentKind: 'antigravity',
      source: 'active',
      supportsActiveRefresh: true,
      status: isAuthErrorText(reason) ? 'unauthenticated' : 'unavailable',
      windows: [],
      updatedAtMs: nowMs,
      reason
    }
  }

  const commandRec = asRecord(root.command)
  const dataRec = asRecord(commandRec?.data) ?? asRecord(root.data) ?? root
  const rawGroups = Array.isArray(dataRec?.groups) ? dataRec.groups : []
  const windows: AgentQuotaWindow[] = []

  for (let gi = 0; gi < rawGroups.length; gi += 1) {
    const groupRec = asRecord(rawGroups[gi])
    if (!groupRec) continue
    const groupName = asString(groupRec.name)?.trim()
    const rawBuckets = Array.isArray(groupRec.buckets) ? groupRec.buckets : []
    for (let bi = 0; bi < rawBuckets.length; bi += 1) {
      const bucket = asRecord(rawBuckets[bi])
      if (!bucket) continue
      const remainingFraction =
        asNumber(bucket.remaining_fraction) ?? asNumber(bucket.remainingFraction)
      const usedFraction = asNumber(bucket.used_fraction) ?? asNumber(bucket.usedFraction)
      let remainingPercent: number | undefined
      let usedPercent: number | undefined
      if (remainingFraction !== undefined) {
        remainingPercent = clampPercent(remainingFraction * 100)
        usedPercent = clampPercent(100 - remainingPercent)
      } else if (usedFraction !== undefined) {
        usedPercent = clampPercent(usedFraction * 100)
        remainingPercent = clampPercent(100 - usedPercent)
      }

      const id =
        asString(bucket.id)?.trim() ??
        `${groupName ?? `group-${gi}`}:${asString(bucket.window) ?? `bucket-${bi}`}`
      const { label, windowMinutes } = windowLabelAndMinutes(
        asString(bucket.window),
        asString(bucket.name)
      )
      const resetsAtMs = normalizeUnixTimestampMs(bucket.reset_time ?? bucket.resetTime ?? bucket.resetsAt)
      windows.push({
        id,
        label,
        ...(groupName ? { group: groupName } : {}),
        ...(remainingPercent !== undefined ? { remainingPercent } : {}),
        ...(usedPercent !== undefined ? { usedPercent } : {}),
        ...(windowMinutes !== undefined ? { windowMinutes } : {}),
        ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
        state: deriveQuotaWindowState({ remainingPercent })
      })
    }
  }

  if (windows.length === 0) {
    return {
      agentKind: 'antigravity',
      source: 'active',
      supportsActiveRefresh: true,
      status: 'unavailable',
      windows: [],
      updatedAtMs: nowMs,
      reason: 'No quota buckets reported by agy usage'
    }
  }

  return {
    agentKind: 'antigravity',
    source: 'active',
    supportsActiveRefresh: true,
    status: 'available',
    windows,
    updatedAtMs: nowMs
  }
}

export async function queryAntigravityQuota(
  options: AgentQuotaQueryOptions = {}
): Promise<Result<AgentQuotaSnapshot>> {
  const nowMs = Date.now()
  const env = options.env ? { ...process.env, ...options.env } : process.env
  const command = options.commandOverride?.trim() || 'agy'
  const resolved = await probeExecutablePath(command, env)
  if (!resolved) {
    return ok({
      agentKind: 'antigravity',
      source: 'active',
      supportsActiveRefresh: true,
      status: 'unavailable',
      windows: [],
      updatedAtMs: nowMs,
      reason: `Executable "${command}" not found on PATH`
    })
  }

  return new Promise<Result<AgentQuotaSnapshot>>((resolve) => {
    let settled = false
    let stdoutBytes = 0
    let stderrBytes = 0
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []

    const child = spawn(resolved, ['usage', '--json'], {
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    })

    const finish = (snapshot: AgentQuotaSnapshot): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      resolve(ok(snapshot))
    }

    const terminateChild = (): void => {
      try {
        child.kill('SIGKILL')
      } catch {
        // already exited
      }
    }

    const onAbort = (): void => {
      terminateChild()
      finish({
        agentKind: 'antigravity',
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
      terminateChild()
      finish({
        agentKind: 'antigravity',
        source: 'active',
        supportsActiveRefresh: true,
        status: 'unavailable',
        windows: [],
        updatedAtMs: Date.now(),
        reason: 'agy usage timed out'
      })
    }, DEFAULT_TIMEOUT_MS)
    timer.unref()

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes < MAX_OUTPUT_BYTES) {
        const remaining = MAX_OUTPUT_BYTES - stdoutBytes
        const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk
        stdoutBytes += slice.byteLength
        stdoutChunks.push(slice)
      }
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
        agentKind: 'antigravity',
        source: 'active',
        supportsActiveRefresh: true,
        status: 'unavailable',
        windows: [],
        updatedAtMs: Date.now(),
        reason: spawnErr.message
      })
    })

    child.on('close', (code) => {
      const stdoutText = Buffer.concat(stdoutChunks).toString('utf8')
      const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim()
      if (code !== 0 && stdoutText.trim().length === 0) {
        const combined = stderrText || `agy usage exited with code ${code ?? 'unknown'}`
        finish({
          agentKind: 'antigravity',
          source: 'active',
          supportsActiveRefresh: true,
          status: isAuthErrorText(combined) ? 'unauthenticated' : 'unavailable',
          windows: [],
          updatedAtMs: Date.now(),
          reason: combined.slice(0, 200)
        })
        return
      }
      const parsed = parseAntigravityUsageOutput(stdoutText, Date.now())
      if (parsed.status !== 'available' && stderrText && isAuthErrorText(stderrText)) {
        finish({
          ...parsed,
          status: 'unauthenticated',
          reason: stderrText.slice(0, 200)
        })
        return
      }
      finish(parsed)
    })
  })
}
