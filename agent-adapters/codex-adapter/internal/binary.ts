import { isExecutableFile, probeExecutablePath } from '../../event-normalizer/index.js'

export const MACOS_CODEX_FALLBACK_PATH =
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'

export interface ResolveCodexBinaryOptions {
  readonly commandOverride?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly platform?: NodeJS.Platform
  readonly fallbackPath?: string
}

export async function resolveCodexBinary(
  options: ResolveCodexBinaryOptions = {}
): Promise<string | null> {
  const override = options.commandOverride?.trim()
  if (override) {
    return probeExecutablePath(override, options.env)
  }

  const fromPath = await probeExecutablePath('codex', options.env)
  if (fromPath) {
    return fromPath
  }

  const platform = options.platform ?? process.platform
  if (platform === 'darwin') {
    const fallback = options.fallbackPath ?? MACOS_CODEX_FALLBACK_PATH
    if (await isExecutableFile(fallback)) {
      return fallback
    }
  }

  return null
}
