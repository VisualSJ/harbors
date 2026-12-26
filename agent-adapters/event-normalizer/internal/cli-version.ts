import { spawn } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extractCliSemver } from '@harbor/contracts'

export interface ProbeCliVersionOptions {
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly timeoutMs?: number
  readonly ttlMs?: number
  readonly negativeTtlMs?: number
}

interface CachedCliVersionEntry {
  readonly version: string | null
  readonly mtimeMs: number | null
  readonly expiresAtMs: number
}

const DEFAULT_PROBE_TIMEOUT_MS = 1800
const DEFAULT_POSITIVE_TTL_MS = 30_000
const DEFAULT_NEGATIVE_TTL_MS = 5_000
const MAX_VERSION_OUTPUT_BYTES = 16 * 1024

const versionCache = new Map<string, CachedCliVersionEntry>()
const inFlightProbes = new Map<string, Promise<string | null>>()

export function clearCliVersionCache(): void {
  versionCache.clear()
  inFlightProbes.clear()
}

async function readBinaryMtimeMs(binaryPath: string): Promise<number | null> {
  try {
    const info = await stat(binaryPath)
    return Math.trunc(info.mtimeMs)
  } catch {
    return null
  }
}

function runVersionSubprocess(
  binaryPath: string,
  cwd: string,
  env: NodeJS.ProcessEnv | undefined,
  timeoutMs: number
): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    let settled = false
    const chunks: Buffer[] = []
    let totalBytes = 0

    const finish = (version: string | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(version)
    }

    let child
    try {
      child = spawn(binaryPath, ['--version'], {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      })
    } catch {
      finish(null)
      return
    }

    const collect = (chunk: Buffer): void => {
      if (totalBytes >= MAX_VERSION_OUTPUT_BYTES) return
      const slice = chunk.subarray(0, MAX_VERSION_OUTPUT_BYTES - totalBytes)
      totalBytes += slice.byteLength
      chunks.push(slice)
    }

    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
      finish(null)
    }, timeoutMs)
    timer.unref()

    child.on('error', () => {
      finish(null)
    })

    child.on('close', () => {
      const combined = chunks.length > 0 ? Buffer.concat(chunks, totalBytes).toString('utf8') : ''
      finish(extractCliSemver(combined))
    })
  })
}

export async function probeCliVersion(
  binaryPath: string,
  options: ProbeCliVersionOptions = {}
): Promise<string | null> {
  const trimmed = binaryPath.trim()
  if (!trimmed) return null

  const nowMs = Date.now()
  const mtimeMs = await readBinaryMtimeMs(trimmed)
  const cached = versionCache.get(trimmed)
  if (cached && nowMs < cached.expiresAtMs && cached.mtimeMs === mtimeMs) {
    return cached.version
  }

  const existing = inFlightProbes.get(trimmed)
  if (existing) {
    return existing
  }

  const timeoutMs = Math.max(100, options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS)
  const positiveTtlMs = Math.max(0, options.ttlMs ?? DEFAULT_POSITIVE_TTL_MS)
  const negativeTtlMs = Math.max(0, options.negativeTtlMs ?? DEFAULT_NEGATIVE_TTL_MS)
  const mergedEnv: NodeJS.ProcessEnv = options.env
    ? { ...process.env, ...options.env }
    : process.env
  const probeCwd = options.cwd ?? tmpdir()

  const probePromise = runVersionSubprocess(trimmed, probeCwd, mergedEnv, timeoutMs)
    .then((version) => {
      const ttl = version !== null ? positiveTtlMs : negativeTtlMs
      if (ttl > 0) {
        versionCache.set(trimmed, {
          version,
          mtimeMs,
          expiresAtMs: Date.now() + ttl
        })
      }
      return version
    })
    .finally(() => {
      inFlightProbes.delete(trimmed)
    })

  inFlightProbes.set(trimmed, probePromise)
  return probePromise
}
