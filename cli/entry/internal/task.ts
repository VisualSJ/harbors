import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import {
  createHarborError,
  acceptsTaskDelivery,
  buildTaskPromptContext,
  formatTaskPrompt,
  resourceHost,
  taskExecutionSessionId,
  type SessionRecord,
  isRecurringSchedule,
  managedTaskDecision,
  RPC_METHOD,
  TaskApprovalParamsSchema,
  TaskCommandSchema,
  TaskRecurrenceSchema,
  TaskStatusSchema,
  TaskUnmergeRequestSchema,
  type TaskApproval,
  type TaskCommand,
  type TaskRecurrence,
  type TaskRecord,
  type TaskSchedule,
  type TaskSyncLogResponse,
  type TaskUnmergePreview,
  type TaskUnmergeResult
} from '@harbor/contracts'
import { connectRpcClient, type HarborRpcClient } from '../../rpc-client/index.js'
import type { ParsedArgv } from './argv-parser.js'

export function formatTaskStatus(t: Pick<TaskRecord, 'status'>): string {
  return t.status
}

export function filterTaskList(
  rows: readonly TaskRecord[],
  options: {
    all?: boolean
    status?: string
    scheduled?: boolean
    recurring?: boolean
  }
): TaskRecord[] {
  return rows.filter(
    (t) =>
      (!t.archived || Boolean(options.all)) &&
      (!options.status || options.status === t.status) &&
      (!options.scheduled || Boolean(t.schedule)) &&
      (!options.recurring || isRecurringSchedule(t.schedule))
  )
}

const TASK_ACTION_ALIASES = new Map<string, TaskCommand['action']>([
  ['import', 'create'],
  ['rename', 'edit'],
  ['note', 'comment'],
  ['run-now', 'runNow'],
  ['confirm-missed', 'confirmMissedRun'],
  ['pause-task', 'pauseTask'],
  ['resume-task', 'resumeTask'],
  ['submit-review', 'submitReview'],
  ['return-review', 'returnReview']
])

const MANAGEMENT_COMMANDS = [
  'start', 'pause-task', 'resume-task', 'submit-review', 'return-review',
  'complete', 'cancel', 'reopen', 'archive', 'restore'
]
const MANAGED_ALLOWED_SUBCOMMANDS = new Set([
  ...MANAGEMENT_COMMANDS,
  'search',
  'current',
  'list',
  'get',
  'create',
  'approval',
  'schedule',
  'rename',
  'edit',
  'note',
  'comment'
])

const OUTPUT_FLAGS = ['json', 'home']
const CHANGE_FLAGS = [...OUTPUT_FLAGS, 'note', 'task-version']
const EDIT_FIELDS = ['title', 'description', 'acceptance', 'priority', 'planned', 'due', 'tags', 'bot']
const SCHEDULE_FLAGS = ['at', 'every', 'time', 'timezone', 'tz', 'days', 'day-of-month', 'on-miss']
const MANAGED_FLAGS: Record<string, readonly string[]> = {
  create: [...OUTPUT_FLAGS, 'note', ...EDIT_FIELDS, 'parent', 'depends', ...SCHEDULE_FLAGS, 'wait'],
  edit: [...CHANGE_FLAGS, ...EDIT_FIELDS, 'depends', ...SCHEDULE_FLAGS, 'wait'],
  ...Object.fromEntries(MANAGEMENT_COMMANDS.map(action => [action, CHANGE_FLAGS])),
  start: [...CHANGE_FLAGS, 'inline-parent'],
  rename: [...CHANGE_FLAGS, 'title'],
  schedule: [...CHANGE_FLAGS, ...SCHEDULE_FLAGS, 'wait'],
  note: [...CHANGE_FLAGS, 'attention'],
  comment: CHANGE_FLAGS
}

