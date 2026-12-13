import path from 'node:path'
import type {
  AgentDetectionResult,
  AgentKind,
  ForegroundProcessSnapshot,
  IAgentDetector
} from '@harbor/contracts'

interface AgentSignature {
  readonly kind: AgentKind
  readonly binaryNames: ReadonlySet<string>
  readonly argvPatterns: readonly RegExp[]
}

const AGENT_SIGNATURES: readonly AgentSignature[] = [
  {
    kind: 'antigravity',
    binaryNames: new Set(['agy', 'antigravity']),
    argvPatterns: [
      /(?:^|[\\/])antigravity(?:[\\/]|$)/i,
      /(?:^|[\\/])agy(?:\.(?:js|mjs|cjs|ts))?$/i
    ]
  },
  {
    kind: 'claude',
    binaryNames: new Set(['claude', 'claude-code']),
    argvPatterns: [
      /(?:^|[\\/])@anthropic-ai[\\/]claude-code(?:[\\/]|$)/i,
      /(?:^|[\\/])claude(?:-code)?(?:\.(?:js|mjs|cjs|ts))?$/i
    ]
  },
  {
    kind: 'codex',
    binaryNames: new Set(['codex', 'codex-cli']),
    argvPatterns: [
      /(?:^|[\\/])@openai[\\/]codex(?:[\\/]|$)/i,
      /(?:^|[\\/])codex(?:-cli)?(?:\.(?:js|mjs|cjs|ts))?$/i
    ]
  },
  {
    kind: 'gemini',
    binaryNames: new Set(['gemini', 'gemini-cli']),
    argvPatterns: [
      /(?:^|[\\/])@google[\\/]gemini-cli(?:[\\/]|$)/i,
      /(?:^|[\\/])gemini(?:-cli)?(?:\.(?:js|mjs|cjs|ts))?$/i
    ]
  },
  {
    kind: 'opencode',
    binaryNames: new Set(['opencode']),
    argvPatterns: [
      /(?:^|[\\/])opencode(?:-ai)?(?:[\\/]|$)/i,
      /(?:^|[\\/])opencode(?:\.(?:js|mjs|cjs|ts))?$/i
    ]
  },
  {
    kind: 'aider',
    binaryNames: new Set(['aider']),
    argvPatterns: [
      /(?:^|[\\/])aider(?:-chat)?(?:[\\/]|$)/i,
      /(?:^|[\\/])aider(?:\.py)?$/i
    ]
  }
]

const RUNTIME_WRAPPERS = new Set([
  'node',
  'nodejs',
  'bun',
  'deno',
  'npx',
  'npm',
  'pnpm',
  'pnpx',
  'yarn',
  'bunx',
  'tsx',
  'ts-node',
  'python',
  'python3',
  'uv',
  'uvx',
  'pipx',
  'env',
  'volta',
  'mise',
  'asdf',
  'fnm'
])

function normalizeBasename(raw: string): string {
  const cleaned = raw.trim().replace(/^[-]+/, '')
  if (cleaned.length === 0) {
    return ''
  }
  const base = path.posix.basename(cleaned.replace(/\\/g, '/')).toLowerCase()
  return base.endsWith('.exe') ? base.slice(0, -4) : base
}

function isRuntimeWrapper(name: string): boolean {
  if (RUNTIME_WRAPPERS.has(name)) {
    return true
  }
  return /^python3\.\d+$/.test(name)
}

function matchBinaryName(name: string): AgentKind | null {
  for (const sig of AGENT_SIGNATURES) {
    if (sig.binaryNames.has(name)) {
      return sig.kind
    }
  }
  return null
}

function matchArgvToken(token: string): { readonly kind: AgentKind; readonly confidence: number } | null {
  const trimmed = token.trim()
  if (trimmed.length === 0) {
    return null
  }
  const strippedVersion = trimmed.replace(/@(?:\d[\w.-]*|latest|next|canary)$/i, '')
  const normalizedBase = normalizeBasename(strippedVersion)

  for (const sig of AGENT_SIGNATURES) {
    if (sig.binaryNames.has(normalizedBase)) {
      return { kind: sig.kind, confidence: 0.9 }
    }
    for (const pattern of sig.argvPatterns) {
      if (pattern.test(strippedVersion)) {
        return { kind: sig.kind, confidence: 0.88 }
      }
    }
  }
  return null
}

export function detectAgentFromProcess(
  snapshot: ForegroundProcessSnapshot
): AgentDetectionResult | null {
  const procBase = normalizeBasename(snapshot.processName)
  const directKind = matchBinaryName(procBase)
  if (directKind !== null) {
    return {
      agentKind: directKind,
      confidence: 0.95,
      detectedBy: 'process'
    }
  }

  const argv0 = snapshot.argv[0]
  const argv0Base = argv0 !== undefined ? normalizeBasename(argv0) : ''
  if (argv0Base.length > 0) {
    const argv0Kind = matchBinaryName(argv0Base)
    if (argv0Kind !== null) {
      return {
        agentKind: argv0Kind,
        confidence: 0.92,
        detectedBy: 'process'
      }
    }
  }

  const wrapper = isRuntimeWrapper(procBase) || isRuntimeWrapper(argv0Base)
  if (!wrapper) {
    return null
  }

  let expectModuleName = false
  for (let i = 1; i < snapshot.argv.length; i += 1) {
    const arg = snapshot.argv[i]
    if (arg === undefined) {
      continue
    }
    if (expectModuleName) {
      expectModuleName = false
      const modMatch = matchArgvToken(arg)
      if (modMatch !== null) {
        return {
          agentKind: modMatch.kind,
          confidence: modMatch.confidence,
          detectedBy: 'process'
        }
      }
      continue
    }
    if (arg === '-m') {
      expectModuleName = true
      continue
    }
    if (arg === '--') {
      break
    }
    if (arg.startsWith('-')) {
      continue
    }
    if (arg === 'exec' || arg === 'dlx' || arg === 'run' || arg === 'x') {
      continue
    }
    if (isRuntimeWrapper(normalizeBasename(arg))) {
      continue
    }

    const match = matchArgvToken(arg)
    if (match !== null) {
      return {
        agentKind: match.kind,
        confidence: match.confidence,
        detectedBy: 'process'
      }
    }
    // Stop after checking the primary entrypoint/package token to avoid matching user file args.
    break
  }

  return null
}

export function createProcessDetector(): IAgentDetector {
  return {
    detectFromProcess(snapshot: ForegroundProcessSnapshot): AgentDetectionResult | null {
      return detectAgentFromProcess(snapshot)
    }
  }
}
