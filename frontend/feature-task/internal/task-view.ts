import type { TaskAttention, TaskPhase, TaskRecord, TaskStatus } from '@harbor/contracts'

export const lanes = {
  todo: ['todo'],
  in_progress: ['in_progress', 'needs_me'],
  closed: ['done', 'cancelled']
} satisfies Record<string, TaskStatus[]>

export function hasOpenRun(t: Pick<TaskRecord, 'runs'>): boolean {
  const last = t.runs.at(-1)
  return !!last && last.end === undefined
}

export function isActiveRun(t: Pick<TaskRecord, 'status' | 'phase' | 'attention'>): boolean {
  return (
    (t.status === 'in_progress' && t.phase === 'running') ||
    (t.status === 'needs_me' && t.attention === 'approval')
  )
}

export function newestTaskFirst(a: TaskRecord, b: TaskRecord) {
  return b.created - a.created || b.id - a.id
}

export function canAssignTask(t: TaskRecord) {
  return canEditTask(t) && !t.linked?.length && !hasOpenRun(t) && !recurringRuleId(t) &&
    !t.runs.at(-1)?.uncertain && (t.status === 'todo' || t.phase === 'tracking')
}

export function dependenciesOf(rows: readonly TaskRecord[], task: TaskRecord) {
  return rows.filter(r => r.status !== 'done' &&
    (task.depends.includes(r.id) || (r.parent === task.id && r.status !== 'cancelled')))
}

export function canEditTask(t: TaskRecord): boolean {
  return (
    !t.archived &&
    !t.schedule &&
    !t.pending &&
    !t.discussion &&
    (t.status === 'todo' ||
      t.status === 'cancelled' ||
      (t.status === 'in_progress' && t.phase === 'tracking') ||
      (t.status === 'needs_me' && t.attention === 'failed'))
  )
}

export function attentionLabel(attention: TaskAttention, locale: 'zh' | 'en'): string {
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  switch (attention) {
    case 'approval':
      return l('待审批', 'Needs approval')
    case 'decision':
      return l('待决策', 'Needs decision')
    case 'review':
      return l('待验收', 'Needs review')
    case 'failed':
      return l('执行失败', 'Failed')
  }
}

export function phaseLabel(phase: TaskPhase, locale: 'zh' | 'en'): string {
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  switch (phase) {
    case 'queued':
      return l('排队中', 'Queued')
    case 'running':
      return l('执行中', 'Running')
    case 'tracking':
      return l('跟进中', 'Tracking')
    case 'processing':
      return l('处理中', 'Processing')
    case 'discussing':
      return l('讨论中', 'Discussing')
  }
}

export function attentionFor(t: Pick<TaskRecord, 'signal' | 'attention' | 'status'>) {
  if (t.signal === 'approval' || t.signal === 'input') return 'approval'
  if (t.signal === 'decision') return 'decision'
  if (t.signal === 'blocked' || t.signal === 'checkWorker') return 'blocked'
  return t.status === 'needs_me' ? t.attention : undefined
}