async function taskApproval(
  client: HarborRpcClient,
  params: { action: 'request'; command: TaskCommand; requestId: string } | { action: 'get'; requestId: string },
  waitMs = 0
) {
  const { requestId } = params
  const checkCommand = `harbor task approval ${requestId}`
  const deadline = Date.now() + waitMs
  // The write may have succeeded even when its reply was lost. Only poll by ID.
  const first = waitMs
    ? await client.call<TaskApproval>(RPC_METHOD.TASK_APPROVAL, params, Math.min(waitMs, 15_000))
    : await client.call<TaskApproval>(RPC_METHOD.TASK_APPROVAL, params)
  const transient = (code: string) => ['OUTCOME_UNKNOWN', 'TIMEOUT', 'UNAVAILABLE'].includes(code)
  if (!first.ok && !transient(first.error.code)) return { exitCode: 1, error: first.error }
  let receipt = first.ok ? first.value : undefined
  while (waitMs && (!receipt || receipt.status === 'pending')) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    await new Promise(resolve => setTimeout(resolve, Math.min(500, remaining)))
    const budget = deadline - Date.now()
    if (budget <= 0) break
    const poll = await client.call<TaskApproval>(
      RPC_METHOD.TASK_APPROVAL, { action: 'get', requestId }, Math.min(2_000, budget)
    )
    if (poll.ok) receipt = poll.value
    else if (!transient(poll.error.code)) {
      return { exitCode: 1, error: createHarborError(poll.error.code,
        `${poll.error.message} Do not resubmit. Check: ${checkCommand}`, { requestId, checkCommand }) }
    }
  }
  if (!receipt) {
    return { exitCode: 1, error: createHarborError('OUTCOME_UNKNOWN',
      `Approval result unknown. Do not resubmit. Check: ${checkCommand}`, { requestId, checkCommand }) }
  }
  const timedOut = waitMs > 0 && receipt.status === 'pending'
  const lines = [`Task approval ${receipt.requestId}: ${receipt.status}`]
  if (receipt.targetTitle) lines.push(receipt.targetTitle)
  if (receipt.status === 'pending') {
    lines.push(
      timedOut
        ? 'Wait timed out. Last known status: pending. Do not resubmit.'
        : `Awaiting user confirmation. No changes applied. Expires at ${new Date(receipt.expiresAt).toISOString()}`,
      `Check: ${checkCommand}`
    )
  }
  if (receipt.taskId) lines.push(`Task: #${receipt.taskId}`)
  if (receipt.version !== undefined) lines.push(`Version: ${receipt.version}`)
  if (receipt.nextRunAt !== undefined) lines.push(`Next run: ${new Date(receipt.nextRunAt).toISOString()}`)
  if (receipt.error) lines.push(receipt.error)
  const data = timedOut ? { ...receipt, timedOut, checkCommand } : receipt
  return { exitCode: 0, data, text: lines.join('\n') }
}

export function isManagedTaskEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    env.HARBOR_MANAGED_AGENT === '1' ||
      env.HARBOR_SESSION_ID?.trim() ||
      env.HARBOR_BOT_SESSION_ID?.trim() ||
      env.HARBOR_BOT_ID?.trim() ||
      env.HARBOR_WORKER_OWNER?.trim()
  )
}

function formatScheduleBadge(schedule: TaskSchedule): string {
  const rec = schedule.recurrence
  if (rec) {
    const time = rec.timeOfDay ? ` ${rec.timeOfDay}` : ''
    const tz = rec.timeZone ? ` ${rec.timeZone}` : ''
    if (rec.mode === 'after_completion') return `after:${rec.afterDays ?? 1}d${time}${tz}`
    if (rec.frequency === 'daily') {
      const iv = rec.interval && rec.interval > 1 ? `:${rec.interval}` : ''
      return `daily${iv}${time}${tz}`
    }
    if (rec.frequency === 'weekdays') return `weekdays${time}${tz}`
    if (rec.frequency === 'weekly') {
      const days = rec.daysOfWeek?.length ? ` ${rec.daysOfWeek.join(',')}` : ''
      return `weekly${days}${time}${tz}`
    }
    if (rec.frequency === 'monthly') {
      const dom = rec.dayOfMonth !== undefined ? ` ${rec.dayOfMonth}` : ''
      return `monthly${dom}${time}${tz}`
    }
  }
  if (schedule.minutes !== undefined) return `every:${schedule.minutes}m`
  return `once ${new Date(schedule.at).toISOString().slice(0, 16)}`
}

