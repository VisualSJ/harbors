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
  '  task search <text> | list [--query <text>] [--all] [--scheduled] [--recurring] [--status todo|in_progress|paused|pending_review|done|cancelled] | current | get [id] | import <GitHub Issue URL>',
  '  task rename [id] --title <title> | note [id] --note <text> [--attention request|blocked]  Rename a task or append a note (sessions: current execution subtree; Bot and project sessions may create todo drafts)',
  '  task create --title <title> | edit [id] [--title ... --description ... --acceptance ... --bot BOT_ID --session SESSION_ID --priority 0..3 --planned YYYY-MM-DD --due ISO --tags a,b --parent ID --depends 1,2]',
  '  Managed sessions require user confirmation for create with --at or --every, edits outside title/description/priority/dependencies, and schedule <id>.',
  '  Add --wait <seconds> (1..90) to managed create, edit or schedule to wait for a decision. Default: return immediately.',
  '  task approval <requestId>                                    Check a task approval receipt',
  '  task link | unlink <id> --session SESSION_ID                Link or unlink an existing session bookmark',
  '  task start <id> [--inline-parent | --session ID] | take <id> [--note ...]  Start or reuse an idle matching Bot chat. With bookmarks, take only marks progress',
  '  task pause-task | resume-task | submit-review | return-review <id> [--note ...]',
  '  task backlog | reopen | complete [--end-recurrence] | comment | cancel | archive | restore | delete --confirm <id> [--note ...]',
  '  task schedule <id> --every <daily|weekdays|weekly|monthly|after:Nd> [--time HH:mm --timezone <IANA> --days 1,3,5 --day-of-month 1..31|last --on-miss catch-up|remind|skip]',
  '  task schedule <id> --at ISO_DATE [--minutes N] | run-now <id> | confirm-missed <id> | pause <id> | resume <id> | unschedule <id>',
  '  daemon   start [--host ADDR --port N --allowed-origins LIST] | restart | stop [--preserve | --all] | status | autostart <status|enable|disable> | modules <status|enable|disable|check-downgrade> [task|bot]',
  '  hub      status | lan <on|off> [--host IPv4] | official <on|off> | add <url> [--secret-stdin|--secret <key>|--public] [--name N] | remove <hubId> | invite [--hub local|official|<hubId>] [--kind device|node] | decide <reqId> <--allow|--deny> | revoke <deviceId>',
  '  ws rm <id> [--destroy [--delete-branch [--force]]]          Unregister by default, preserve files',
  '  ws       list | create | rm                                  Manage Git worktree projects (alias: project)',
  '  term     new | ls | send | kill                              Manage headless PTY terminal sessions',
  '  session  child start --workspace NAME [--task ID] [--session ID | --new | --independent-review | --worktree [--branch B]] [--cwd DIR --agent KIND --model MODEL --effort LEVEL --speed SPEED] --prompt TEXT',
  '  session  child list | get | send --id ID [--task ID] --prompt TEXT | stop --id ID [--task ID] [--dispatch ID] | dispatches --id ID | read --dispatch ID | wait --dispatch ID',
  '  bot      create --name NAME [--purpose TEXT] [--agent KIND] | profile --id ID --name NAME --purpose TEXT',
  '           Managed primary chats create on this host with their own engine and may edit only their own Bot profile.',
  '  session  dispatch bots | start --bot BOT [--host HOST] --prompt TEXT | send --id ID --prompt TEXT | read --dispatch ID | wait --dispatch ID',
  '  session  start | send | read | hibernate | stop              Manage sessions (alias: agent)',
  '  session  list [--include-archived] | get | capabilities',
  '  session  handoff <id> [--new <agent|default> | --to <sessionId> | --bot <botId> [--host <hostId>]] [--next <text>] [--accept <digest>]',
  '  session  history [id] [--recent N] [--from SEQ --to SEQ] [--search TEXT] [--detail SEQ --offset N] [--before SEQ --limit N]',
  '  session  rename <id> --title <name> | archive <id> | restore <id>',
  '  session  delete <id> --confirm                              Permanently delete an archived session',
  '  agent    start | send | list | read | hibernate | approve | events',
  '  agent    init <dir> [--driver custom|acp|pty] [--id <slug>] | validate <dir> [--exec-probe] | pack [dir] [-o <out>]',
  '  agent    install <dir|file.harbor-agent> [--link] | uninstall <id> [--purge] | update [id] [--check] [--registry <url>] | plugins [--reload]',
  '',
  'Global Options:',
  '  --json                                       Output machine-readable JSON',
  '  --home <path>                                Override HARBOR_HOME directory',
  '  -h, --help                                   Show this help message',
  '  -v, --version                                Show CLI version'
].join('\n')

const DEFAULT_HANDLERS: CommandHandlers = {
  start: async input => (await import('../../cmd-daemon/index.js')).runWorkbench(input),
  bot: async input => (await import('./bot.js')).runBot(input),
  task: async input => (await import('./task.js')).runTask(input),
  daemon: async input => (await import('../../cmd-daemon/index.js')).runDaemonCommand(input),
  hub: async input => (await import('../../cmd-daemon/index.js')).runHubCommand(input),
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