export function statusLabel(
  t: Pick<TaskRecord, 'status' | 'phase' | 'attention' | 'sending' | 'uncertain' | 'continuation' | 'signal'>,
  locale: 'zh' | 'en'
): string {
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  switch (t.signal) {
    case 'approval': return l('待审批', 'Needs approval')
    case 'input': return l('待补充输入', 'Needs input')
    case 'decision': return l('待确认方案', 'Needs decision')
    case 'worker': return l('等待 Worker', 'Waiting for Worker')
    case 'working': return t.phase === 'discussing' ? l('正在回复', 'Replying') : l('会话执行中', 'Chat running')
    case 'checkWorker': return l('Worker 待核对', 'Check Worker')
    case 'blocked': return l('待推进', 'Needs progress')
  }
  if (t.uncertain) return l('执行中断', 'Interrupted')
  if (t.continuation?.reason === 'recovery') return l('正在恢复执行', 'Recovering')
  if (t.sending && t.phase === 'running') return l('发送中', 'Sending')
  if (t.continuation && t.phase === 'queued') return t.continuation.reason === 'reject'
    ? l('等待修改', 'Changes queued') : l('等待继续', 'Waiting to continue')
  if (t.status === 'needs_me') {
    return t.attention ? attentionLabel(t.attention, locale) : l('待我关注', 'Needs me')
  }
  if (t.status === 'in_progress') {
    return t.phase ? phaseLabel(t.phase, locale) : l('执行中', 'In progress')
  }
  switch (t.status) {
    case 'todo':
      return l('待处理', 'To do')
    case 'done':
      return l('已完成', 'Done')
    case 'cancelled':
      return l('已取消', 'Cancelled')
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

export function formatLocalDatetime(value?: number | null): string {
  if (!value) return ''
  return new Date(value - new Date(value).getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}

// Existing runs carry the scheduler's author, including runs whose rule was removed.
export function recurringRuleId(t: TaskRecord) {
  return t.schedule?.minutes ? t.id : Number(/^schedule #([1-9]\d*)$/.exec(t.author)?.[1]) || undefined
}

export function taskView(
  rows: (TaskRecord & {host?:string})[],
  query: string,
  project: string,
  bot: string,
  filter: string,
  manualOnly = false
) {
  const progress = new Map<number, { done: number; total: number }>()
  const progressByHost = new Map<string, typeof progress>([['',progress]])
  const term = query.trim().toLowerCase()
  const matches = rows.filter((t) => {
    // Dependencies include all direct children, even outside the selected owner or project.
    if (t.parent && t.status !== 'cancelled') {
      const host=t.host??''
      const counts=progressByHost.get(host)??new Map<number,{done:number;total:number}>()
      progressByHost.set(host,counts)
      const count = counts.get(t.parent) ?? { done: 0, total: 0 }
      count.total++
      if (t.status === 'done') count.done++
      counts.set(t.parent, count)
    }
    return (
      (!project || t.workerProjects?.includes(project)) &&
      (manualOnly ? !t.bot : !bot || bot === t.bot) &&
      ['#' + t.id, t.title, t.description, ...t.tags].join(' ').toLowerCase().includes(term)
    )
  })
  const active = matches.filter((t) => !t.archived)
  const needsMe = active.filter((t) => !!attentionFor(t))
  const inProgress = active.filter((t) => lanes.in_progress.some(status => status === t.status))
  const todo = active.filter((t) => t.status === 'todo')
  const closed = active.filter((t) => t.status === 'done' || t.status === 'cancelled')
  const scheduled = active.filter((t) => !!t.schedule)
  const archive = matches.filter((t) => t.archived)
  const views = {
    needsMe,
    all: active,
    inProgress,
    todo,
    closed,
    scheduled,
    archive
  }
  const visible = (
    filter === 'archive'
      ? archive
      : filter === 'needs_me'
        ? needsMe
        : filter === 'in_progress'
          ? inProgress
          : filter === 'todo'
            ? todo
            : filter === 'closed'
              ? closed
              : filter === 'scheduled'
                ? scheduled
                : filter.startsWith('attention:')
                  ? needsMe.filter((t) => attentionFor(t) === filter.slice(10))
                  : filter.startsWith('phase:')
                    ? inProgress.filter((t) => t.phase === filter.slice(6))
                    : filter
                      ? active.filter((t) => t.status === (filter === 'completed' ? 'done' : filter))
                      : active
  ).sort(newestTaskFirst)
  return { views, visible, progress, progressByHost, matches }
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
        if (src && /\.(png|jpe?g|webp|gif|svg|avif)$/i.test(src) && /^(?:file:\/\/\/|\/(?!\/)|\.{1,2}\/)/.test(src)) return '!['+alt+']('+src+')'
        return alt
      }
      return line.replace(/^<summary>(?:<strong>)?([^<]+)(?:<\/strong>)?<\/summary>$/i, '**$1**')
    })
    .join('\n')
}

// Match the submitting conversation, even if another conversation ran a later step.
export function reviewOwner(task: TaskRecord) {
  return task.history.findLast(h => h.action === 'submit')?.session ??
    (task.linked?.length === 1 ? task.linked[0] : task.actionSession)
}
