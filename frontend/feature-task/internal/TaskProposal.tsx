import { useState } from 'react'
import { Button, useI18n } from '../../design-system/index.js'
import { tasks, useTaskContext } from '../../state-tasks/index.js'

export interface TaskProposalProps {
  session: string
  bot: string
  machine: string
  show: (id: number) => void
}

export function TaskProposal({ session, bot, machine, show }: TaskProposalProps) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => locale === 'zh' ? zh : en
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const { context, setContext } = useTaskContext(session, busy, 'proposal')
  const proposal = context.suggestion
  if (!proposal) return null

  async function decide(action: 'confirm' | 'dismiss') {
    if (!proposal || busy) return
    setBusy(true)
    setError('')
    const result = await tasks.context({ session, action, proposalId: proposal.id })
    setBusy(false)
    if (!result.ok) return setError(result.error.message)
    setContext({})
    if (result.value.createdId) show(result.value.createdId)
  }

  return (
    <section className="task-proposal" key={proposal.id}>
      <small>{l('建议创建任务', 'Proposed task')} · {machine} · {bot}</small>
      <strong>{proposal.title}</strong>
      {proposal.project && <span>{l('项目', 'Project')} · {proposal.project}</span>}
      {proposal.note && <span>{proposal.note}</span>}
      {proposal.acceptance && <span>{l('验收标准', 'Acceptance criteria')} · {proposal.acceptance}</span>}
      <small>{l('创建后进入待处理，何时执行由你决定。', 'Created as a to-do. You choose when to start.')}</small>
      {error && <span role="alert">{error}</span>}
      <div className="task-bar">
        <Button size="sm" variant="primary" disabled={busy} onClick={() => void decide('confirm')}>
          {l('确认创建', 'Create task')}
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void decide('dismiss')}>
          {l('不创建', 'Dismiss')}
        </Button>
      </div>
    </section>
  )
}
