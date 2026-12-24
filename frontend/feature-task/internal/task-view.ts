import { localDay, taskKey, taskRelations } from './task-planning.js'
import {
  enginePermissionChoices,
  isRecurringSchedule,
  parseTaskSessionAuthor,
  resourceHost,
  type PermissionTier,
  type TaskRecurrence,
  type TaskRecord,
  type TaskRunRecord,
  type TaskSchedule,
  type TaskSessionMirror,
  type TaskStatus
} from '@harbor/contracts'

export const TASK_LAUNCH_SAFETY_OPTIONS: readonly {
  readonly value: PermissionTier | 'inherit'
  readonly zh: string
  readonly en: string
  readonly shortZh: string
  readonly shortEn: string
}[] = [
  { value: 'inherit', zh: '默认（继承 Bot）', en: 'Inherit Bot default', shortZh: '继承权限', shortEn: 'Inherit' },
  { value: 'plan', zh: 'Plan（只读）', en: 'Plan (read-only)', shortZh: 'Plan', shortEn: 'Plan' },
  { value: 'default', zh: 'Default（需审批）', en: 'Default (ask before edits)', shortZh: 'Default', shortEn: 'Default' },
  { value: 'accept-edits', zh: 'Accept Edits', en: 'Accept Edits', shortZh: 'Accept Edits', shortEn: 'Accept Edits' },
  { value: 'auto', zh: 'Auto', en: 'Auto', shortZh: 'Auto', shortEn: 'Auto' },
  { value: 'bypass', zh: 'Turbo / Bypass', en: 'Turbo / Bypass', shortZh: 'Bypass', shortEn: 'Bypass' }
]

export function duplicateTaskFields(task: TaskRecord) {
  const {
    title,
    description,
    acceptance,
    planned,
    due,
    tags,
    assigneeBotId,
    launchSafetyMode,
    nativeLaunchMode,
    priority
  } = task
  return {
    title,
    description,
    acceptance,
    planned,
    due,
    tags: [...tags],
    assigneeBotId,
    launchSafetyMode,
    nativeLaunchMode,
    priority
  }
}

export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

export function isActivePersonalRecurringCycle(
  task: Pick<TaskRecord, 'status' | 'schedule' | 'assigneeBotId' | 'activeCycleRunId'>
): boolean {
  return Boolean(
    task.status === 'todo' &&
      isRecurringSchedule(task.schedule) &&
      !task.assigneeBotId &&
      task.activeCycleRunId
  )
}

export function isUpcomingScheduledTask(
  task: Pick<TaskRecord, 'status' | 'schedule' | 'assigneeBotId' | 'activeCycleRunId'>
): boolean {
  return Boolean(task.status === 'todo' && task.schedule && !isActivePersonalRecurringCycle(task))
}

export function runStatusLabel(status: TaskRunRecord['status'], locale: 'zh' | 'en'): string {
  switch (status) {
    case 'running':
      return locale === 'zh' ? '运行中' : 'Running'
    case 'done':
      return locale === 'zh' ? '已完成' : 'Done'
    case 'todo':
      return locale === 'zh' ? '待打卡' : 'Pending'
    case 'failed':
      return locale === 'zh' ? '失败' : 'Failed'
    case 'cancelled':
      return locale === 'zh' ? '已取消' : 'Cancelled'
    case 'skipped':
      return locale === 'zh' ? '已跳过' : 'Skipped'
  }
}

export function runStatusTone(
  status: TaskRunRecord['status']
): 'running' | 'warning' | 'error' | 'muted' | 'idle' {
  switch (status) {
    case 'running':
      return 'running'
    case 'failed':
      return 'error'
    case 'todo':
      return 'warning'
    case 'done':
      return 'idle'
    case 'cancelled':
    case 'skipped':
      return 'muted'
  }
}

export function taskLaunchSafetyOptions(assignee?: { readonly agentKind?: string | null; readonly supportedSafetyModes?: readonly PermissionTier[]; readonly nativeLaunchModes?: readonly import('@harbor/contracts').AgentConfigChoice[] }) {
  const inherit = TASK_LAUNCH_SAFETY_OPTIONS[0]!
  if (!assignee?.agentKind) return [inherit]
  const supported = assignee.supportedSafetyModes
  const known = ['codex', 'claude'].includes(assignee.agentKind)
  const standard = supported || known ? enginePermissionChoices(assignee.agentKind)
    .filter(choice => !supported || supported.includes(choice.value as PermissionTier))
    .map(choice => ({ value: choice.value, zh: choice.name, en: choice.name, shortZh: choice.name, shortEn: choice.name })) : []
  return [inherit, ...standard, ...(assignee.nativeLaunchModes ?? []).filter(choice => !choice.disabled)
    .map(choice => ({ value: `@native:${choice.value}`, zh: choice.name, en: choice.name, shortZh: choice.name, shortEn: choice.name }))]
}

