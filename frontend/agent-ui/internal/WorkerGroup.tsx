import type { ReactNode } from 'react'
import type { SessionRecord } from '@harbor/contracts'
import { Disclosure, useI18n } from '../../design-system/index.js'

export function groupWorkers(sessions: readonly SessionRecord[]) {
  const active: SessionRecord[] = []
  const finished: SessionRecord[] = []
  for (const s of sessions) {
    if ((!s.createdByBotId && !s.delegatedFrom) || s.management === 'archived') continue
    const ended =
      s.dispatchStatus === 'completed' ||
      s.dispatchStatus === 'interrupted' ||
      (s.dispatchStatus === 'failed' && s.status === 'dormant' && !s.pendingApprovalCount) ||
      (!s.dispatchStatus && ['dormant', 'exited'].includes(s.status))
    if (ended && !s.keepAlive && !['running', 'waiting_input', 'waiting_approval'].includes(s.status))
      finished.push(s)
    else active.push(s)
  }
  const priority = (s: SessionRecord) =>
    ['waiting_input', 'waiting_approval', 'error'].includes(s.status) ||
    s.dispatchStatus === 'uncertain' ||
    (s.status !== 'running' && s.dispatchStatus === 'failed')
      ? 0
      : s.status === 'running'
        ? 1
        : 2
  active.sort((a, b) => priority(a) - priority(b) || b.updatedAtMs - a.updatedAtMs)
  return { active, finished: finished.sort((a, b) => b.updatedAtMs - a.updatedAtMs) }
}

export function WorkerGroup({
  sessions,
  render
}: {
  sessions: readonly SessionRecord[]
  render: (s: SessionRecord) => ReactNode
}) {
  const { t } = useI18n()
  const { active, finished } = groupWorkers(sessions)
  return (
    <>
      {active.map(render)}
      {!!finished.length && (
        <Disclosure
          className="hb-session-group"
          summary={t('tools.finished')}
          trailing={finished.length}
        >
          {finished.map(render)}
        </Disclosure>
      )}
    </>
  )
}
