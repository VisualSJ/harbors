import { createHarborError, type HarborError } from '@harbor/contracts'
import {
  parseArgv,
  resolveCommandRoute,
  type CommandGroup,
  type ParsedArgv
} from './argv-parser.js'

export interface CliCommandResult {
  readonly exitCode: number
  readonly data?: unknown
  readonly text?: string
  readonly error?: HarborError
  readonly streamed?: boolean
}

export interface CliCommandDispatchInput {
  readonly subcommand?: string
  readonly positionals: readonly string[]
  readonly flags: Readonly<Record<string, string | boolean>>
  readonly json: boolean
  readonly harborHome?: string
  readonly stdout?: (line: string) => void
}

export type CommandHandlers = Readonly<
  Record<CommandGroup, (input: CliCommandDispatchInput) => Promise<CliCommandResult>>
>

export interface CliRunOptions {
  readonly stdout?: (line: string) => void
  readonly stderr?: (line: string) => void
  readonly handlers?: Partial<CommandHandlers>
}

const CLI_VERSION = '0.1.0'

const HELP_TEXT = [
  'Usage: harbor <command> <subcommand> [options]',
  '',
  'Commands:',
  '  start                       Open the connected local workbench',
  '  memory search [query] | save <topic> --text TEXT | update <topic> --text TEXT --revision HASH',
  '  memory feedback <topic> --text success|failure --revision HASH | forget <topic> --revision HASH (session only)',
  '  memory list | show [topic] | edit [topic] | forget <topic> --confirm | open | enable | disable | associate <directory> [--project ID | --bot ID]',
  '  task current | suggest --title ... [--note ... --acceptance ...] | dismiss [--session ID]',
  '  task track --session ID --bot ID --title ... | link <id> --session ID | unlink <id> --session ID',
  '  task decision.list <id> | decision.create <id> --note ... [--choices JSON]',
  '  task decision.revise <id> --decision D1 --revision 1 --note ... [--choices JSON]',
  '  task decision.discuss|decision.request <id> --decision D1 --revision 1 --note ...',
  '  task decision.skip <id> --decision D1 --revision 1 --message UUID --quote ... --note REASON',
  '  task decision.resolve <id> --decision D1 --revision 1 --message UUID --quote ... --note ...',
  '  task update <id> --event criteria --note "full Bot supplement only" [--task-version N]',
  '  task update <id> --event stage|checkpoint|progress|decision|execution|question|deliverable --note ... [--worker ID] [--choices JSON] [--steps JSON]',
  '  task list [--all] [--status todo|in_progress|needs_me|done|cancelled] [--attention approval|decision|review|failed] | get <id> | import <GitHub Issue URL>',
  '  task create | edit <id> --title ... [--bot ID --priority 0..3 --planned YYYY-MM-DD --due ISO --parent ID --depends 1,2]',
  '  task submit <id> --delivery JSON  (summary, artifacts, reviewGuide, limitations)',
  '  task accept | reject <id> --task-version N [--note ...] (use version from task get)',
  '  task start <id> [--checked --task-version N] [--fresh] | task reconcile <id> --checked --task-version N | task update <id> --event execution --worker ID --dispatch ID --note ...',
  '  task take | complete | plan | workflow | start | submit | comment | cancel | archive | restore | delete <id> [--note ...]',
  '  task schedule <id> --at ISO_DATE [--minutes N] | unschedule <id>',
  '  daemon   start [--host ADDR --port N --allowed-origins LIST] | restart | stop [--preserve | --all] | status  Manage the background Harbor daemon',
  '  ws rm <id> [--destroy [--delete-branch [--force]]]          Unregister by default, preserve files',
  '  ws       list | create | rm | diff                           Manage Git worktree projects (alias: project)',
  '  term     new | ls | send | kill                              Manage headless PTY terminal sessions',
  '  worker   list | get | start --parent ID --workspace NAME [--cwd DIR] [--safety default] --prompt TEXT | send --id ID --prompt TEXT',
  '           start/send: [--task ID | --no-task] [--request-id ID]',
  '  worker   stop | dispatches --id ID | read --dispatch ID | wait --dispatch ID [--timeout-ms N]',
  '  session request --question TEXT [--choices JSON] [--replace ID] | --review TEXT',
  '  session  start | send | read | hibernate | stop              Manage sessions (alias: agent)',
  '  session  list [--include-archived] | get | capabilities',
  '  session  rename <id> --title <name> | archive <id> | restore <id>',
  '  session  delete <id> --confirm                              Permanently delete an archived session',
  '  agent    start | send | list | read | hibernate | approve | events',
  '',
  'Global Options:',
  '  --json                                       Output machine-readable JSON',
  '  --home <path>                                Override HARBOR_HOME directory',
  '  -h, --help                                   Show this help message',
  '  -v, --version                                Show CLI version'
].join('\n')

