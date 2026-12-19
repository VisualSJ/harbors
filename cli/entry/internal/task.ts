import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  createHarborError,
  RPC_METHOD,
  TaskCommandSchema,
  TaskStatusSchema,
  type TaskRecord
} from '@harbor/contracts'
import { connectRpcClient } from '../../rpc-client/index.js'
import type { ParsedArgv } from './argv-parser.js'

export function formatTaskStatus(t: Pick<TaskRecord, 'status'>): string {
  return t.status
}

export function filterTaskList(
  rows: readonly TaskRecord[],
  options: {
    all?: boolean
    status?: string
  }
): TaskRecord[] {
  return rows.filter(
    (t) =>
      (!t.archived || Boolean(options.all)) &&
      (!options.status || options.status === t.status)
  )
}

export function formatTaskListLine(t: Pick<TaskRecord, 'id' | 'priority' | 'status' | 'title'>): string {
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
  if ('project' in input.flags) return invalid('Tasks do not take --project.')
  if (process.env.HARBOR_BOT_ID || process.env.HARBOR_WORKER_OWNER)
    return invalid('Bots and Workers do not manage personal tasks')
  if (sub === 'delete' && !input.flags.confirm)
    return invalid('Use --confirm to permanently delete an archived task')
  const fields: Record<string, unknown> = {}
  for (const key of ['title', 'description', 'acceptance', 'source'])
    if (flag(key) !== undefined) fields[key] = flag(key)
  if (flag('priority')) fields.priority = Number(flag('priority'))
  if (flag('parent') !== undefined) fields.parent = flag('parent') ? Number(flag('parent')) : null
  if (flag('tags') !== undefined) fields.tags = flag('tags')!.split(',').filter(Boolean)
  if (flag('depends') !== undefined)
    fields.depends = flag('depends')!.split(',').filter(Boolean).map(Number)
  if (flag('planned') !== undefined) fields.planned = flag('planned') || null
  if (flag('due') !== undefined) fields.due = flag('due') ? Date.parse(flag('due')!) : null
  if (flag('bot') !== undefined) fields.assigneeBotId = flag('bot') || null
  if ((sub === 'create' || sub === 'edit') && flag('session') !== undefined) {
    fields.sessionIds = flag('session')!
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  }
  if ((sub === 'link' || sub === 'unlink') && !flag('session')?.trim()) {
    return invalid('Use --session <sessionId> to link or unlink a session')
  }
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
  const read = sub === 'list' || sub === 'get'
  if (sub === 'list') {
    const statusFilter = flag('status')
    if (statusFilter !== undefined && !TaskStatusSchema.safeParse(statusFilter).success)
      return invalid('Invalid --status. Expected todo|in_progress|done|cancelled')
  }
  const parsed = TaskCommandSchema.safeParse({
    action: sub === 'import' ? 'create' : sub,
    id: arg && sub !== 'import' ? Number(arg) : undefined,
    ...(Object.keys(fields).length ? { fields } : {}),
    ...(sub === 'link' || sub === 'unlink' ? { sessionId: flag('session') } : {}),
    note: flag('note'),
    version: flag('task-version') ? Number(flag('task-version')) : undefined,
    at: flag('at') ? Date.parse(flag('at')!) : undefined,
    minutes: flag('minutes') ? Number(flag('minutes')) : undefined
  })
  if (!read && !parsed.success)
    return invalid('Invalid task command or fields. See harbor --help')
  const client = await connectRpcClient({ harborHome: input.harborHome })
  if (!client.ok) return { exitCode: 1, error: client.error }
  try {
    if (read) {
      const result = await client.value.call<TaskRecord[]>(RPC_METHOD.TASK_LIST)
      if (!result.ok) return { exitCode: 1, error: result.error }
      if (sub === 'get') {
        const task = result.value.find((t) => t.id === Number(arg))
        return task ? { exitCode: 0, data: task } : invalid('Task not found')
      }
      const data = filterTaskList(result.value, {
        all: Boolean(input.flags.all),
        status: flag('status')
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
