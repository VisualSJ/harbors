import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  createHarborError,
  RPC_METHOD,
  TaskCommandSchema,
  type TaskContext,
  type TaskRecord
} from '@harbor/contracts'
import { connectRpcClient } from '../../rpc-client/index.js'
import type { ParsedArgv } from './argv-parser.js'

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
  if (process.env.HARBOR_WORKER_OWNER && !['list', 'get'].includes(sub))
    return invalid('Workers cannot change task state')
  if (sub === 'delete' && !input.flags.confirm)
    return invalid('Use --confirm to permanently delete an archived task')
  const fields: Record<string, unknown> = {}
  for (const key of ['title', 'description', 'acceptance', 'bot', 'project', 'source'])
    if (flag(key) !== undefined) fields[key] = flag(key)
  if (flag('priority')) fields.priority = Number(flag('priority'))
  if (flag('parent') !== undefined) fields.parent = flag('parent') ? Number(flag('parent')) : null
  if (flag('tags') !== undefined) fields.tags = flag('tags')!.split(',').filter(Boolean)
  if (flag('depends') !== undefined)
    fields.depends = flag('depends')!.split(',').filter(Boolean).map(Number)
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
  const context = ['current', 'suggest', 'dismiss'].includes(sub)
  const author = process.env.HARBOR_BOT_ID || undefined
  const session = author ? process.env.HARBOR_BOT_SESSION_ID : flag('session')
  if (context && !session) return invalid('Provide --session or run in a Bot conversation')
  const read = sub === 'list' || sub === 'get'
  const parsed = TaskCommandSchema.safeParse({
    action: sub === 'import' ? 'create' : sub,
    id: arg && sub !== 'import' ? Number(arg) : undefined,
    fields,
    note: flag('note'),
    author,
    session,
    event: flag('event'),
    worker: flag('worker'),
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
        action: sub === 'current' ? 'read' : sub,
        session,
        author,
        title: flag('title'),
        note: flag('note')
      })
      return res.ok ? { exitCode: 0, data: res.value } : { exitCode: 1, error: res.error }
    }
    if (read) {
      const result = await client.value.call<TaskRecord[]>(RPC_METHOD.TASK_LIST)
      if (!result.ok) return { exitCode: 1, error: result.error }
      if (sub === 'get') {
        const task = result.value.find((t) => t.id === Number(arg))
        return task ? { exitCode: 0, data: task } : invalid('Task not found')
      }
      const data = result.value.filter(
        (t) =>
          (!t.archived || input.flags.all) &&
          (!flag('bot') || flag('bot') === t.bot) &&
          (!flag('project') || flag('project') === t.project) &&
          (!flag('status') || flag('status') === t.status)
      )
      return {
        exitCode: 0,
        data,
        text: data
          .map((t) => '#' + t.id + '  P' + t.priority + '  ' + t.status + '  ' + t.title)
          .join('\n')
      }
    }
    const res = await client.value.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, parsed.data!)
    return res.ok ? { exitCode: 0, data: res.value } : { exitCode: 1, error: res.error }
  } finally {
    await client.value.close()
  }
}