export function formatTaskListLine(
  t: Pick<TaskRecord, 'sessionRelation' | 'inlineParent' | 'id' | 'priority' | 'status' | 'title' | 'schedule' | 'missedScheduleAtMs' | 'activeCycleRunId'> & { archived?: boolean }
): string {
  const tags: string[] = []
  if (t.sessionRelation) tags.push('[' + t.sessionRelation + ']')
  if (t.inlineParent) tags.push('[inline-parent]')
  if (t.archived) tags.push('[archived]')
  if (t.schedule) {
    tags.push(`[${formatScheduleBadge(t.schedule)}]`)
    if (t.schedule.paused) tags.push('[paused]')
  }
  if (t.missedScheduleAtMs !== undefined) tags.push('[missed]')
  if (isRecurringSchedule(t.schedule) && t.status === 'todo' && t.activeCycleRunId) {
    tags.push('[active]')
  }
  const suffix = tags.length ? '  ' + tags.join(' ') : ''
  return '#' + t.id + '  P' + t.priority + '  ' + formatTaskStatus(t) + '  ' + t.title + suffix
}

export function formatTaskDetail(t: TaskRecord): string {
  const lines: string[] = [formatTaskListLine(t)]
  const owner = taskExecutionSessionId(t)
  if (t.assigneeBotId) lines.push('Assigned Bot: ' + t.assigneeBotId)
  if (owner) lines.push('Execution chat: ' + owner)
  if (t.sessionRelation === 'linked' || t.sessionRelation === 'inherited') {
    lines.push('Read only. Ask the execution Bot to manage this task or send it from Task details.')
  }
  if (t.schedule) {
    lines.push(
      '',
      `Schedule: ${formatScheduleBadge(t.schedule)}${t.schedule.paused ? ' (paused)' : ''}, next: ${new Date(t.schedule.at).toISOString()}`
    )
    if (t.missedScheduleAtMs !== undefined) {
      lines.push(`Missed: ${new Date(t.missedScheduleAtMs).toISOString()} (confirm with: harbor task confirm-missed ${t.id})`)
    }
  }
  if (t.description.trim()) {
    lines.push('', 'Description:', t.description.trim())
  }
  if (t.acceptance.trim()) {
    lines.push('', 'Checklist:', t.acceptance.trim())
  }
  if (t.runs && t.runs.length > 0) {
    lines.push('', 'Recent runs:')
    for (const run of t.runs.slice(0, 5)) {
      const ts = new Date(run.triggeredAtMs).toISOString()
      const sid = run.sessionId ? ` session=${run.sessionId}` : ''
      const err = run.error ? ` — ${run.error}` : ''
      lines.push(`- [${ts}] ${run.runId} [${run.status}]${sid}${err}`)
    }
  }
  const linked = t.sessionIds?.length ? t.sessionIds : t.sessionId ? [t.sessionId] : []
  if (linked.length > 0) {
    lines.push('', 'Linked sessions:')
    for (const sid of linked) {
      const snap = t.sessionRefs?.[sid]
      const mirror = t.sessionMirrors?.[sid] ?? (sid === t.sessionId ? t.sessionMirror : undefined)
      const label = [snap?.scopeName, snap?.title].filter(Boolean).join(' · ') || sid
      const state = mirror?.state ?? snap?.lastState ?? 'unknown'
      const preview = mirror?.preview ? ` — ${mirror.preview}` : ''
      lines.push(`- ${label} [${state}]${preview}`)
    }
  }
  const notes = (t.history ?? []).filter(h => ['comment', 'edit', 'submitReview', 'returnReview', 'complete'].includes(h.action) && h.note.trim())
  if (notes.length > 0) {
    lines.push('', 'Notes & history:')
    for (const entry of notes.slice(-10)) {
      const ts = new Date(entry.time).toISOString()
      lines.push(`- [${ts}] (${entry.author}) ${entry.note}`)
    }
  }
  return lines.join('\n')
}

function matchTaskRef(rows: readonly TaskRecord[], ref?: string): TaskRecord | undefined {
  if (!ref) return undefined
  const clean = ref.trim()
  if (!clean) return undefined
  const exact = rows.find((t) => String(t.id) === clean)
  if (exact) return exact
  if (/^\d+$/.test(clean)) {
    const num = Number(clean)
    const legacy = rows.find((t) => t.legacyLocalId === num)
    if (legacy) return legacy
  }
  const matches = rows.filter((t) => String(t.id).startsWith(clean))
  return matches.length === 1 ? matches[0] : undefined
}