export function safetyModeShortLabel(mode?: PermissionTier | null, locale: 'zh' | 'en' = 'zh'): string {
  const found = TASK_LAUNCH_SAFETY_OPTIONS.find((opt) => opt.value === (mode ?? 'inherit'))
  if (!found) return mode ?? (locale === 'zh' ? '继承权限' : 'Inherit')
  return locale === 'zh' ? found.shortZh : found.shortEn
}

export const lanes = {
  todo: ['todo'],
  in_progress: ['in_progress'],
  closed: ['done', 'cancelled']
} satisfies Record<string, TaskStatus[]>

export interface ChecklistItem {
  readonly checked: boolean
  readonly text: string
}

export function parseChecklist(acceptance: string): ChecklistItem[] {
  if (!acceptance || !acceptance.trim()) return []
  return acceptance
    .split(/\r?\n/)
    .map((raw) => raw.trim())
    .filter(Boolean)
    .map((line) => {
      const box = /^(?:[-*•]\s*)?\[([ xX])\]\s*(.*)$/.exec(line)
      if (box) {
        return { checked: box[1]!.toLowerCase() === 'x', text: box[2]!.trim() }
      }
      return { checked: false, text: line.replace(/^(?:[-*•]\s+)/, '').trim() }
    })
    .filter((item) => item.text.length > 0)
}

export function serializeChecklist(items: readonly ChecklistItem[]): string {
  return items
    .map((item) => ({ checked: item.checked, text: item.text.trim() }))
    .filter((item) => item.text.length > 0)
    .map((item) => `- [${item.checked ? 'x' : ' '}] ${item.text}`)
    .join('\n')
}

export function checklistCounts(acceptance: string): { done: number; total: number } | undefined {
  const items = parseChecklist(acceptance)
  if (!items.length) return undefined
  return {
    done: items.filter((i) => i.checked).length,
    total: items.length
  }
}

export function newestTaskFirst(a: TaskRecord, b: TaskRecord) {
  return b.created - a.created || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
}

export function taskLastUpdatedMs(task: Pick<TaskRecord, 'created' | 'updatedAt' | 'history'>): number {
  return task.updatedAt ?? task.history.at(-1)?.time ?? task.created
}

export function recentlyUpdatedTaskFirst(a: TaskRecord, b: TaskRecord) {
  return taskLastUpdatedMs(b) - taskLastUpdatedMs(a) || newestTaskFirst(a, b)
}

export function matchesTaskSearch(
  t: Pick<TaskRecord, 'id' | 'legacyLocalId' | 'title' | 'description' | 'acceptance' | 'tags'>,
  lowerTerm: string
): boolean {
  if (!lowerTerm) return true
  return ['#' + t.id, t.legacyLocalId ? '#' + t.legacyLocalId : '', t.title, t.description, t.acceptance, ...t.tags]
    .join(' ')
    .toLowerCase()
    .includes(lowerTerm)
}

export function dependenciesOf(rows: readonly TaskRecord[], task: TaskRecord) {
  return rows.filter(
    (r) =>
      !r.archived &&
      r.status !== 'done' &&
      (task.depends.includes(r.id) || (r.parent === task.id && r.status !== 'cancelled'))
  )
}

export function canEditTask(t: Pick<TaskRecord, 'archived'>): boolean {
  return !t.archived
}

export function statusLabel(t: Pick<TaskRecord, 'status'>, locale: 'zh' | 'en') {
  switch (t.status) {
    case 'todo':
      return locale === 'zh' ? '待开始' : 'To do'
    case 'done':
      return locale === 'zh' ? '已完成' : 'Completed'
    case 'cancelled':
      return locale === 'zh' ? '已取消' : 'Cancelled'
    default:
      return locale === 'zh' ? '进行中' : 'In progress'
  }
}

export interface TaskLinkedSessionOption {
  readonly id: string
  readonly host: string
  readonly title: string
  readonly scopeName: string
  readonly kind: 'project' | 'bot' | 'worker' | 'terminal'
  readonly updatedAtMs: number
  readonly mirror: TaskSessionMirror
  readonly dormant?: boolean
  readonly parentSessionId?: string
}

export type SessionPillHeat = 'danger' | 'warning' | 'warm' | 'running' | 'cool'

