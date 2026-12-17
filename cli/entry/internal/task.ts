import { readFile, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  pendingDecisions,
  createHarborError,
  RPC_METHOD,
  TaskAttentionSchema,
  TaskPackageSchema,
  TaskCommandSchema,
  TaskStatusSchema,
  type TaskContext,
  type TaskRecord
} from '@harbor/contracts'
import { connectRpcClient } from '../../rpc-client/index.js'
import type { ParsedArgv } from './argv-parser.js'

export function formatTaskStatus(t: Pick<TaskRecord, 'status' | 'phase' | 'attention' | 'sending' | 'uncertain' | 'continuation'>): string {
  if (t.sending) return 'in_progress(sending)'
  if (t.uncertain) return 'needs_me(uncertain)'
  if (t.continuation && t.phase === 'queued') return 'in_progress(queued:' + t.continuation.reason + ')'
  const sub =
    t.status === 'needs_me' ? t.attention : t.status === 'in_progress' ? t.phase : undefined
  return sub ? `${t.status}(${sub})` : t.status
}

export function filterTaskList(
  rows: readonly TaskRecord[],
  options: {
    all?: boolean
    bot?: string
    status?: string
    attention?: string
  }
): TaskRecord[] {
  return rows.filter(
    (t) =>
      (!t.archived || Boolean(options.all)) &&
      (!options.bot || options.bot === t.bot) &&
      (!options.status || options.status === t.status) &&
      (!options.attention || (t.status === 'needs_me' && options.attention === t.attention))
  )
}

export function formatTaskListLine(t: Pick<TaskRecord, 'id' | 'priority' | 'status' | 'phase' | 'attention' | 'title'>): string {
  return '#' + t.id + '  P' + t.priority + '  ' + formatTaskStatus(t) + '  ' + t.title
}

