import { homedir } from 'node:os'
import path from 'node:path'
import { isExecutableFile, probeExecutablePath } from '../../event-normalizer/index.js'

export interface ResolveAntigravityBinaryOptions {
  readonly commandOverride?: string
  readonly env?: Readonly<Record<string, string | undefined>>
}

export async function resolveAntigravityBinary(
  options: ResolveAntigravityBinaryOptions = {}
): Promise<string | null> {
  const override = options.commandOverride?.trim()
  if (override) {
    return probeExecutablePath(override, options.env)
  }

  const fromPath = await probeExecutablePath('agy', options.env)
  if (fromPath) {
    return fromPath
  }

  const home = homedir()
  for (const fallback of [
    path.join(home, '.local', 'bin', 'agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy'
  ]) {
    if (await isExecutableFile(fallback)) {
      return fallback
    }
  }

  return null
}

export const resolveBinary = resolveAntigravityBinary
