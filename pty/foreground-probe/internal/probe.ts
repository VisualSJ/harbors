import { execFile } from 'node:child_process'
import path from 'node:path'
import type { ForegroundProcessSnapshot } from '@harbor/contracts'

export interface ForegroundProbeInput {
  readonly pid: number
  readonly fgPgid: number
  readonly cwd: string
  readonly fallbackProcessName?: string
  readonly fallbackArgv?: readonly string[]
}

export type PsRunner = (args: readonly string[]) => Promise<string>

interface ParsedPsRow {
  readonly pid: number
  readonly pgid: number
  readonly comm: string
  readonly argv: readonly string[]
}

function defaultPsRunner(args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'ps',
      [...args],
      { timeout: 1000, maxBuffer: 64 * 1024 },
      (error, stdout) => {
        if (error) {
          reject(error)
          return
        }
        resolve(stdout)
      }
    )
  })
}

function normalizeProcessName(raw: string): string {
  const base = path.basename(raw.trim()).replace(/^-+/, '')
  return base.length > 0 ? base : 'unknown'
}

export function parsePsOutput(stdout: string): readonly ParsedPsRow[] {
  const rows: ParsedPsRow[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0) {
      continue
    }
    const match = /^(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line)
    if (!match) {
      continue
    }
    const parsedPid = Number.parseInt(match[1] ?? '', 10)
    const parsedPgid = Number.parseInt(match[2] ?? '', 10)
    const comm = match[3] ?? ''
    const argsRaw = (match[4] ?? '').trim()
    if (!Number.isFinite(parsedPid) || !Number.isFinite(parsedPgid) || comm.length === 0) {
      continue
    }
    const argv = argsRaw.length > 0 ? argsRaw.split(/\s+/).filter(Boolean) : [comm]
    rows.push({
      pid: parsedPid,
      pgid: parsedPgid,
      comm,
      argv
    })
  }
  return rows
}

function selectBestRow(
  rows: readonly ParsedPsRow[],
  pid: number,
  fgPgid: number
): ParsedPsRow | undefined {
  return (
    rows.find((row) => row.pid === fgPgid) ??
    rows.find((row) => row.pgid === fgPgid) ??
    rows.find((row) => row.pid === pid) ??
    rows[0]
  )
}

export async function probeForegroundProcess(
  input: ForegroundProbeInput,
  runPs: PsRunner = defaultPsRunner
): Promise<ForegroundProcessSnapshot> {
  const effectiveFgPgid = input.fgPgid > 0 ? input.fgPgid : input.pid
  const fallbackName = input.fallbackProcessName
    ? normalizeProcessName(input.fallbackProcessName)
    : 'unknown'
  const fallbackArgv = input.fallbackArgv ? [...input.fallbackArgv] : []

  const candidatePids = Array.from(
    new Set([effectiveFgPgid, input.pid].filter((id) => Number.isInteger(id) && id > 0))
  )

  if (candidatePids.length === 0 || process.platform === 'win32') {
    return {
      pid: input.pid,
      fgPgid: effectiveFgPgid,
      processName: fallbackName,
      argv: fallbackArgv,
      cwd: input.cwd
    }
  }

  try {
    const stdout = await runPs([
      '-o',
      'pid=,pgid=,comm=,args=',
      '-p',
      candidatePids.join(',')
    ])
    const rows = parsePsOutput(stdout)
    const selected = selectBestRow(rows, input.pid, effectiveFgPgid)
    if (selected) {
      return {
        pid: selected.pid,
        fgPgid: effectiveFgPgid > 0 ? effectiveFgPgid : selected.pgid,
        processName: normalizeProcessName(selected.comm),
        argv: selected.argv,
        cwd: input.cwd
      }
    }
  } catch {
    // Best-effort probe; fall back safely when process has exited or ps is unavailable
  }

  return {
    pid: input.pid,
    fgPgid: effectiveFgPgid,
    processName: fallbackName,
    argv: fallbackArgv,
    cwd: input.cwd
  }
}
