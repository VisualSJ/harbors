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
      if (marker || /^(?: {4}|\t)/.test(line)) return line
      if (/^\s*<\/?(?:div|details)(?:\s[^>]*)?>\s*$/i.test(line)) return ''
      const image = line.match(/^\s*<img\s+([^>]*)>\s*$/i)
      if (image) return image[1]?.match(/\balt=["']([^"']*)["']/i)?.[1] ?? ''
      return line.replace(/^<summary>(?:<strong>)?([^<]+)(?:<\/strong>)?<\/summary>$/i, '**$1**')
    })
    .join('\n')
}
