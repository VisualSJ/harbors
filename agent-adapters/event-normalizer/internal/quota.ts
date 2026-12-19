import { constants as fsConstants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import type { AgentQuotaWindowState } from '@harbor/contracts'

export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  const clamped = Math.min(100, Math.max(0, value))
  return Math.round(clamped * 10) / 10
}

export function normalizeUnixTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw)
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const asNum = Number(raw)
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum < 1e12 ? Math.round(asNum * 1000) : Math.round(asNum)
    }
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed
    }
  }
  return undefined
}

export function deriveQuotaWindowState(options: {
  readonly remainingPercent?: number
  readonly exhausted?: boolean
  readonly warning?: boolean
}): AgentQuotaWindowState {
  if (options.exhausted || (options.remainingPercent !== undefined && options.remainingPercent <= 0)) {
    return 'exhausted'
  }
  if (options.warning || (options.remainingPercent !== undefined && options.remainingPercent <= 15)) {
    return 'warning'
  }
  return 'ok'
}

export function formatWindowDurationLabel(windowMinutes?: number): string | undefined {
  if (windowMinutes === undefined || !Number.isFinite(windowMinutes) || windowMinutes <= 0) {
    return undefined
  }
  const mins = Math.round(windowMinutes)
  if (mins >= 1440 && mins % 1440 === 0) {
    return `${mins / 1440}d`
  }
  if (mins >= 60 && mins % 60 === 0) {
    return `${mins / 60}h`
  }
  if (mins >= 60) {
    return `${Math.round(mins / 60)}h`
  }
  return `${mins}m`
}

export async function isExecutableFile(candidatePath: string): Promise<boolean> {
  try {
    const info = await stat(candidatePath)
    if (!info.isFile()) return false
    await access(candidatePath, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

export async function probeExecutablePath(
  command: string,
  env?: Readonly<Record<string, string | undefined>>
): Promise<string | null> {
  const trimmed = command.trim()
  if (trimmed.length === 0) return null

  if (path.isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
    const resolved = path.resolve(trimmed)
    return (await isExecutableFile(resolved)) ? resolved : null
  }

  const sourceEnv = env ?? process.env
  const pathRaw = sourceEnv.PATH ?? sourceEnv.Path ?? ''
  const rawDirs = pathRaw.split(path.delimiter).filter((dir) => dir.trim().length > 0)
  const fallbackDirs = [
    path.join(homedir(), '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin'
  ]

  const seen = new Set<string>()
  for (const dir of [...rawDirs, ...fallbackDirs]) {
    const normalized = path.resolve(dir)
    if (seen.has(normalized)) continue
    seen.add(normalized)
    const candidate = path.join(normalized, trimmed)
    if (await isExecutableFile(candidate)) {
      return candidate
    }
  }
  return null
}