export interface ResolvedLinkedSession {
  readonly id: string
  readonly title: string
  readonly scopeName: string
  readonly kind: 'project' | 'bot' | 'worker' | 'terminal'
  readonly mirror: TaskSessionMirror
  readonly isClosed: boolean
  readonly isLaunchFailed: boolean
  readonly isRemoteOffline: boolean
  readonly attentionRank: number
  readonly heat: SessionPillHeat
  readonly tone: 'running' | 'warning' | 'waiting' | 'error' | 'muted' | 'idle'
  readonly pulse: boolean
  readonly stateText: string
}

export interface TaskSessionSummary {
  readonly count: number
  readonly label: string
  readonly heat: SessionPillHeat
  readonly tone: 'running' | 'warning' | 'waiting' | 'error' | 'muted' | 'idle'
  readonly pulse: boolean
  readonly directSessionId?: string
  readonly directOwner?: SessionOwner
  readonly choices?: SessionTarget[]
  readonly pending?: number
  readonly preview?: string
}

export function taskSessionIds(task: Pick<TaskRecord, 'sessionIds' | 'sessionId'>): string[] {
  if (task.sessionIds && task.sessionIds.length > 0) return [...task.sessionIds]
  return task.sessionId ? [task.sessionId] : []
}

export function mirrorStateLabel(state: TaskSessionMirror['state'], locale: 'zh' | 'en'): string {
  switch (state) {
    case 'running':
      return locale === 'zh' ? '运行中' : 'Running'
    case 'waiting_approval':
      return locale === 'zh' ? '待授权' : 'Needs approval'
    case 'waiting_input':
      return locale === 'zh' ? '待回复' : 'Waiting input'
    case 'error':
      return locale === 'zh' ? '对话异常' : 'Chat error'
    case 'exited':
      return locale === 'zh' ? '已结束' : 'Ended'
    case 'idle':
    default:
      return locale === 'zh' ? '空闲' : 'Idle'
  }
}

export function resolveLinkedSessions(
  task: Pick<TaskRecord, 'sessionIds' | 'sessionId' | 'sessionRefs' | 'sessionMirrors' | 'sessionMirror' | 'assigneeBotId' | 'launchError' | 'launchSessionId'>,
  options: {
    sessionsById?: ReadonlyMap<string, TaskLinkedSessionOption>
    resolveMirror?: (sessionId: string) => TaskSessionMirror | undefined
    botName?: (botId: string) => string | undefined
    locale: 'zh' | 'en'
  }
): ResolvedLinkedSession[] {
  const { sessionsById, resolveMirror, botName, locale } = options
  // Remote ids already include the host prefix. Keep the original association list intact.
  const ids = [...new Set(taskSessionIds(task))]
  const fallbackBot = task.assigneeBotId ? (botName?.(task.assigneeBotId) ?? task.assigneeBotId) : ''
  const resolved = ids.map((id, index): ResolvedLinkedSession => {
    const meta = sessionsById?.get(id)
    const snap = task.sessionRefs?.[id]
    const remoteHost = resourceHost(id) || snap?.hostId || ''
    const directLive = resolveMirror?.(id)
    const serverMirror = task.sessionMirrors?.[id] ?? (index === 0 ? task.sessionMirror : undefined)
    const liveMirror = directLive ?? meta?.mirror
    const isRemoteOffline = Boolean(remoteHost && !meta && !directLive)
    const isDeletedOnHost = Boolean(!isRemoteOffline && resolveMirror && !directLive && !meta)
    const isArchivedOnHost = Boolean(
      !isRemoteOffline && resolveMirror && directLive?.state === 'exited' && sessionsById && !meta
    )
    const isClosed = isDeletedOnHost || isArchivedOnHost
    const mirror: TaskSessionMirror = isClosed
      ? { state: 'exited', preview: liveMirror?.preview ?? serverMirror?.preview }
      : liveMirror
        ? { state: liveMirror.state, preview: liveMirror.preview ?? serverMirror?.preview }
        : serverMirror ?? { state: snap?.lastState ?? 'idle' }
    const kind = meta?.kind ?? snap?.kind ?? (task.assigneeBotId && index === 0 ? 'bot' : 'project')
    const isLaunchFailed = Boolean(
      task.launchError && (task.launchSessionId ? task.launchSessionId === id : index === 0)
    )
    const isLiveTerminal = !isClosed && kind === 'terminal' && (mirror.state === 'running' || mirror.state === 'idle')

    const isDormant = Boolean(
      (mirror.state as string) === 'dormant' || (mirror.state === 'idle' && meta?.dormant)
    )
    let attentionRank = 4
    let heat: SessionPillHeat = 'cool'
    let tone: ResolvedLinkedSession['tone'] =
      isClosed || mirror.state === 'exited' || isRemoteOffline || isDormant ? 'muted' : 'idle'
    let pulse = false
    let stateText = isRemoteOffline
      ? locale === 'zh'
        ? `${snap?.hostName || '远程'}（离线）`
        : `${snap?.hostName || 'Remote'} (offline)`
      : isClosed
        ? locale === 'zh'
          ? '已关闭'
          : 'Closed'
        : isLiveTerminal
          ? locale === 'zh'
            ? '终端'
            : 'Terminal'
          : mirrorStateLabel(mirror.state, locale)

    if (isLaunchFailed) {
      attentionRank = 0
      heat = 'danger'
      tone = 'error'
      stateText = locale === 'zh' ? '派发异常' : 'Launch error'
    } else if (!isRemoteOffline && mirror.state === 'waiting_approval') {
      attentionRank = 1
      heat = 'warning'
      tone = 'warning'
      pulse = true
    } else if (!isRemoteOffline && mirror.state === 'error') {
      attentionRank = 1
      heat = 'danger'
      tone = 'error'
    } else if (!isRemoteOffline && mirror.state === 'waiting_input') {
      attentionRank = 2
      heat = 'warm'
      tone = 'warning'
      pulse = true
    } else if (!isRemoteOffline && mirror.state === 'running' && !isLiveTerminal) {
      attentionRank = 3
      heat = 'running'
      tone = 'running'
      pulse = true
    }

    if (!isLaunchFailed && !isRemoteOffline && !isClosed && !liveMirror && !serverMirror && !snap?.lastState) {
      stateText = locale === 'zh' ? '已关闭' : 'Closed'
      tone = 'muted'
    }
    const scopeName = meta?.scopeName || snap?.scopeName || (index === 0 ? fallbackBot : '')
    const title = meta?.title || snap?.title || (scopeName ? (locale === 'zh' ? '已关联会话' : 'Linked session') : id)
    return {
      id,
      title,
      scopeName,
      kind,
      mirror,
      isClosed,
      isLaunchFailed,
      isRemoteOffline,
      attentionRank,
      heat,
      tone,
      pulse,
      stateText
    }
  })

  return resolved
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => a.item.attentionRank - b.item.attentionRank || a.idx - b.idx)
    .map((entry) => entry.item)
}

