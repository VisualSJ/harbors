import type { TaskRecord, TaskStatus } from '@harbor/contracts'

export const lanes = {
  pending: ['todo', 'queued'],
  active: ['tracking', 'running'],
  attention: ['waiting', 'review', 'failed'],
  closed: ['done', 'cancelled']
} satisfies Record<string, TaskStatus[]>

export function taskView(
  rows: TaskRecord[],
  query: string,
  project: string,
  bot: string,
  filter: string
) {
  const progress = new Map<number, { done: number; total: number }>()
  const term = query.trim().toLowerCase()
  const matches = rows.filter((t) => {
    // Dependencies include all direct children, even outside the selected owner or project.
    if (t.parent) {
      const count = progress.get(t.parent) ?? { done: 0, total: 0 }
      count.total++
      if (t.status === 'done') count.done++
      progress.set(t.parent, count)
    }
    return (
      (!project || project === t.project) &&
      (!bot || bot === t.bot) &&
      ['#' + t.id, t.title, t.description, ...t.tags].join(' ').toLowerCase().includes(term)
    )
  })
  const active = matches.filter((t) => !t.archived)
  const attention = active.filter((t) => t.pending || lanes.attention.some((s) => s === t.status))
  const advancing = active.filter((t) => !t.pending && lanes.active.some((s) => s === t.status))
  const completed = active.filter((t) => t.status === 'done')
  const scheduled = active.filter((t) => t.schedule)
  const archive = matches.filter((t) => t.archived)
  const views = { all: active, attention, advancing, completed, scheduled, archive }
  const visible = (
    filter === 'archive'
      ? archive
      : filter === 'attention'
        ? attention
        : filter === 'advancing'
          ? advancing
          : filter === 'completed'
            ? completed
            : filter === 'scheduled'
              ? scheduled
              : filter
                ? active.filter((t) => t.status === filter)
                : active
  ).sort((a, b) => a.priority - b.priority || b.id - a.id)
  return { views, visible, progress }
}