const DEFAULT_HANDLERS: CommandHandlers = {
  start: async input => (await import('../../cmd-daemon/index.js')).runWorkbench(input),
  memory: async input => (await import('./memory.js')).runMemory(input),
  task: async input => (await import('./task.js')).runTask(input),
  daemon: async input => (await import('../../cmd-daemon/index.js')).runDaemonCommand(input),
  ws: async input => (await import('../../cmd-workspace/index.js')).runWorkspaceCommand(input),
  term: async input => (await import('../../cmd-terminal/index.js')).runTerminalCommand(input),
  worker: async input => (await import('../../cmd-agent/index.js')).runAgentCommand({...input,worker:true}),
  agent: async input => (await import('../../cmd-agent/index.js')).runAgentCommand(input)
}

function renderOutput(
  parsed: ParsedArgv,
  result: CliCommandResult,
  stdout: (line: string) => void,
  stderr: (line: string) => void
): void {
  if (result.streamed && !result.error) {
    return
  }

  if (parsed.json) {
    if (result.error) {
      stderr(JSON.stringify({ ok: false, error: result.error }))
      return
    }
    stdout(JSON.stringify({ ok: true, data: result.data ?? null }))
    return
  }

  if (result.error) {
    stderr(`Error [${result.error.code}]: ${result.error.message}`)
    return
  }

  if (result.text !== undefined) {
    stdout(result.text)
  } else if (result.data !== undefined) {
    stdout(JSON.stringify(result.data, null, 2))
  }
}

export async function runCli(
  argv: readonly string[],
  options: CliRunOptions = {}
): Promise<number> {
  const stdout = options.stdout ?? ((line: string) => process.stdout.write(`${line}\n`))
  const stderr = options.stderr ?? ((line: string) => process.stderr.write(`${line}\n`))

  const parsed = parseArgv(argv)
  const route = resolveCommandRoute(parsed)

  if (route.kind === 'version') {
    if (parsed.json) {
      stdout(JSON.stringify({ ok: true, data: { version: CLI_VERSION } }))
    } else {
      stdout(`harbor ${CLI_VERSION}`)
    }
    return 0
  }

  if (route.kind === 'help') {
    if (parsed.json) {
      stdout(JSON.stringify({ ok: true, data: { usage: HELP_TEXT } }))
    } else {
      stdout(HELP_TEXT)
    }
    return 0
  }

  if (route.kind === 'unknown') {
    const error = createHarborError(
      'INVALID_ARGUMENT',
      `Unknown command "${route.command}". Run "harbor --help" for usage.`
    )
    renderOutput(parsed, { exitCode: 2, error }, stdout, stderr)
    return 2
  }

  const handler = options.handlers?.[route.group] ?? DEFAULT_HANDLERS[route.group]
  const result = await handler({
    subcommand: route.subcommand,
    positionals: parsed.positionals,
    flags: parsed.flags,
    json: parsed.json,
    harborHome: parsed.harborHome,
    stdout
  })

  renderOutput(parsed, result, stdout, stderr)
  return result.exitCode
}
