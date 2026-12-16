import { lazy, Suspense, useState, type ReactNode } from 'react'
import { resourceHost, type SessionRecord } from '@harbor/contracts'
import { respondToInteraction } from '../../state-agents/index.js'
import { Button, useI18n } from '../../design-system/index.js'
import { hostedTask, tasks, useTaskContext } from '../../state-tasks/index.js'
import { reviewOwner } from './task-view.js'

const TaskReview = lazy(() => import('./TaskReview.js'))

export interface TaskProposalProps {
  record?: SessionRecord
  fallback?: ReactNode
  disabled?: boolean
  session: string
  bot: string
  machine: string
  show: (id: number) => void
}

export function TaskProposal({ session, bot, machine, show, record, fallback, disabled }: TaskProposalProps) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => locale === 'zh' ? zh : en
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const { context, setContext } = useTaskContext(session, busy)
  const task = context.task && hostedTask(resourceHost(session), context.task)
  const card = record?.interaction
  const requestId = task && 'work-' + task.id + '-v' + task.deliveryVersion
  if (task && task.status === 'needs_me' && task.attention === 'review' && !task.archived &&
      task.linked?.includes(session) && reviewOwner(task) === session &&
      (!card || (card.kind === 'review' && card.id === requestId))) {
    return <ConversationReview key={requestId} task={task} session={session} record={record}
      disabled={disabled} onDone={() => setContext({})} show={show} />
  }
  if (fallback) return fallback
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

function ConversationReview({ task, session, record, disabled, onDone, show }: {
  task: ReturnType<typeof hostedTask>
  session: string
  record?: SessionRecord
  disabled?: boolean
  onDone: () => void
  show: (id: number) => void
}) {
  const { locale } = useI18n()
  const [collapsed, collapse] = useState(false)
  const [sending, send] = useState(false)
  const [error, setError] = useState('')
  const card = record?.interaction
  const busy = disabled || sending || card?.busy || !record || record.management !== 'active' ||
    !['idle','dormant','waiting_input'].includes(record.status) || !!record.pendingApprovalCount
  async function respond(action: 'accept' | 'reject', note?: string) {
    if (busy) return
    send(true)
    setError('')
    // Older peers expose only the versioned task. Never retry a failed session response as a task command.
    const result = card
      ? await respondToInteraction({sessionId:session, requestId:card.id, action, note})
      : await tasks.change({id:task.id, version:task.version, action, note,
          commit:action === 'accept' ? task.delivery?.commit : undefined}, task.host)
    if (result.ok) onDone()
    else {
      setError(result.error.message)
      send(false)
    }
  }
  return <section className="task-conversation-review">
    <div className="task-bar">
      <Button size="sm" variant="ghost" onClick={() => show(task.id)}>
        {locale === 'zh' ? '待验收' : 'Review'} · #{task.id} {task.title}
      </Button>
      <Button size="sm" variant="ghost" aria-expanded={!collapsed} onClick={() => collapse(!collapsed)}>
        {collapsed ? (locale === 'zh' ? '展开' : 'Expand') : (locale === 'zh' ? '稍后处理' : 'Later')}
      </Button>
    </div>
    {error && <small role="alert">{error}</small>}
    <div hidden={collapsed} className="task-conversation-review__body">
      <Suspense fallback={<small>{locale === 'zh' ? '读取交付中…' : 'Loading delivery…'}</small>}>
        <TaskReview task={task} active={!collapsed} busy={busy}
          approve={card?.missingDelivery ? undefined : () => void respond('accept')}
          reject={reason => void respond('reject',reason)} />
      </Suspense>
    </div>
  </section>
}
