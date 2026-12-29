import { useState } from 'react'
import { useT } from '../../design-system/index.js'
import type { AgentTurnModel } from '../../state-agents/index.js'
import { formatLiveWholeSeconds, useLiveElapsedMs } from './live-elapsed.js'

type Rows = NonNullable<AgentTurnModel['subagents']>
const labels = {
  starting: 'chat.subagents.starting',
  running: 'chat.subagents.running',
  waiting_input: 'session.activity.waiting_input',
  waiting_approval: 'session.activity.waiting_approval',
  completed: 'chat.subagents.completed',
  failed: 'chat.failed',
  interrupted: 'chat.interrupted',
  unknown: 'chat.subagents.unknown'
} as const

type Status = keyof typeof labels

function visibleStatus(row: Rows[number], live: boolean): Status {
  return live || row.finishedAtMs !== undefined ? row.status ?? 'unknown' : 'unknown'
}

function SubagentRow({ row, status }: { row: Rows[number]; status: Status }) {
  const t = useT()
  const timing = row.finishedAtMs === undefined && status !== 'unknown'
  const elapsed = useLiveElapsedMs(timing, row.startedAtMs)
  const duration = row.finishedAtMs === undefined ? elapsed : row.finishedAtMs - row.startedAtMs
  return (
    <details className="hb-subagents__row">
      <summary>
        <span className="hb-subagents__name">{row.name || row.task || row.id}</span>
        <span data-status={status}>{t(labels[status])}</span>
        {status !== 'unknown' && <span className="hb-tabular">{formatLiveWholeSeconds(duration)}</span>}
      </summary>
      <div className="hb-subagents__body">
        <code>{row.id}</code>
        {row.task && <div>{row.task}</div>}
        {row.message && <div>{row.message}</div>}
      </div>
    </details>
  )
}

export function SubagentPanel({ rows, live }: { rows: Rows; live: boolean }) {
  const t = useT()
  const [open, setOpen] = useState(live)
  const counts = new Map<Status, number>()
  for (const row of rows) {
    const status = visibleStatus(row, live)
    counts.set(status, (counts.get(status) ?? 0) + 1)
  }
  return (
    <details className="hb-subagents" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>
        {t('chat.subagents.title', { count: rows.length })}
        <span aria-live="polite">
          {[...counts].map(([status, count]) => ' · ' + t(labels[status]) + ' ' + count)}
        </span>
      </summary>
      {open && rows.map(row => (
        <SubagentRow key={row.id + ':' + row.startedAtMs} row={row} status={visibleStatus(row, live)} />
      ))}
    </details>
  )
}
