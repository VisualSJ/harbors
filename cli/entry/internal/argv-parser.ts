export type CommandGroup = 'start' | 'daemon' | 'hub' | 'ws' | 'term' | 'agent' | 'task' | 'worker' | 'bot'

export interface ParsedArgv {
  readonly command?: string
  readonly subcommand?: string
  readonly positionals: readonly string[]
  readonly flags: Readonly<Record<string, string | boolean>>
  readonly json: boolean
  readonly help: boolean
  readonly version: boolean
  readonly harborHome?: string
}

export type CommandRoute =
  | { readonly kind: 'help' }
  | { readonly kind: 'version' }
  | { readonly kind: 'command'; readonly group: CommandGroup; readonly subcommand?: string }
  | { readonly kind: 'unknown'; readonly command: string }

const BOOLEAN_FLAGS = new Set([
  'json',
  'help',
  'version',
  'force',
  'destroy',
  'delete-branch',
  'deny',
  'allow',
  'full-trust',
  'public',
  'enter',
  'newline',
  'wait',
  'remove',
  'confirm',
  'include-archived',
  'interrupt',
  'preserve',
  'all',
  'link',
  'reload',
  'purge',
  'check',
  'exec-probe',
  'scheduled',
  'recurring',
  'inline-parent',
  'independent-review',
  'end-recurrence'
])

const COMMAND_ALIASES: Readonly<Record<string, CommandGroup>> = {
  start: 'start',
  worker: 'worker',
  task: 'task',
  bot: 'bot',
  daemon: 'daemon',
  hub: 'hub',
  ws: 'ws',
  workspace: 'ws',
  project: 'ws',
  projects: 'ws',
  term: 'term',
  terminal: 'term',
  agent: 'agent',
  session: 'agent',
  sessions: 'agent'
}

export function parseArgv(argv: readonly string[]): ParsedArgv {
  const flags: Record<string, string | boolean> = {}
  const positionalTokens: string[] = []
  let stopFlags = false

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === undefined) continue

    if (stopFlags) {
      positionalTokens.push(token)
      continue
    }

    if (token === '--') {
      // `pnpm start:daemon -- --port ...` forwards `--` after `daemon start`.
      if (positionalTokens[0] !== 'daemon') {
        stopFlags = true
      }
      continue
    }

    if (token === '-h') {
      flags.help = true
      continue
    }

    if (token === '-v') {
      flags.version = true
      continue
    }

    if (token === '-o') {
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('-')) {
        flags.out = next
        i += 1
      } else {
        flags.out = true
      }
      continue
    }

    if (token.startsWith('-o=') && token.length > 3) {
      flags.out = token.slice(3)
      continue
    }

    if (token.startsWith('--') && token.length > 2) {
      const body = token.slice(2)
      const eqIndex = body.indexOf('=')
      if (eqIndex !== -1) {
        const key = body.slice(0, eqIndex)
        const value = body.slice(eqIndex + 1)
        if (key.length > 0) {
          flags[key] = value
        }
        continue
      }

      // Other commands use --wait as a switch. Task approvals take a duration.
      if (BOOLEAN_FLAGS.has(body) && !(body === 'wait' && positionalTokens[0] === 'task')) {
        flags[body] = true
        continue
      }

      const next = argv[i + 1]
      // A quoted Markdown checklist starts with a dash but is one argument.
      if (next !== undefined && (!next.startsWith('-') || (body === 'acceptance' && /^-\s/.test(next)))) {
        flags[body] = next
        i += 1
      } else {
        flags[body] = true
      }
      continue
    }

    positionalTokens.push(token)
  }

  const [command, subcommand, ...positionals] = positionalTokens
  const homeFlag = flags.home
  const harborHome = typeof homeFlag === 'string' && homeFlag.length > 0 ? homeFlag : undefined

  return {
    command,
    subcommand,
    positionals,
    flags,
    json: Boolean(flags.json),
    help: Boolean(flags.help),
    version: Boolean(flags.version),
    harborHome
  }
}

export function resolveCommandRoute(parsed: ParsedArgv): CommandRoute {
  if (parsed.version && !parsed.command) {
    return { kind: 'version' }
  }
  if (parsed.help || !parsed.command) {
    return { kind: 'help' }
  }

  const group = COMMAND_ALIASES[parsed.command]
  if (!group) {
    return { kind: 'unknown', command: parsed.command }
  }

  return {
    kind: 'command',
    group,
    subcommand: parsed.subcommand
  }
}
