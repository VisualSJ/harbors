import { lazy, Suspense, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { ChatSendGuard } from '../../plugin-api/index.js'
import { resourceHost, type TaskContext, type SessionRecord } from '@harbor/contracts'
import { respondToInteraction } from '../../state-agents/index.js'
import { Button, Modal, useI18n } from '../../design-system/index.js'
import { hostedTask, tasks, useTaskContext } from '../../state-tasks/index.js'
import { reviewOwner } from './task-view.js'

const TaskReview = lazy(() => import('./TaskReview.js'))

export interface TaskProposalProps {
  guard?: ChatSendGuard
  record?: SessionRecord
  fallback?: ReactNode
  disabled?: boolean
  session: string
  bot: string
  machine: string
  show: (id: number) => void
}

export function TaskProposal({ session, bot, machine, show, record, fallback, disabled, guard }: TaskProposalProps) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => locale === 'zh' ? zh : en
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const { context, setContext } = useTaskContext(session, busy)
  const task = context.task && hostedTask(resourceHost(session), context.task)
  const card = record?.interaction
  const [choice, choose] = useState<{ previous: NonNullable<TaskContext['previous']>; send: () => Promise<void> }>()
  const [title, setTitle] = useState('')
  const [creating, create] = useState(false)
  const checking = useRef(false)
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useLayoutEffect(() => {
    if (!guard || fallback || card) return
    guard.beforeSend = async (text, send) => {
      if (busy || checking.current || choice) return
      checking.current = true
      try {
        // Acceptance may have happened on another device since the last poll.
        const result = await tasks.context({ session, action: 'read' })
        if (!mounted.current) return
        if (!result.ok) {
          if (result.error.code === 'NOT_FOUND' || result.error.message === 'Task management is disabled') return await send()
          return setError(result.error.message)
        }
        setError('')
        setContext(result.value)
        const previous = result.value.previous
        if (!previous?.firstReply) return await send()
        setTitle(text.split('\n')[0]!.slice(0, 160) || ('#' + previous.id + l(' 后续', ' follow-up')))
        create(false)
        choose({ previous, send })
      } finally { checking.current = false }
    }
    return () => { delete guard.beforeSend }
  }, [guard, fallback, card, busy, choice, session, locale])

  async function continueTask(action: 'reopen' | 'followup' | 'chat', previous: NonNullable<TaskContext['previous']>) {
    if (busy || checking.current) return
    setBusy(true)
    setError('')
    try {
      if (action !== 'chat') {
        const result = await tasks.change({ action, id: previous.id, version: previous.version, session,
          ...(action === 'followup' && {fields: { title: title.trim() }}) }, resourceHost(session))
        if (!mounted.current) return
        if (!result.ok) return setError(result.error.message)
        setContext({})
      }
      choose(undefined)
      if (choice) await choice.send()
    } finally { setBusy(false) }
  }

  const requestId = task && 'work-' + task.id + '-v' + task.deliveryVersion
  if (task && task.status === 'needs_me' && task.attention === 'review' && !task.archived &&
      task.linked?.includes(session) && reviewOwner(task) === session &&
      (!card || (card.kind === 'review' && card.id === requestId))) {
    return <ConversationReview key={requestId} task={task} session={session} record={record}
      disabled={disabled} onDone={() => setContext({})} show={show} />
  }
  if (fallback) return fallback
  const previous = choice?.previous ?? context.previous
  const proposal = context.suggestion
  if (choice) return (
    <Modal open size="sm" className="hb-tasks task-form-modal"
      title={l('这条消息如何处理？', 'Where should this message go?')}
      subtitle={'#' + choice.previous.id + ' · ' + choice.previous.title + l('（已完成）', ' (completed)')}
      onClose={() => { if (!busy) { choose(undefined); setError('') } }}>
      <div className="task-next-actions">
        {creating ? <>
          <label>{l('后续任务标题', 'Follow-up title')}
            <input autoFocus maxLength={160} value={title} onChange={e => setTitle(e.target.value)} />
          </label>
          <Button variant="primary" disabled={busy || !title.trim()} onClick={() => void continueTask('followup', choice.previous)}>
            {l('创建并发送', 'Create and send')}
          </Button>
          <Button variant="ghost" disabled={busy} onClick={() => {create(false); setError('')}}>{l('返回', 'Back')}</Button>
        </> : <>
          <Button variant="primary" disabled={busy} onClick={() => void continueTask('reopen', choice.previous)}>
            {l('继续原任务并发送', 'Reopen and send')}
          </Button>
          <Button disabled={busy} onClick={() => {create(true); setError('')}}>{l('创建后续任务', 'Create follow-up')}</Button>
          <Button variant="ghost" disabled={busy} onClick={() => void continueTask('chat', choice.previous)}>
            {l('仅继续对话', 'Chat only')}
          </Button>
        </>}
        {error && <small role="alert">{error}</small>}
      </div>
    </Modal>
  )
  if (previous && !proposal) return (
    <section className="task-proposal">
      <div className="task-bar">
        <Button size="sm" variant="ghost" onClick={() => show(previous.id)}>
          {l('已完成', 'Completed')} · #{previous.id} {previous.title}
        </Button>
        <Button size="sm" disabled={busy || disabled} onClick={() => void continueTask('reopen', previous)}>
          {l('继续任务', 'Resume task')}
        </Button>
      </div>
      {error && <small role="alert">{error}</small>}
    </section>
  )
  if (task && !proposal && (task.followUpOf || task.history.some(event => event.action === 'reopen'))) {
    return <section className="task-proposal">
      <div className="task-bar">
        <Button size="sm" variant="ghost" onClick={() => show(task.id)}>
          {l('当前任务', 'Current task')} · #{task.id} {task.title}
        </Button>
      </div>
      {error && <small role="alert">{error}</small>}
    </section>
  }
  if (!proposal) return error ? <small role="alert">{error}</small> : null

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
      : await tasks.change({id:task.id, version:task.version, action, note}, task.host)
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