type SessionOwner = TaskRecord & { host?: string }
type SessionTarget = ResolvedLinkedSession & { owner: SessionOwner }
type MirrorOptions = Parameters<typeof resolveLinkedSessions>[1]

export function needsAttention(item: ResolvedLinkedSession) {
  return item.attentionRank < 3
}

// Only navigation consumes this index. Never use inherited targets for link or send commands.
export function descendantAttention(byKey: ReadonlyMap<string, SessionOwner>, options: MirrorOptions) {
  const index = new Map<string, SessionTarget[]>()
  for (const owner of byKey.values()) {
    if (!owner.parent || owner.archived || !taskSessionIds(owner).length) continue
    const pending = resolveLinkedSessions(owner, options)
      .filter(needsAttention)
      .map(item => ({ ...item, owner }))
    if (!pending.length) continue
    const seen = new Set([taskKey(owner)])
    let parent = byKey.get(taskKey(owner, owner.parent))
    while (parent && !seen.has(taskKey(parent))) {
      const key = taskKey(parent)
      seen.add(key)
      const targets = index.get(key) ?? []
      targets.push(...pending)
      index.set(key, targets)
      parent = parent.parent ? byKey.get(taskKey(parent, parent.parent)) : undefined
    }
  }
  return index
}

export function sessionTargets(task: SessionOwner, options: MirrorOptions, inherited: readonly SessionTarget[] = []) {
  const targets = new Map<string, SessionTarget>()
  for (const item of resolveLinkedSessions(task, options)) targets.set(item.id, { ...item, owner: task })
  // IDs include the host. Prefer direct ownership on a tie and retain the strongest known signal.
  for (const item of inherited) {
    const previous = targets.get(item.id)
    if (!previous || item.attentionRank < previous.attentionRank) targets.set(item.id, item)
  }
  return [...targets.values()].sort((a, b) => a.attentionRank - b.attentionRank)
}

export function targetLabel(item: SessionTarget) {
  const snapshot = item.owner.sessionRefs?.[item.id]
  const host = snapshot?.hostName ?? snapshot?.hostId
  return [item.owner.title, host && !item.scopeName.includes(host) ? host : '', item.scopeName, item.title, item.stateText]
    .filter(Boolean).join(' · ')
}

