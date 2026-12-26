import { homedir } from 'node:os'
import path from 'node:path'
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

export type ManagedAntigravityProcess = ManagedPipeProcess

export function buildEnhancedEnv(
  overrideEnv?: Readonly<Record<string, string | undefined>>
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = overrideEnv
    ? { ...process.env, ...overrideEnv }
    : { ...process.env }

  // Prevent background or long-running managed `agy` sessions from disconnecting mid-turn due to CLI self-update,
  // while respecting any explicit value provided by the caller or user environment.
  if (merged.AGY_CLI_DISABLE_AUTO_UPDATE === undefined) {
    merged.AGY_CLI_DISABLE_AUTO_UPDATE = 'true'
  }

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
  return spawnPipeProcess({
    sessionId: options.sessionId,
    command: options.command,
    args: options.args,
    cwd: options.cwd,
    env: buildEnhancedEnv(options.env),
    processHost: options.processHost,
    meta: options.meta,
    missingCommandHint: options.missingCommandHint,
    launchErrorPrefix: options.launchErrorPrefix
  })
}

export function attachAntigravityProcess(
  hosted: IHostedProcess,
  host: IProcessHostClient
): ManagedAntigravityProcess {
  return wrapHostedPipeProcess(hosted, host)
}
