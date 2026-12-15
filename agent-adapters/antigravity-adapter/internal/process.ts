import type {
  HostedProcessMetadata,
  IHostedProcess,
  IProcessHostClient,
  Result,
  SessionId
} from '@harbor/contracts'
import {
  spawnPipeProcess,
  wrapHostedPipeProcess,
  type ManagedPipeProcess
} from '../../event-normalizer/index.js'
import { guardedCommand } from '../../review-guard/index.js'
import { homedir } from 'node:os'
import path from 'node:path'

export type ManagedAntigravityProcess = ManagedPipeProcess

export function buildEnhancedEnv(
  overrideEnv?: Readonly<Record<string, string>>
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = overrideEnv
    ? { ...process.env, ...overrideEnv }
    : { ...process.env }

  const existing = (merged.PATH ?? '')
    .split(path.delimiter)
    .filter((entry) => entry.trim().length > 0)
  const extraDirs = [
    path.join(homedir(), '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin'
  ]
  const seen = new Set(existing.map((entry) => path.resolve(entry)))
  for (const dir of extraDirs) {
    const resolved = path.resolve(dir)
    if (!seen.has(resolved)) {
      seen.add(resolved)
      existing.push(dir)
    }
  }
  merged.PATH = existing.join(path.delimiter)
  return merged
}

export function formatExitSuffix(code: number | null, signal: string | null): string {
  if (code !== null) {
    return `code ${code}`
  }
  if (signal !== null) {
    return `signal ${signal}`
  }
  return 'unknown exit'
}

export async function spawnAntigravityProcess(options: {
  readonly sessionId: SessionId
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env?: Readonly<Record<string, string>>
  readonly processHost?: IProcessHostClient
  readonly meta?: Partial<HostedProcessMetadata>
  readonly missingCommandHint: string
  readonly launchErrorPrefix: string
}): Promise<Result<ManagedAntigravityProcess>> {
  const [guardedCmd, guardedArgs] = guardedCommand(options.command, options.args, options.env)
  return spawnPipeProcess({
    sessionId: options.sessionId,
    command: guardedCmd,
    args: guardedArgs,
    cwd: options.cwd,
    env: buildEnhancedEnv(options.env),
    processHost: options.processHost,
    meta: options.meta,
    missingCommandHint: options.missingCommandHint,
    launchErrorPrefix: options.launchErrorPrefix
  })
}

export function attachAntigravityProcess(hosted: IHostedProcess, host: IProcessHostClient): ManagedAntigravityProcess {
  return wrapHostedPipeProcess(hosted, host)
}