export function summarizeTaskSessions(
  task: SessionOwner,
  options: MirrorOptions,
  inherited?: readonly SessionTarget[]
): TaskSessionSummary | undefined {
  const { botName, locale } = options
  const linked = sessionTargets(task, options, inherited)
  if (linked.length === 0) {
    if (!task.assigneeBotId) return undefined
    if (task.waitingForHost) {
      return {
        count: 0,
        label:
          locale === 'zh'
            ? `等待 ${task.waitingForHost} 在线后启动`
            : `Waiting for ${task.waitingForHost}`,
        heat: 'cool',
        tone: 'muted',
        pulse: false
      }
    }
    const bName = botName?.(task.assigneeBotId) ?? task.assigneeBotId
    const launching = task.status === 'in_progress'
    const label = [
      bName,
      launching ? (locale === 'zh' ? '启动中' : 'Launching') : undefined
    ]
      .filter(Boolean)
      .join(' · ')
    return {
      count: 0,
      label,
      heat: launching ? 'running' : 'cool',
      tone: launching ? 'running' : 'muted',
      pulse: launching
    }
  }
  if (linked.length === 1) {
    const only = linked[0]!
    const head = only.scopeName || only.title
    return {
      count: 1,
      label: [only.owner !== task && only.owner.title, head, only.stateText].filter(Boolean).join(' · '),
      heat: only.heat,
      tone: only.tone,
      pulse: only.pulse,
      directSessionId: only.id,
      directOwner: only.owner,
      preview: only.mirror.preview
    }
  }
  const n = linked.length
  const sessionsWord = locale === 'zh' ? `${n} 个会话` : `${n} sessions`
  const top = linked[0]!
  const choices = linked.filter(item => item.attentionRank === top.attentionRank)
  const pending = linked.filter(needsAttention).length
  const owner = choices.length === 1 && top.owner !== task ? top.owner.title + ' · ' : ''
  const label = pending
    ? owner + top.stateText + ' · ' + sessionsWord
    : top.heat === 'running'
      ? top.stateText + ` (${choices.length}/${n})`
      : sessionsWord
  return {
    count: n, pending, label,
    directOwner: choices.length === 1 ? top.owner : undefined,
    directSessionId: choices.length === 1 ? top.id : undefined,
    choices,
    heat: top.heat,
    tone: top.heat === 'cool' ? 'muted' : top.tone,
    pulse: top.pulse,
    preview: top.mirror.preview
  }
}

export function formatTaskDate(value: number, locale: 'zh' | 'en'): string {
  const d = new Date(value)
  return d.toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US', {
    year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  })
}

export interface FormattedTaskAuthor {
  readonly label: string
  readonly isSession: boolean
  readonly sessionId?: string
}

export function formatTaskHistoryAuthor(
  author: string,
  task: Pick<TaskRecord, 'sessionIds' | 'sessionId' | 'sessionRefs' | 'assigneeBotId'>,
  options: {
    readonly sessionsById?: ReadonlyMap<string, TaskLinkedSessionOption>
    readonly botName?: (botId: string) => string | undefined
    readonly locale: 'zh' | 'en'
  }
): FormattedTaskAuthor {
  const { sessionsById, botName, locale } = options
  if (author === 'user') {
    return { label: locale === 'zh' ? '我' : 'Me', isSession: false }
  }
  if (author === 'system') {
    return { label: locale === 'zh' ? '系统' : 'System', isSession: false }
  }
  const sid = parseTaskSessionAuthor(author)
  if (sid) {
    let meta = sessionsById?.get(sid)
    if (!meta && sessionsById) {
      for (const [key, item] of sessionsById.entries()) {
        if (key === sid || key.endsWith('/' + sid)) {
          meta = item
          break
        }
      }
    }
    let snap = task.sessionRefs?.[sid]
    if (!snap && task.sessionRefs) {
      for (const [key, item] of Object.entries(task.sessionRefs)) {
        if (key === sid || key.endsWith('/' + sid)) {
          snap = item
          break
        }
      }
    }
    const scope = meta?.scopeName || snap?.scopeName || ''
    const title = meta?.title || snap?.title || ''
    const primarySessionId = task.sessionIds?.[0] ?? task.sessionId
    const fallbackBot =
      !scope &&
      !title &&
      task.assigneeBotId &&
      primarySessionId &&
      (primarySessionId === sid || primarySessionId.endsWith('/' + sid))
        ? (botName?.(task.assigneeBotId) ?? task.assigneeBotId)
        : ''
    const displayName =
      scope && title && scope !== title
        ? `${scope} · ${title}`
        : scope || title || fallbackBot
    const prefix = locale === 'zh' ? '会话' : 'Session'
    return {
      label: displayName ? `${prefix} · ${displayName}` : prefix,
      isSession: true,
      sessionId: sid
    }
  }
  return { label: author, isSession: false }
}