export async function runTask(
  input: Pick<ParsedArgv, 'subcommand' | 'flags' | 'positionals' | 'harborHome'>
) {
  const flag = (key: string) =>
    typeof input.flags[key] === 'string' ? String(input.flags[key]) : undefined
  const sub = input.subcommand ?? 'list'
  const arg = input.positionals[0]
  const invalid = (message: string) => ({
    exitCode: 2,
    error: createHarborError('INVALID_ARGUMENT', message)
  })
  if ('project' in input.flags) return invalid('Tasks do not take --project. Select a workspace when starting a Worker.')
  if (process.env.HARBOR_WORKER_OWNER && !['list', 'get'].includes(sub))
    return invalid('Workers cannot change task state')
  if (sub === 'delete' && !input.flags.confirm)
    return invalid('Use --confirm to permanently delete an archived task')
  const fields: Record<string, unknown> = {}
  for (const key of ['title', 'description', 'acceptance', 'bot', 'source'])
    if (flag(key) !== undefined) fields[key] = flag(key)
  if (flag('priority')) fields.priority = Number(flag('priority'))
  if (flag('parent') !== undefined) fields.parent = flag('parent') ? Number(flag('parent')) : null
  if (flag('tags') !== undefined) fields.tags = flag('tags')!.split(',').filter(Boolean)
  if (flag('depends') !== undefined)
    fields.depends = flag('depends')!.split(',').filter(Boolean).map(Number)
  if (flag('planned') !== undefined) fields.planned = flag('planned') || null
  if (flag('due') !== undefined) fields.due = flag('due') ? Date.parse(flag('due')!) : null
  if (sub === 'import') {
    if (!arg || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+$/.test(arg))
      return invalid('Expected GitHub issue URL')
    try {
      const { stdout } = await promisify(execFile)(
        'gh',
        ['issue', 'view', arg, '--json', 'title,body'],
        { timeout: 20000 }
      )
      const issue = JSON.parse(stdout)
      fields.title = issue.title
      fields.description = issue.body ?? ''
      fields.source = arg
    } catch {
      return invalid('Cannot read issue. Check gh installation, authentication and URL.')
    }
  }
  const author = process.env.HARBOR_BOT_ID || undefined
  const propose = !!author && (sub === 'create' || sub === 'suggest')
  if (propose && Object.keys(fields).some(key => !['title', 'description', 'acceptance', 'bot'].includes(key)))
    return invalid('Bot proposals support title, description, acceptance only')
  if (propose && fields.bot && fields.bot !== author) return invalid('Propose a task for the current Bot')
  const context = propose || ['current', 'suggest', 'dismiss'].includes(sub)
  const session = author ? process.env.HARBOR_BOT_SESSION_ID : flag('session')
  if (context && !session) return invalid('Provide --session or run in a Bot conversation')
  const read = sub === 'list' || sub === 'get' || sub === 'decision.list'
  if (sub === 'list') {
    const statusFilter = flag('status')
    if (statusFilter !== undefined && !TaskStatusSchema.safeParse(statusFilter).success)
      return invalid('Invalid --status. Expected todo|in_progress|needs_me|done|cancelled')
    const attentionFilter = flag('attention')
    if (attentionFilter !== undefined && !TaskAttentionSchema.safeParse(attentionFilter).success)
      return invalid('Invalid --attention. Expected approval|decision|review|failed')
  }
  const event = new Map([['decision.create', 'question'], ['decision.revise', 'revised'],
    ['decision.skip', 'skipped'], ['decision.discuss', 'discussed'], ['decision.request', 'requested'],
    ['decision.resolve', 'resolved']]).get(sub)
  let note = flag('note')
  const uploads: Record<string, string> = {}
  if (flag('delivery') !== undefined) {
    if (sub !== 'submit' || note !== undefined)
      return invalid('Use task submit <id> --delivery JSON')
    try {
      const delivery = TaskPackageSchema.parse(JSON.parse(flag('delivery')!))
      let total = 0
      async function attach(file: string) {
        const meta = await stat(file)
        if (!meta.isFile() || !meta.size || meta.size > 4 * 1024 * 1024)
          throw Error('附件应为 4 MiB 以内的非空文件')
        const bytes = await readFile(file)
        const hash = createHash('sha256').update(bytes).digest('hex')
        if (!uploads[hash]) total += bytes.length
        if (total > 8 * 1024 * 1024) throw Error('附件总计不能超过 8 MiB')
        uploads[hash] = bytes.toString('base64')
        return 'artifact://' + hash
      }
      for (const item of delivery.artifacts ?? []) {
        if (item.type === 'markdown') item.origin = resolve(item.ref)
        if ('ref' in item) item.ref = await attach(item.ref)
        if (item.type === 'comparison') {
          item.before = await attach(item.before)
          item.after = await attach(item.after)
        }
      }
      note = JSON.stringify(delivery)
    } catch (e) {
      return invalid((e as Error).message)
    }
  }
  let choices: unknown
  if (flag('choices') !== undefined) {
    try {
      choices = JSON.parse(flag('choices')!)
    } catch {
      return invalid('Expected JSON array for --choices')
    }
  }
  let steps: unknown
  if (flag('steps') !== undefined) {
    try {
      steps = JSON.parse(flag('steps')!)
    } catch {
      return invalid('Expected JSON array for --steps')
    }
  }
  const parsed = TaskCommandSchema.safeParse({
    steps,
    choices,
    action: event ? 'update' : sub === 'import' ? 'create' : sub,
    decision: flag('decision'),
    revision: flag('revision') ? Number(flag('revision')) : undefined,
    message: flag('message'),
    quote: flag('quote'),
    id: arg && sub !== 'import' ? Number(arg) : undefined,
    fields,
    note,
    uploads: Object.keys(uploads).length ? uploads : undefined,
    author,
    session,
    event: event ?? flag('event'),
    worker: flag('worker'),
    dispatch: flag('dispatch'),
    version: flag('task-version') ? Number(flag('task-version')) : undefined,
    checked: input.flags.checked ? true : undefined,
    fresh: input.flags.fresh ? true : undefined,
    at: flag('at') ? Date.parse(flag('at')!) : undefined,
    minutes: flag('minutes') ? Number(flag('minutes')) : undefined
  })
  if (!read && !context && !parsed.success)
    return invalid('Invalid task command or fields. See harbor --help')
  const client = await connectRpcClient({ harborHome: input.harborHome })
  if (!client.ok) return { exitCode: 1, error: client.error }
  try {
    if (context) {
      const res = await client.value.call<TaskContext>(RPC_METHOD.TASK_CONTEXT, {
        action: propose ? 'suggest' : sub === 'current' ? 'read' : sub,
        session,
        author,
        title: flag('title'),
        note: flag('description') ?? flag('note'),
        acceptance: flag('acceptance'),
      })
      if (res.ok && propose) return { exitCode: 0, data: {
        status: res.value.suggestion ? 'awaiting_user_confirmation' : 'dismissed',
        title: res.value.suggestion?.title
      } }
      return res.ok ? { exitCode: 0, data: res.value } : { exitCode: 1, error: res.error }
    }
    if (read) {
      const result = await client.value.call<TaskRecord[]>(RPC_METHOD.TASK_LIST)
      if (!result.ok) return { exitCode: 1, error: result.error }
      if (sub === 'decision.list') {
        const task = result.value.find(t => t.id === Number(arg))
        if (!task || (author && (task.bot !== author || !session || !task.linked?.includes(session))))
          return invalid('Task unavailable')
        return {exitCode: 0, data: pendingDecisions(task)}
      }
      if (sub === 'get') {
        const task = result.value.find((t) => t.id === Number(arg))
        return task ? { exitCode: 0, data: task } : invalid('Task not found')
      }
      const data = filterTaskList(result.value, {
        all: Boolean(input.flags.all),
        bot: flag('bot'),
        status: flag('status'),
        attention: flag('attention')
      })
      return {
        exitCode: 0,
        data,
        text: data.map(formatTaskListLine).join('\n')
      }
    }
    const res = await client.value.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, parsed.data!)
    return res.ok ? { exitCode: 0, data: res.value } : { exitCode: 1, error: res.error }
  } finally {
    await client.value.close()
  }
}