function parseCliRecurrence(
  flag: (key: string) => string | undefined,
):
  | { readonly ok: true; readonly recurrence?: TaskRecurrence }
  | { readonly ok: false; readonly message: string } {
  const every = flag('every')?.trim()
  const time = flag('time')?.trim()
  const timeZone = flag('timezone')?.trim() || flag('tz')?.trim()
  const daysRaw = flag('days')?.trim()
  const domRaw = flag('day-of-month')?.trim()
  const onMissRaw = flag('on-miss')?.trim()
  if (!every && !time && !timeZone && !daysRaw && !domRaw && !onMissRaw) {
    return { ok: true }
  }
  if (!every) {
    return { ok: false, message: 'Use --every <daily|weekdays|weekly|monthly|after:Nd> with recurrence flags' }
  }
  if (timeZone) {
    try {
      new Intl.DateTimeFormat(undefined, { timeZone })
    } catch {
      return { ok: false, message: 'Invalid --timezone. Expected IANA time zone (e.g. Asia/Shanghai, America/New_York)' }
    }
  }
  let missedPolicy: TaskRecurrence['missedPolicy']
  if (onMissRaw) {
    if (onMissRaw === 'catch-up' || onMissRaw === 'catch_up_once') missedPolicy = 'catch_up_once'
    else if (onMissRaw === 'remind' || onMissRaw === 'remind_only') missedPolicy = 'remind_only'
    else if (onMissRaw === 'skip') missedPolicy = 'skip'
    else return { ok: false, message: 'Invalid --on-miss. Expected catch-up|remind|skip' }
  }

  let base: Record<string, unknown>
  const afterMatch = /^after:(\d+)d?$/i.exec(every)
  const dailyMatch = /^daily(?::(\d+))?$/i.exec(every)
  if (afterMatch) {
    base = { mode: 'after_completion', afterDays: Number(afterMatch[1]) }
  } else if (dailyMatch) {
    base = {
      mode: 'calendar',
      frequency: 'daily',
      ...(dailyMatch[1] ? { interval: Number(dailyMatch[1]) } : {})
    }
  } else if (every === 'weekdays') {
    base = { mode: 'calendar', frequency: 'weekdays' }
  } else if (every === 'weekly') {
    const daysOfWeek = daysRaw
      ? daysRaw
          .split(',')
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isInteger(n))
      : undefined
    base = {
      mode: 'calendar',
      frequency: 'weekly',
      ...(daysOfWeek?.length ? { daysOfWeek } : {})
    }
  } else if (every === 'monthly') {
    const dayOfMonth =
      domRaw === 'last' ? 'last' : domRaw !== undefined ? Number(domRaw) : undefined
    base = {
      mode: 'calendar',
      frequency: 'monthly',
      ...(dayOfMonth !== undefined ? { dayOfMonth } : {})
    }
  } else {
    return {
      ok: false,
      message: 'Invalid --every. Expected daily|daily:N|weekdays|weekly|monthly|after:Nd'
    }
  }

  const parsed = TaskRecurrenceSchema.safeParse({
    ...base,
    ...(time ? { timeOfDay: time } : {}),
    ...(timeZone ? { timeZone } : {}),
    ...(missedPolicy ? { missedPolicy } : {}),
  })
  if (!parsed.success) {
    return { ok: false, message: 'Invalid recurrence flags. Check --time HH:mm, --days 1..7, --day-of-month 1..31|last' }
  }
  return { ok: true, recurrence: parsed.data }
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
  const managed = isManagedTaskEnv()
  // A different --home must never silently turn a managed command into a user command.
  const connection = { harborHome: input.harborHome, ...(managed ? { managedAgent: true, autoStart: false } : {}) }
  let waitMs = 0
  if ('wait' in input.flags) {
    const seconds = flag('wait') ?? ''
    if (!managed || !['create', 'edit', 'schedule'].includes(sub) || !/^[1-9]\d?$/.test(seconds) || Number(seconds) > 90) {
      return invalid('Use --wait <seconds> (1..90) with managed task create, edit or schedule')
    }
    waitMs = Number(seconds) * 1000
  }
  if (managed && !MANAGED_ALLOWED_SUBCOMMANDS.has(sub)) {
    return invalid(
      'Managed sessions can search tasks, create drafts and manage only their assigned subtree.'
    )
  }

  if (sub === 'current' && !managed) {
    return invalid('harbor task current is only available inside a managed session; use harbor task list instead')
  }

  if (sub === 'approval') {
    const params = TaskApprovalParamsSchema.safeParse({ action: 'get', requestId: arg?.trim() })
    if (
      !params.success ||
      params.data.action !== 'get' ||
      input.positionals.length !== 1 ||
      Object.keys(input.flags).some((key) => !OUTPUT_FLAGS.includes(key))
    ) {
      return invalid('Use harbor task approval <requestId> to check a receipt')
    }
    const client = await connectRpcClient(connection)
    if (!client.ok) return { exitCode: 1, error: client.error }
    try {
      return await taskApproval(client.value, params.data)
    } finally {
      await client.value.close()
    }
  }

  if (input.flags['inline-parent'] !== undefined && (sub !== 'start' || input.flags['inline-parent'] !== true)) {
    return invalid('Use task start <id> --inline-parent')
  }
  if (!managed && sub === 'start' && input.flags.session !== undefined && !flag('session')?.trim()) {
    return invalid('Use --session ID to choose a linked Bot chat')
  }
  if (sub === 'start' && input.flags['inline-parent'] && input.flags.session !== undefined) {
    return invalid('Choose --inline-parent or --session ID')
  }
  const allowed = managed || sub === 'rename' ? MANAGED_FLAGS[sub] : undefined
  if (allowed) {
    for (const key of Object.keys(input.flags)) {
      if (!allowed.includes(key)) return invalid(`Unsupported flag --${key} for task ${sub}`)
      if (key !== 'json' && key !== 'inline-parent' && flag(key) === undefined) return invalid(`Missing value for --${key}`)
      if (SCHEDULE_FLAGS.includes(key) && !flag(key)?.trim()) return invalid(`Missing value for --${key}`)
    }
  }
  if (managed && sub === 'create') {
    if (input.positionals.length > 0) {
      return invalid('Use harbor task create --title <title> without positional task ID')
    }
    if (!flag('title')?.trim()) return invalid('Use --title <title> to create a task')
  }
  if ('native-mode' in input.flags || 'safety' in input.flags) {
    return invalid('--safety and --native-mode are no longer supported. Tasks inherit Bot permissions. Configure permissions in Bot settings.')
  }
  if (sub === 'rename' && !flag('title')?.trim()) return invalid('Use --title <title> to rename a task')

  let explicitTargetRef = arg?.trim() || undefined
  let resolvedNote = flag('note')
  if (sub === 'note' || sub === 'comment') {
    if (resolvedNote === undefined && sub === 'note') {
      if (input.positionals.length === 1) {
        if (managed) {
          explicitTargetRef = undefined
          resolvedNote = input.positionals[0]
        } else {
          return invalid('Use harbor task note <id> --note <text> (or harbor task note <id> <text>)')
        }
      } else if (input.positionals.length >= 2) {
        explicitTargetRef = input.positionals[0]?.trim() || undefined
        resolvedNote = input.positionals.slice(1).join(' ')
      }
    }
    if (!resolvedNote?.trim()) {
      return invalid('Use --note <text> to add a task note')
    }
  }

  if (sub === 'sync-log') {
    const client = await connectRpcClient(connection)
    if (!client.ok) return { exitCode: 1, error: client.error }
    try {
      const res = await client.value.call<TaskSyncLogResponse>(RPC_METHOD.TASK_SYNC_LOG)
      if (!res.ok) return { exitCode: 1, error: res.error }
      const lines = res.value.batches.map((b) => {
        const ts = new Date(b.appliedAtMs).toISOString()
        const state = b.rolledBackAtMs ? '  [rolled back]' : ''
        const cycles = b.cycleFixes.length ? `  cycles=${b.cycleFixes.length}` : ''
        return `${b.batchId}  ${ts}  ${b.peerNameSnapshot} (${b.peerNodeId.slice(0, 8)})  +${b.insertedCount} ~${b.updatedCount}${cycles}${state}`
      })
      return {
        exitCode: 0,
        data: res.value,
        text: lines.length ? lines.join('\n') : 'No merge batches recorded.'
      }
    } finally {
      await client.value.close()
    }
  }

  if (sub === 'unmerge') {
    const parsedReq = TaskUnmergeRequestSchema.safeParse({
      ...(flag('batch') ? { batchId: flag('batch') } : {}),
      ...(flag('from-node') ? { fromNodeId: flag('from-node') } : {}),
      keepDirty: !input.flags['drop-dirty'],
      stopSessions: Boolean(input.flags['stop-sessions'])
    })
    if (!parsedReq.success) {
      return invalid('Use --batch <id> or --from-node <nodeId> to rollback/purge merged tasks')
    }
    const client = await connectRpcClient(connection)
    if (!client.ok) return { exitCode: 1, error: client.error }
    try {
      if (input.flags['dry-run']) {
        const preview = await client.value.call<TaskUnmergePreview>(
          RPC_METHOD.TASK_UNMERGE_PREVIEW,
          parsedReq.data
        )
        if (!preview.ok) return { exitCode: 1, error: preview.error }
        const p = preview.value
        return {
          exitCode: 0,
          data: p,
          text: `Batches: ${p.batchIds.length}, Purely introduced: ${p.purelyIntroduced.length}, Edited locally: ${p.dirtyLocally.length}, Updated existing: ${p.updatedExisting.length}`
        }
      }
      const res = await client.value.call<TaskUnmergeResult>(RPC_METHOD.TASK_UNMERGE, parsedReq.data)
      if (!res.ok) return { exitCode: 1, error: res.error }
      const r = res.value
      return {
        exitCode: 0,
        data: r,
        text: `Purged: ${r.purgedTasks}, Restored: ${r.restoredTasks}, Kept local edits: ${r.keptDirtyTasks}, Disabled peers: ${r.disabledPeers.length}`
      }
    } finally {
      await client.value.close()
    }
  }

  if (sub === 'delete' && input.flags.confirm !== true)
    return invalid('Use --confirm to permanently delete an archived task')
  const fields: Record<string, unknown> = {}
  for (const key of ['title', 'description', 'acceptance', 'source'])
    if (flag(key) !== undefined) fields[key] = flag(key)
  if (flag('priority')) fields.priority = Number(flag('priority'))
  if (flag('parent') !== undefined) fields.parent = flag('parent') ? flag('parent')!.trim() : null
  if (flag('tags') !== undefined) fields.tags = flag('tags')!.split(',').filter(Boolean)
  if (flag('depends') !== undefined)
    fields.depends = flag('depends')!
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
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
  const query = (flag('query') ?? (sub === 'search' ? arg : undefined))?.trim()
  if ((sub === 'search' || 'query' in input.flags) && (!query || query.length > 512 || !['list', 'search'].includes(sub))) {
    return invalid('Use task search <text> or task list --query <text> (1..512 characters)')
  }
  const read = sub === 'search' || sub === 'list' || sub === 'get' || sub === 'current'
  if (sub === 'list' || sub === 'search') {
    const statusFilter = flag('status')
    if (statusFilter !== undefined && !TaskStatusSchema.safeParse(statusFilter).success)
      return invalid('Invalid --status. Expected todo|in_progress|paused|pending_review|done|cancelled')
  }
  if (sub === 'run-now' && ('timezone' in input.flags || 'tz' in input.flags)) {
    return invalid('Use --timezone or --tz with --every. run-now uses the saved schedule time zone.')
  }
  const recParsed =
    sub === 'schedule' || sub === 'create' || sub === 'edit'
      ? parseCliRecurrence(flag)
      : { ok: true as const }
  if (!recParsed.ok) return invalid(recParsed.message)
  if (managed && sub === 'schedule' && !recParsed.recurrence && !flag('at')) {
    return invalid('Use --at or --every to schedule a task')
  }
  if (managed && sub === 'create' && (recParsed.recurrence || flag('at')) &&
      (fields.parent !== undefined || fields.depends !== undefined)) {
    return invalid('Scheduled task requests cannot include --parent or --depends')
  }
  if (managed && sub === 'edit' && !Object.keys(fields).length) {
    return invalid('Specify at least one task field to edit')
  }
  const action = TASK_ACTION_ALIASES.get(sub) ?? sub
  const needsImplicitResolve =
    managed &&
    !explicitTargetRef &&
    (sub === 'get' || sub === 'rename' || sub === 'edit' || sub === 'note' || sub === 'comment')
  if (!read && !needsImplicitResolve && sub !== 'create' && sub !== 'import' && !explicitTargetRef) {
    return invalid('Please specify a task <id>')
  }
  const baseCommandPayload = {
    action,
    ...(explicitTargetRef && sub !== 'import' ? { id: explicitTargetRef } : {}),
    ...(sub === 'delete' ? { confirmDelete: true as const } : {}),
    ...(input.flags['inline-parent'] ? { inlineParent: true } : {}),
    ...(sub === 'complete' && input.flags['end-recurrence'] ? { endRecurrence: true } : {}),
    ...(Object.keys(fields).length ? { fields } : {}),
    ...(sub === 'link' || sub === 'unlink' ? { sessionId: flag('session') } : {}),
    ...(sub === 'note' && flag('attention') ? { attention: flag('attention') } : {}),
    note: resolvedNote,
    version: flag('task-version') ? Number(flag('task-version')) : undefined,
    at: flag('at') ? Date.parse(flag('at')!) : undefined,
    minutes: flag('minutes') ? Number(flag('minutes')) : undefined,
    ...(recParsed.recurrence ? { recurrence: recParsed.recurrence } : {})
  }
  const preParsed = !read && !needsImplicitResolve ? TaskCommandSchema.safeParse(baseCommandPayload) : undefined
  if (preParsed && !preParsed.success)
    return invalid('Invalid task command or fields. See harbor --help')
  if (managed && !process.env.HARBOR_SESSION_ID?.trim() && !process.env.HARBOR_BOT_SESSION_ID?.trim()) {
    return invalid('Managed sessions require a verified session ID')
  }
  const client = await connectRpcClient(connection)
  if (!client.ok) return { exitCode: 1, error: client.error }
  try {
    const resolveManagedSingleTask = async (): Promise<
      | { readonly ok: true; readonly task: TaskRecord }
      | { readonly ok: false; readonly result: { exitCode: number; error: ReturnType<typeof createHarborError> } }
    > => {
      const listed = await client.value.call<TaskRecord[]>(RPC_METHOD.TASK_LIST, { boundOnly: true })
      if (!listed.ok) return { ok: false, result: { exitCode: 1, error: listed.error } }
      const active = filterTaskList(listed.value, { all: Boolean(input.flags.all) })
      if (active.length === 0) {
        return {
          ok: false,
          result: {
            exitCode: 1,
            error: createHarborError('NOT_FOUND', '当前会话未绑定任何任务（No task is linked to the current session）')
          }
        }
      }
      if (active.length > 1) {
        return {
          ok: false,
          result: invalid(
            '当前会话绑定了多个任务，请显式指定任务 ID：\n' +
              active.map(formatTaskListLine).join('\n')
          )
        }
      }
      return { ok: true, task: active[0]! }
    }

    if (read) {
      const boundOnlyRead = managed && (sub === 'current' || (sub === 'get' && !explicitTargetRef))
      const result = boundOnlyRead
        ? await client.value.call<TaskRecord[]>(RPC_METHOD.TASK_LIST, { boundOnly: true })
        : query ? await client.value.call<TaskRecord[]>(RPC_METHOD.TASK_LIST, { query })
        : await client.value.call<TaskRecord[]>(RPC_METHOD.TASK_LIST)
      if (!result.ok) return { exitCode: 1, error: result.error }
      if (sub === 'current') {
        const active = filterTaskList(result.value, { all: Boolean(input.flags.all) })
        if (active.length === 0) {
          return {
            exitCode: 1,
            error: createHarborError('NOT_FOUND', '当前会话未绑定任何任务（No task is linked to the current session）')
          }
        }
        if (active.length === 1) {
          return { exitCode: 0, data: active[0]!, text: formatTaskDetail(active[0]!) }
        }
        return {
          exitCode: 0,
          data: active,
          text: active.map(formatTaskDetail).join('\n\n---\n\n')
        }
      }
      if (sub === 'get') {
        if (!explicitTargetRef) {
          if (!managed) return invalid('Task not found')
          const active = filterTaskList(result.value, { all: Boolean(input.flags.all) })
          if (active.length === 0) {
            return {
              exitCode: 1,
              error: createHarborError('NOT_FOUND', '当前会话未绑定任何任务（No task is linked to the current session）')
            }
          }
          if (active.length > 1) {
            return invalid(
              '当前会话绑定了多个任务，请显式指定任务 ID：\n' +
                active.map(formatTaskListLine).join('\n')
            )
          }
          return { exitCode: 0, data: active[0]!, text: formatTaskDetail(active[0]!) }
        }
        const task = matchTaskRef(result.value, explicitTargetRef)
        return task ? { exitCode: 0, data: task, text: formatTaskDetail(task) } : invalid('Task not found')
      }
      const data = filterTaskList(result.value, {
        all: !!query || Boolean(input.flags.all),
        status: flag('status'),
        scheduled: Boolean(input.flags.scheduled),
        recurring: Boolean(input.flags.recurring)
      })
      return {
        exitCode: 0,
        data,
        text: data.map(formatTaskListLine).join('\n')
      }
    }

    let commandPayload = baseCommandPayload
    if (needsImplicitResolve) {
      const resolved = await resolveManagedSingleTask()
      if (!resolved.ok) return resolved.result
      commandPayload = { ...baseCommandPayload, id: resolved.task.id }
    }
    const parsed = preParsed ?? TaskCommandSchema.safeParse(commandPayload)
    if (!parsed.success)
      return invalid('Invalid task command or fields. See harbor --help')
    const decision = managed ? managedTaskDecision(parsed.data) : 'allow'
    if (decision === 'deny') return invalid('Unsupported task change in a managed session')
    if (decision === 'confirm') {
      return await taskApproval(client.value, { action: 'request', command: parsed.data, requestId: randomUUID() }, waitMs)
    }
    // Use the same reserve/send/confirm boundary as the workbench. Each RPC
    // checks the caller independently. Managed sessions cannot send this way.
    if (!managed && sub === 'start' && !parsed.data.inlineParent) {
      const listed = await client.value.call<TaskRecord[]>(RPC_METHOD.TASK_LIST)
      if (!listed.ok) return { exitCode: 1, error: listed.error }
      const task = matchTaskRef(listed.value, explicitTargetRef)
      if (!task) return invalid('Specify a unique task ID')
      const links = task.sessionIds?.length ? task.sessionIds : task.sessionId ? [task.sessionId] : []
      const selected = flag('session')
      if (selected && (!links.includes(selected) || task.schedule)) return invalid('Select a linked Bot chat on an unscheduled task')
      if (!task.schedule && links.length && (task.assigneeBotId || selected)) {
        const owner = taskExecutionSessionId(task)
        if (task.inlineParent || (owner && (task.status !== 'todo' || (selected && owner !== selected)))) {
          return invalid('Check the execution chat in Task details before sending again or transferring')
        }
        const candidates: string[] = []
        for (const sessionId of links) {
          if (resourceHost(sessionId) || ((selected || owner) && sessionId !== (selected || owner))) continue
          const result = await client.value.call<SessionRecord>(RPC_METHOD.SESSION_GET, { sessionId })
          if (!result.ok) {
            if (result.error.code === 'NOT_FOUND') continue
            return { exitCode: 1, error: result.error }
          }
          const s = result.value
          if (acceptsTaskDelivery(s) && (!task.assigneeBotId || task.assigneeBotId === s.botId)) candidates.push(sessionId)
        }
        if (candidates.length !== 1) return invalid('Choose one idle matching local Bot with --session ID, wait, or open Task details to run in a new chat')
        const sessionId = candidates[0]!
        const id = randomUUID()
        const change = (phase: 'reserve' | 'confirm' | 'release', version: number) =>
          client.value.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, {
            action: 'start', id: task.id, sessionId, version, delivery: { phase, id }, note: parsed.data.note
          })
        const reserved = await change('reserve', parsed.data.version ?? task.version)
        if (!reserved.ok) return { exitCode: 1, error: reserved.error }
        const verify = () => invalid('Delivery uncertain. Verify the original chat in Task details before retrying')
        if (reserved.value.pendingDelivery?.id !== id) return verify()
        const sent = await client.value.call(RPC_METHOD.AGENT_SEND_TURN, {
          sessionId, clientMessageId: 'task:' + task.id + ':' + task.version,
          content: formatTaskPrompt(task, buildTaskPromptContext(listed.value, task))
        })
        if (!sent.ok && ['TIMEOUT', 'OUTCOME_UNKNOWN', 'UNAVAILABLE', 'CANCELLED'].includes(sent.error.code)) return verify()
        const finished = await change(sent.ok ? 'confirm' : 'release', reserved.value.version)
        if (!finished.ok) return verify()
        return sent.ok ? { exitCode: 0, data: finished.value } : { exitCode: 1, error: sent.error }
      }
    }
    const res = await client.value.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, parsed.data)
    return res.ok ? { exitCode: 0, data: res.value } : { exitCode: 1, error: res.error }
  } finally {
    await client.value.close()
  }
}