export function formatShortDay(dayStr: string, today: string, locale: 'zh' | 'en'): string {
  if (dayStr === today) return locale === 'zh' ? '今天' : 'Today'
  const [y, m, d] = dayStr.split('-').map(Number)
  if (!y || !m || !d) return dayStr
  const target = new Date(y, m - 1, d)
  const [ty, tm, td] = today.split('-').map(Number)
  const base = new Date(ty!, tm! - 1, td!)
  const diffDays = Math.round((target.getTime() - base.getTime()) / 86400000)
  if (diffDays === 1) return locale === 'zh' ? '明天' : 'Tomorrow'
  if (diffDays === -1) return locale === 'zh' ? '昨天' : 'Yesterday'
  return target.toLocaleDateString(locale === 'zh' ? 'zh-CN' : 'en-US', {
    month: 'short',
    day: 'numeric'
  })
}

export function formatShortDue(dueMs: number, today: string, locale: 'zh' | 'en'): { label: string; urgent: boolean } {
  const dueDay = localDay(new Date(dueMs))
  const urgent = dueDay <= today
  return {
    label: formatShortDay(dueDay, today, locale),
    urgent
  }
}

export function formatLocalDatetime(value?: number | null): string {
  if (!value) return ''
  return new Date(value - new Date(value).getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}

export function formatMissedTime(ms: number, locale: 'zh' | 'en'): string {
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return locale === 'zh' ? `错过 ${hh}:${mm} 预定运行` : `Missed ${hh}:${mm} run`
}

export function formatRecurrenceSummary(
  schedule: TaskSchedule | undefined,
  locale: 'zh' | 'en'
): string {
  if (!schedule) return ''
  const rec = schedule.recurrence
  if (!rec) {
    if (schedule.minutes) {
      return locale === 'zh' ? `每 ${schedule.minutes} 分钟` : `Every ${schedule.minutes} min`
    }
    return formatTaskDate(schedule.at, locale)
  }
  const time = rec.timeOfDay || '09:00'
  if (rec.mode === 'after_completion') {
    const n = rec.afterDays ?? 1
    return locale === 'zh'
      ? `完成后隔 ${n} 天 ${time}`
      : `${n}d after completion at ${time}`
  }
  const freq = rec.frequency ?? 'daily'
  if (freq === 'custom_minutes') {
    const mins = rec.minutes ?? schedule.minutes ?? 60
    return locale === 'zh' ? `每 ${mins} 分钟` : `Every ${mins} min`
  }
  if (freq === 'weekdays') {
    return locale === 'zh' ? `每个工作日 ${time}` : `Weekdays ${time}`
  }
  if (freq === 'weekly') {
    const zhNames = ['', '一', '二', '三', '四', '五', '六', '日']
    const enNames = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
    const days = [...(rec.daysOfWeek ?? [1])].sort((a, b) => a - b)
    const label =
      locale === 'zh'
        ? `每周${days.map((d) => zhNames[d] ?? d).join('、')}`
        : `Weekly ${days.map((d) => enNames[d] ?? d).join(', ')}`
    return `${label} ${time}`
  }
  if (freq === 'monthly') {
    const dom = rec.dayOfMonth ?? 1
    if (dom === 'last') {
      return locale === 'zh' ? `每月月末 ${time}` : `Last day of month ${time}`
    }
    return locale === 'zh' ? `每月 ${dom} 号 ${time}` : `Monthly on day ${dom} at ${time}`
  }
  const interval = rec.interval ?? 1
  if (interval === 1) {
    return locale === 'zh' ? `每天 ${time}` : `Daily ${time}`
  }
  return locale === 'zh' ? `每 ${interval} 天 ${time}` : `Every ${interval} days ${time}`
}

export function formatScheduleCompactBadge(
  schedule: TaskSchedule,
  today: string,
  locale: 'zh' | 'en'
): string {
  if (isRecurringSchedule(schedule)) {
    const rec = schedule.recurrence
    if (!rec) {
      return locale === 'zh' ? `每 ${schedule.minutes} 分钟` : `Every ${schedule.minutes}m`
    }
    const time = rec.timeOfDay || '09:00'
    if (rec.mode === 'after_completion') {
      const n = rec.afterDays ?? 1
      return locale === 'zh' ? `完成后 ${n} 天` : `${n}d after done`
    }
    const freq = rec.frequency ?? 'daily'
    if (freq === 'custom_minutes') {
      const mins = rec.minutes ?? schedule.minutes ?? 60
      return locale === 'zh' ? `每 ${mins} 分钟` : `Every ${mins}m`
    }
    if (freq === 'weekdays') {
      return locale === 'zh' ? `工作日 ${time}` : `Weekdays ${time}`
    }
    if (freq === 'weekly') {
      const zhNames = ['', '一', '二', '三', '四', '五', '六', '日']
      const enNames = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
      const days = [...(rec.daysOfWeek ?? [1])].sort((a, b) => a - b)
      const label =
        locale === 'zh'
          ? `每周${days.map((d) => zhNames[d] ?? d).join('、')}`
          : `Weekly ${days.map((d) => enNames[d] ?? d).join(',')}`
      return `${label} ${time}`
    }
    if (freq === 'monthly') {
      const dom = rec.dayOfMonth ?? 1
      if (dom === 'last') {
        return locale === 'zh' ? `月末 ${time}` : `Month end ${time}`
      }
      return locale === 'zh' ? `每月 ${dom} 号 ${time}` : `Day ${dom} ${time}`
    }
    const interval = rec.interval ?? 1
    if (interval === 1) {
      return locale === 'zh' ? `每天 ${time}` : `Daily ${time}`
    }
    return locale === 'zh' ? `每 ${interval} 天 ${time}` : `Every ${interval}d ${time}`
  }

  const d = new Date(schedule.at)
  const dayStr = localDay(d)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${formatShortDay(dayStr, today, locale)} ${hh}:${mm}`
}

export function formatScheduleNextRun(
  schedule: TaskSchedule,
  locale: 'zh' | 'en'
): { readonly label: string; readonly timeZoneHint?: string } {
  const tz = schedule.recurrence?.timeZone
  const localTz = browserTimeZone()
  const useTz = tz && tz.trim() ? tz.trim() : undefined
  try {
    const d = new Date(schedule.at)
    const label = d.toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US', {
      ...(useTz ? { timeZone: useTz } : {}),
      year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    })
    return {
      label,
      ...(useTz && useTz !== localTz ? { timeZoneHint: useTz } : {})
    }
  } catch {
    return { label: formatTaskDate(schedule.at, locale) }
  }
}

export function defaultRecurrenceForPreset(
  preset: string,
  hasBot: boolean,
  timeOfDay = '09:00',
  todayStr = localDay(),
  previous?: TaskRecurrence
): TaskRecurrence | undefined {
  const [y, m, d] = todayStr.split('-').map(Number)
  const dateObj = y && m && d ? new Date(y, m - 1, d) : new Date()
  const isoWd = dateObj.getDay() === 0 ? 7 : dateObj.getDay()
  const baseMissed = previous?.missedPolicy ?? (hasBot ? 'remind_only' : 'catch_up_once')
  const launch = hasBot && previous?.nativeLaunchMode ? { nativeLaunchMode: previous.nativeLaunchMode }
    : hasBot && previous?.launchSafetyMode ? { launchSafetyMode: previous.launchSafetyMode } : {}
  const timeZone = previous?.timeZone || browserTimeZone()
  if (preset === 'daily') {
    return { mode: 'calendar', frequency: 'daily', interval: 1, timeOfDay, timeZone, missedPolicy: baseMissed, ...launch }
  }
  if (preset === 'weekdays') {
    return { mode: 'calendar', frequency: 'weekdays', timeOfDay, timeZone, missedPolicy: baseMissed, ...launch }
  }
  if (preset === 'weekly') {
    return { mode: 'calendar', frequency: 'weekly', daysOfWeek: [isoWd], timeOfDay, timeZone, missedPolicy: baseMissed, ...launch }
  }
  if (preset === 'monthly') {
    return { mode: 'calendar', frequency: 'monthly', dayOfMonth: dateObj.getDate(), timeOfDay, timeZone, missedPolicy: baseMissed, ...launch }
  }
  if (preset === 'after_7d') {
    return { mode: 'after_completion', afterDays: 7, timeOfDay, timeZone, missedPolicy: baseMissed, ...launch }
  }
  return undefined
}

export function upcomingDayOf(t: Pick<TaskRecord, 'planned' | 'due' | 'schedule'>, today: string): string | undefined {
  const candidates: string[] = []
  if (t.planned && t.planned > today) candidates.push(t.planned)
  if (t.due != null) {
    const dueDay = localDay(new Date(t.due))
    if (dueDay > today) candidates.push(dueDay)
  }
  if (t.schedule && !isRecurringSchedule(t.schedule)) {
    const schedDay = localDay(new Date(t.schedule.at))
    if (schedDay > today) candidates.push(schedDay)
  }
  if (!candidates.length) return undefined
  candidates.sort()
  return candidates[0]
}

export function taskView(
  rows: (TaskRecord & { host?: string })[],
  query: string,
  filter: string,
  today = localDay()
) {
  const relations = taskRelations(rows)
  const progress = new Map<string, { done: number; total: number }>()
  const progressByHost = new Map<string, typeof progress>([['', progress]])
  const term = query.trim().toLowerCase()
  const matches = rows.filter((t) => {
    if (t.parent && t.status !== 'cancelled') {
      const host = t.host ?? ''
      const counts = progressByHost.get(host) ?? new Map<string, { done: number; total: number }>()
      progressByHost.set(host, counts)
      const count = counts.get(t.parent) ?? { done: 0, total: 0 }
      count.total++
      if (t.status === 'done') count.done++
      counts.set(t.parent, count)
    }
    return matchesTaskSearch(t, term)
  })
  const active = matches.filter((t) => !t.archived)
  const inProgress = active.filter((t) => t.status === 'in_progress')
  const todo = active.filter((t) => t.status === 'todo')
  const closed = active.filter((t) => t.status === 'done' || t.status === 'cancelled')
  const scheduled = active.filter((t) => !!t.schedule)
  const archive = matches.filter((t) => t.archived)
  const open = active.filter((t) => t.status !== 'done' && t.status !== 'cancelled')

  const isDueTodayOrOverdue = (t: TaskRecord) => t.due != null && localDay(new Date(t.due)) <= today
  const isOverduePlan = (t: TaskRecord) => Boolean(t.planned && t.planned < today)

  const planning = {
    inbox: open.filter(
      (t) =>
        t.status === 'todo' &&
        !t.planned &&
        !t.schedule &&
        !t.parent &&
        t.due == null &&
        taskSessionIds(t).length === 0
    ),
    today: open.filter((t) => (!!t.planned && t.planned <= today) || isDueTodayOrOverdue(t)),
    todayUrgent: open.filter((t) => isOverduePlan(t) || isDueTodayOrOverdue(t)),
    upcoming: open.filter((t) => upcomingDayOf(t, today) !== undefined),
    anytime: open,
    ready: open.filter(
      (t) => t.status === 'todo' && (!t.planned || t.planned <= today) && !relations.waiting.has(taskKey(t))
    ),
    waiting: open.filter((t) => relations.waiting.has(taskKey(t))),
    due: open.filter(isDueTodayOrOverdue),
    overduePlan: open.filter(isOverduePlan),
    working: inProgress
  }
  const views = {
    ...planning,
    all: active,
    inProgress,
    todo,
    closed,
    logbook: closed,
    scheduled,
    archive
  }
  const filters: Record<string, typeof active> = {
    ...planning,
    anytime: open,
    logbook: closed,
    archive,
    in_progress: inProgress,
    todo,
    closed,
    scheduled
  }
  const visible = Object.hasOwn(filters, filter)
    ? [...filters[filter]!]
    : filter
      ? active.filter((t) => t.status === (filter === 'completed' ? 'done' : filter))
      : [...active]
  if (filter === 'ready') {
    visible.sort((a, b) => a.priority - b.priority || (a.due ?? Infinity) - (b.due ?? Infinity) || newestTaskFirst(a, b))
  } else if (filter === 'upcoming') {
    visible.sort((a, b) => {
      const da = upcomingDayOf(a, today) ?? '9999-99-99'
      const db = upcomingDayOf(b, today) ?? '9999-99-99'
      return da.localeCompare(db) || newestTaskFirst(a, b)
    })
  } else {
    visible.sort(newestTaskFirst)
  }
  return { views, visible, progress, progressByHost, matches, relations }
}

// The lightweight Markdown renderer escapes HTML. Adapt common README layout
// tags for display only, without loading remote images or touching code blocks.
export function taskMarkdown(source: string) {
  let fence = ''
  return source
    .split(/\r?\n/)
    .map((line) => {
      const marker = line.match(/^ {0,3}(\x60{3,}|~{3,})/)?.[1]
      if (fence) {
        if (marker?.startsWith(fence) && line.trim() === marker) fence = ''
        return line
      }
      if (marker) fence = marker
      if (/^::browser-complete\{title="[^"]*"\}\s*$/.test(line)) return ''
      if (marker || /^(?: {4}|\t)/.test(line)) return line
      if (/^\s*<\/?(?:div|details)(?:\s[^>]*)?>\s*$/i.test(line)) return ''
      const image = line.match(/^\s*<img\s+([^>]*)>\s*$/i)
      if (image) {
        const alt = image[1]?.match(/\balt=["']([^"']*)["']/i)?.[1] ?? ''
        const src = image[1]?.match(/\bsrc=["']([^"']+)["']/i)?.[1]
        if (
          src &&
          /\.(png|jpe?g|webp|gif|svg|avif)$/i.test(src) &&
          /^(?:file:\/\/\/|\/(?!\/)|\.{1,2}\/)/.test(src)
        )
          return '![' + alt + '](' + src + ')'
        return alt
      }
      return line.replace(/^<summary>(?:<strong>)?([^<]+)(?:<\/strong>)?<\/summary>$/i, '**$1**')
    })
    .join('\n')
}
