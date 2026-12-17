import { lazy, Suspense } from 'react'
import { completedSessions, hostKey, resourceHost, taskOperation } from '@harbor/contracts'
import type {
  BotRecord,
  SessionRecord,
  TaskCommand,
  TaskRecord,
  WorkspaceInfo
} from '@harbor/contracts'
import {
  Banner, ArrowUpIcon,
  Disclosure,
  BotIcon,
  Button,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  ClockIcon,
  Select,
  PlusIcon,
  ShieldAlertIcon,
  useI18n
} from '../../design-system/index.js'
import { useResources } from '../../state-resources/index.js'
import { MarkdownContent, ResourceContext } from '../../markdown-renderer/index.js'
import { TaskStatusBadge } from './TaskBoard.js'
import type { TaskDraft } from './TaskFormModal.js'
import { localDay } from './task-planning.js'
import { reviewOwner, canAssignTask, canEditTask, dependenciesOf, formatLocalDatetime, formatTaskDate, recurringRuleId, statusLabel, taskMarkdown } from './task-view.js'

const TaskReview = lazy(() => import('./TaskReview.js'))

export interface TaskDetailProps {
  task: TaskRecord & {host?:string}
  rows: readonly TaskRecord[]
  progress: Map<number, { done: number; total: number }>
  bots: readonly BotRecord[]
  projects: readonly WorkspaceInfo[]
  sessions: readonly SessionRecord[]
  active: boolean
  busy: boolean
  error: string
  note: string
  onNoteChange: (value: string) => void
  onViewTask: (id: number) => void
  orchestrationPaused?: boolean
  readOnly?: boolean
  onAction: (action: 'delegate' | 'submit') => void
  onEditTask: (draft: TaskDraft) => void
  onOpenSchedule: () => void
  onOpenSession: (bot: string, id: string) => void
  onCommand: (action: TaskCommand['action'], extra?: Partial<TaskCommand>) => void
}

export function TaskDetail({
  task,
  rows,
  progress,
  bots,
  projects,
  sessions,
  active,
  busy,
  error,
  note,
  onNoteChange,
  onViewTask,
  orchestrationPaused,
  readOnly,
  onEditTask, onAction,
  onOpenSchedule,
  onOpenSession,
  onCommand
}: TaskDetailProps) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)

  const resources = useResources({host:task.host ?? resourceHost(task.bot),taskId:task.id})
  const assignee = task.bot ? bots.find(b=>b.botId===task.bot)?.name ?? task.bot :
    task.status === 'todo' || task.status === 'cancelled' ? l('未分配','Unassigned') : l('我','Me')
  const children = rows.filter((t) => t.parent === task.id)
  const currentStep = task.steps?.findIndex(s => s.title === task.stage) ?? -1
  const lastRun = task.runs.at(-1)
  const historySessions = completedSessions(task)
  const chatSession = task.linked?.at(-1) ?? lastRun?.session ?? historySessions.at(-1)
  const chatBot = task.bot || lastRun?.bot || ''
  const canEdit = canEditTask(task)
  const manual = !task.bot && canEdit && task.status === 'in_progress' && task.phase === 'tracking'
  const lastReview = !task.bot && (manual || task.status === 'todo')
    ? task.history.findLast(h => h.action === 'reject' || h.action === 'submit') : undefined
  const changeField = (fields: TaskCommand['fields']) => onCommand('edit',{fields})
  const canSchedule =
    !recurringRuleId(task) && canEdit &&
    !(task.status === 'in_progress' && task.phase === 'tracking') &&
    !!task.bot &&
    !task.parent &&
    !children.length

  const dependencies = dependenciesOf(rows,task)
  const blockedByTasks = dependencies.length > 0
  const canDelegate = canAssignTask(task) && !orchestrationPaused
  const canGroup = task.status === 'todo' && task.bot && children.some(t=>t.status!=='done' && t.status!=='cancelled')
  const ownerKind = sessions.find(s => s.sessionId === chatSession)?.agentKind ?? bots.find(b => b.botId === task.bot)?.agentKind
  const request = task.signal === 'approval' || task.signal === 'input'
  const isNeedsMe = (request || task.status === 'needs_me') && !task.archived
  const isReview = !request && isNeedsMe && task.attention === 'review'
  const isDecision = !request && !task.archived && (task.signal === 'decision' ||
    (isNeedsMe && task.attention === 'decision') || (!!task.discussion && !isNeedsMe))
  const isApproval = request || (isNeedsMe && task.attention === 'approval')
  const uncertainWorker = task.workerRuns?.find(run => run.status === 'uncertain')
  const blocked = task.signal === 'blocked' || task.signal === 'checkWorker'
  const failures = task.workerRuns?.flatMap(run => (run.failureInfo ?? []).map(f => ({ ...f, worker: run.worker, title: run.title }))) ?? []
  const isFailed = !request && isNeedsMe && task.attention === 'failed'
  const showDecisionPanel = (isDecision || isFailed) && !!(task.pending || task.discussion)

  const hasPastOrDoneReview =
    !isReview &&
    (!!task.delivery ||
      (task.status === 'done' && !!lastRun?.session) ||
      task.history.some((h) => h.deliveryVersion))

  const ownerSession = isReview ? reviewOwner(task)
    : task.actionSession ?? task.history.findLast(h => h.action === 'question')?.session ?? chatSession
  const owner = sessions.find(s => s.sessionId === ownerSession)
  const available = owner && owner.management !== 'archived' && owner.dispatchStatus !== 'uncertain'
  const openRequest = ownerSession && (
    <Button size="sm" onClick={() => onOpenSession(task.bot, ownerSession)}>
      {l('前往会话处理', 'Respond in conversation')}
    </Button>
  )
  const issue = task.description.trim().match(/^https:\/\/meego\.larkoffice\.com\/ictoc\/issue\/detail\/(\d+)\/?(?:[?#]\S*)?$/)
  const currentRun = task.status === 'in_progress' && task.phase !== 'queued' && !isDecision && !lastRun?.error
    ? lastRun : undefined
  const update = currentRun && !currentRun.result
    ? task.history.findLast(h => h.action === 'progress' && h.time >= currentRun.start && h.note)
    : undefined
  const latest = currentRun?.result || update?.note
  const pastRuns = task.runs.slice(0, task.runs.length - (latest ? 1 : 0)).reverse()
  const authorId = (id: string) => resourceHost(id) ? id : hostKey(resourceHost(task.bot), id)
  const childCount = progress.get(task.id)

  const events: Record<string, string> = {
    delegate: l('交给 Bot 执行','assigned to a bot'),
    backlog: l('退回待处理', 'returned to to-do'),
    reopen: l('重新打开了任务','reopened the task'),
    take: l('开始自己处理', 'started working'),
    complete: l('标记完成', 'marked complete'),
    track: l('从讨论转为任务', 'tracked the conversation'),
    link: l('关联了会话', 'linked a conversation'),
    unlink: l('解除了关联', 'unlinked a conversation'),
    create: l('创建了任务', 'created the task'),
    edit: l('修改了任务', 'edited the task'),
    criteria: l('更新了验收标准', 'updated acceptance criteria'),
    start: l('启动了任务', 'started the task'),
    workflow: l('启动了任务组', 'started the workflow'),
    comment: l('添加了评论', 'commented'),
    archive: l('归档了任务', 'archived the task'),
    restore: l('恢复了任务', 'restored the task'),
    cancel: l('取消了任务', 'cancelled the task'),
    schedule: l('设置了定时', 'scheduled the task'),
    unschedule: l('取消了定时', 'removed the schedule'),
    trigger: l('触发了定时任务', 'triggered a run'),
    pause: l('暂停循环', 'paused the schedule'),
    resume: l('恢复循环', 'resumed the schedule')
  }

  const transitions: { value: string; label: string; apply: () => void }[] = []
  if (!task.archived && !recurringRuleId(task) && !task.schedule && !lastRun?.uncertain &&
      (!lastRun || lastRun.end !== undefined) && !request && !isDecision && !isReview &&
      (!task.signal || task.signal === 'blocked')) {
    const option = (value: string, label: string, apply: () => void) => transitions.push({ value, label, apply })
    if (task.status === 'done' || task.status === 'cancelled') {
      option('reopen', l('待处理 · 重新打开', 'To do · Reopen'), () => onCommand('reopen'))
      for (const id of historySessions) {
        const original = sessions.find(s => s.sessionId === id && s.management !== 'archived' && s.botId === task.bot)
        if (original && !orchestrationPaused && !rows.some(row => row.linked?.includes(id)))
          option(id, l('进行中 · 继续原会话', 'In progress · Resume chat') +
            (historySessions.length > 1 ? ' · ' + (original.title || id) : ''), () => onCommand('reopen', { session: id }))
      }
    } else if (canEdit) {
      if (task.status === 'todo' && !blockedByTasks) {
        option('take', l('进行中 · 自己处理', 'In progress · Take task'), () => onCommand('take'))
        if (task.bot && !orchestrationPaused)
          option('start', l('进行中 · 启动 Bot', 'In progress · Start bot'), () => onCommand('start'))
      }
      if (task.phase === 'tracking')
        option('backlog', l('退回待处理', 'Return to to-do'), () => onCommand('backlog'))
      if (manual && !blockedByTasks)
        option('submit', l('提交验收', 'Submit for review'), () => onAction('submit'))
      if (!task.bot && !blockedByTasks && (manual || task.status === 'todo'))
        option('complete', l('直接完成', 'Mark done'), () => onCommand('complete'))
      option('cancel', l('取消任务', 'Cancel task'), () => onCommand('cancel'))
    }
  }

  const activity = task.history
    .flatMap((event, index) => {
      const h = taskOperation(event)
      return h ? [{ h, index }] : []
    })
    .reverse()
    .map(({ h, index }) => (
      <div className="task-event" key={index}>
        <div>
          <strong>
            {h.author === 'user'
              ? l('你', 'You')
              : h.author === 'system'
                ? l('系统', 'System')
                : (bots.find((b) => b.botId === authorId(h.author))?.name ?? h.author)}
          </strong>{' '}
          {events[h.action] ?? l('更新了任务', 'updated the task')}
        </div>
        <small>{formatTaskDate(h.time, locale)}</small>
        {[h.session].map((id) => {
          if (!id) return null
          const source = sessions.find((s) => s.sessionId === id)
          return (
            <Button
              size="sm"
              variant="ghost"
              key={id}
              disabled={!source}
              title={id}
              onClick={() => onOpenSession(source?.botId || '', id)}
            >
              {l('会话', 'Chat')} · {source?.title || id}
            </Button>
          )
        })}
        {h.note && (
          h.action === 'progress'
            ? h !== update && h.note !== latest && <MarkdownContent content={taskMarkdown(h.note)} loadImages={false} />
            : <p>{h.note}</p>
        )}
      </div>
    ))

  return (
    <ResourceContext.Provider value={resources}>
    <article key={task.id} className="task-detail" inert={readOnly}>
      <div className="task-heading">
        <h2>{task.title}</h2>
        <div className="task-bar task-primary-actions">
          {task.status === 'done' && chatSession && sessions.some(s => s.sessionId === chatSession) && (
            <Button size="sm" onClick={() => onOpenSession(task.bot, chatSession)}>
              {l('查看原会话', 'Open original chat')}
            </Button>
          )}
          {canEdit && task.status === 'cancelled' && !recurringRuleId(task) && (
            <Button size="sm" disabled={busy || !!lastRun?.uncertain} onClick={() => onCommand('reopen')}>
              {l('重新打开', 'Reopen')}
            </Button>
          )}
          {canAssignTask(task) && task.status === 'todo' && (
            <Button
              size="sm"
              variant={task.bot ? 'secondary' : 'primary'}
              disabled={busy || blockedByTasks}
              onClick={() => onCommand('take')}
            >
              {l('自己处理', 'Take task')}
            </Button>
          )}
          {manual && (
            <Button
              size="sm"
              variant="primary"
              disabled={busy || blockedByTasks}
              onClick={() => onAction('submit')}
            >
              {l('提交验收', 'Submit for review')}
            </Button>
          )}
          {canDelegate && !canGroup && (
            <Button
              size="sm"
              variant={task.bot ? 'primary' : 'secondary'}
              disabled={busy || blockedByTasks}
              onClick={() => onAction('delegate')}
            >
              <BotIcon size={14} />
              {manual ? l('转交 Bot', 'Hand off to bot') : l('交给 Bot', 'Assign to bot')}
            </Button>
          )}
          {canDelegate && canGroup && (
            <Button
              size="sm"
              variant="primary"
              disabled={
                busy ||
                children.some((c) => c.status !== 'done' && c.status !== 'cancelled' && (!c.bot || c.archived))
              }
              onClick={() => onCommand('workflow')}
            >
              {l('启动任务组', 'Start workflow')}
            </Button>
          )}
          {task.status === 'in_progress' && !isDecision && !request && chatSession && !blocked && (
            <Button size="sm" onClick={() => onOpenSession(chatBot, chatSession)}>
              {l('查看会话', 'Open conversation')}
            </Button>
          )}
        </div>
      </div>
      <div className="task-writing">
        {lastReview?.action === 'reject' && <Banner variant="warning">
          {l('修改要求', 'Requested changes')} · {lastReview.note}
        </Banner>}
        {orchestrationPaused && canEdit && <Banner variant="warning">{l('当前主机已暂停 Bot 执行。','Bot execution is paused on this host.')}</Banner>}
        {(blocked || (uncertainWorker && !request && !task.archived && task.status !== 'done' && task.status !== 'cancelled')) && (
          <section className="task-needs-banner" data-attention={uncertainWorker || failures.length ? 'interrupted' : 'blocked'}>
            <strong>{uncertainWorker ? l('先核对 Worker 是否已停止', 'Check the Worker first')
              : failures.length ? l('需要核对 Worker 结果', 'Review Worker failures')
              : l('待推进', 'Needs progress')}</strong>
            {uncertainWorker ? (
              <div className="task-bar">
                <Button size="sm" disabled={busy} onClick={() => onOpenSession('', uncertainWorker.worker)}>
                  {l('查看 Worker', 'View Worker')}
                </Button>
              </div>
            ) : (
              <>
                {failures.map(f => <div key={f.id}>
                  <strong>{f.title} · {f.notStarted ? l('未启动', 'Not started') : l('执行失败', 'Failed')}</strong>
                  <p>{f.reason}</p>
                  <div className="task-bar">
                    {sessions.some(s => s.sessionId === f.worker) &&
                      <Button size="sm" onClick={() => onOpenSession('', f.worker)}>{l('查看 Worker', 'View Worker')}</Button>}
                  </div>
                </div>)}
                <p>{l('本轮执行已停止，任务尚未交付。可在原会话继续。', 'This turn ended without delivery. Continue in the original conversation.')}</p>
                <div className="task-bar">
                  {chatSession && <Button size="sm" onClick={() => onOpenSession(chatBot, chatSession)}>
                    {l('查看对话', 'Open chat')}
                  </Button>}
                </div>
              </>
            )}
          </section>
        )}
        {(isNeedsMe || isDecision) && (
          <section
            className="task-needs-banner"
            data-attention={request ? 'approval' : isFailed && lastRun?.uncertain ? 'interrupted' : task.attention}
            aria-label={l('待我关注', 'Needs my action')}
          >
            {showDecisionPanel && (
              <div className="task-needs-banner__card">
                <strong>{task.phase === 'processing'
                  ? l('正在处理你的回复', 'Bot is processing your reply')
                  : task.checkpoint ? l('阶段审核', 'Stage review') + (task.stage ? ' · ' + task.stage : '')
                  : l('待确认', 'Awaiting confirmation')}</strong>
                <p>{task.pending ?? task.discussion}</p>
                {openRequest}
              </div>
            )}

            {isReview && (
              <div className="task-needs-banner__review">
                <div className="task-needs-banner__head">
                  <strong>{l('交付已提交 · 待你验收', 'Delivery submitted · Ready for review')}</strong>
                  {available && openRequest}
                </div>
                {ownerSession && !available && <Banner variant="warning">
                  {l('原会话暂不可用，请检查主机连接和会话状态。', 'Original conversation unavailable. Check the host and session.')}
                </Banner>}
                {available && !owner.interaction && <small>
                  {l('会话未返回验收卡片，将从交付记录恢复。', 'Review card missing. The conversation will use this delivery record.')}
                </small>}
                {error && <Banner variant="danger">{error}</Banner>}
                <Suspense fallback={null}>
                  <TaskReview
                    key={task.id + '-' + task.version}
                    task={task}
                    active={active}
                    busy={busy}
                    approve={ownerSession ? undefined : () => onCommand('accept')}
                    reject={ownerSession ? undefined : (reason) => onCommand('reject', { note: reason })}
                  />
                </Suspense>
              </div>
            )}

            {isApproval && (
              <div className="task-needs-banner__card">
                <div className="task-needs-banner__head">
                  <ShieldAlertIcon size={16} aria-hidden />
                  <strong>
                    {l(
                      'Bot 正在等待你的审批或补充输入',
                      'Bot is waiting for your approval or input'
                    )}
                  </strong>
                </div>
                <p>
                  {task.signal === 'input' ? l('打开原会话补充信息。', 'Open the conversation to provide input.')
                    : task.discussion && !task.checkpoint ? l('请核对工具请求。允许或拒绝只处理当前请求，方案仍需单独确认。', 'Review this request in chat. Your decision on the plan is separate.') : l(
                    '当前执行会话需要工具权限审批或补充说明，请在对话中确认后继续执行。',
                    'The active Bot session requires tool approval or input. Open the conversation to proceed.'
                  )}
                </p>
                {(task.actionSession || chatSession) && (
                  <div className="task-bar">
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={() => onOpenSession(task.actionSession && task.actionSession !== chatSession ? '' : chatBot, task.actionSession || chatSession!)}
                    >
                      {task.signal === 'input' ? l('前往会话补充', 'Open chat') : l('前往对话处理审批', 'Open conversation to approve')}
                      <ChevronRightIcon size={14} />
                    </Button>
                  </div>
                )}
              </div>
            )}

            {isFailed && (
              <div className="task-needs-banner__card">
                <div className="task-needs-banner__head">
                  <CircleAlertIcon size={16} aria-hidden />
                  <strong>{lastRun?.uncertain ? l('执行中断', 'Execution interrupted') : l('任务执行失败', 'Task execution failed')}</strong>
                </div>
                {uncertainWorker ? (
                  <p>{l('一项 Worker 工作没有结束记录。请先查看结果，再决定是否继续。', 'Check the unfinished Worker report before continuing.')}</p>
                ) : lastRun?.uncertain ? (
                  <p>{l('没有收到完整的结束记录。请先查看对话，确认哪些步骤已经完成，避免重复执行。', 'The last run has no confirmed outcome. Check the conversation for completed steps before continuing.')}</p>
                ) : lastRun?.error && <p role="alert">{lastRun.error}</p>}
                {!showDecisionPanel && (
                  <div className="task-bar">
                    {!uncertainWorker && !orchestrationPaused && (
                      canEdit && task.bot &&
                      <Button
                        variant="primary"
                        size="sm"
                        disabled={busy}
                        onClick={() => onCommand(lastRun?.kind === 'plan' ? 'plan' : 'start')}
                      >
                        {lastRun?.uncertain ? l('继续执行', 'Continue') : lastRun?.kind === 'plan' ? l('重试拆分', 'Retry planning') : l('重试', 'Retry')}
                      </Button>
                    )}
                    {chatSession && (
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => onOpenSession(chatBot, chatSession)}
                      >
                        {l('查看对话', 'Open conversation')}
                      </Button>
                    )}
                  </div>
                )}
              </div>
            )}
            {!request && task.phase !== 'processing' && (isReview || task.pending || task.discussion) && ownerKind && ownerKind !== 'codex' && (
              <small className="task-environment-note">
                {l('等待你处理期间，Harbors 不会自动推进任务。', 'Harbors waits for your response before advancing the task.')}
                {ownerKind}{l(' 无法强制文件只读。', ' cannot enforce read-only file access.')}
              </small>
            )}
          </section>
        )}

        {task.sending && task.phase === 'running' && <p role="status">{l('发送中', 'Sending')}</p>}
        {task.phase === 'queued' && !task.waitReason && !task.continuation && <p role="status">{l('排队中', 'Queued')}</p>}
        {task.waitReason && <p role="status">{task.waitReason}</p>}
        {task.continuation?.reason === 'recovery' && (
          <p role="status">{l('正在恢复执行，Bot 将在原会话核对进度后继续。', 'Recovering execution. The Bot will check progress in the original conversation before continuing.')}</p>
        )}
        {task.continuation?.reason === 'reject' && <p>{l('修改要求', 'Requested changes')} · {task.history.findLast(h => h.action === 'reject')?.note}</p>}
        {blockedByTasks && !task.archived && !['cancelled','done'].includes(task.status) && <section className="task-blockers">
          <strong>{l('等待子任务或前置任务完成', 'Waiting for subtasks or dependencies')}</strong>
          {dependencies.some(d=>d.status==='cancelled') && <p>{l('已取消的前置任务需重新打开或在编辑中解除依赖。','Reopen cancelled prerequisites or remove them in Edit.')}</p>}
          {dependencies.map(d => <Button key={d.id} variant="ghost" size="sm" onClick={() => onViewTask(d.id)}>
            #{d.id} {d.title} · {d.archived ? l('已归档', 'Archived') : statusLabel(d, locale)}
          </Button>)}
        </section>}
        {error && !isReview && <Banner variant="danger">{error}</Banner>}
        {task.steps && (
          <section>
            <h3>{l('进度', 'Progress')}</h3>
            <ol className="task-steps">
              {task.steps.map((step, i) => {
                const done = i < currentStep || step.approved || task.status === 'done' || isReview
                const current = !done && i === currentStep && task.status !== 'cancelled'
                return (
                  <li key={step.title} aria-current={current ? 'step' : undefined}>
                    <span>{done ? '✓' : i + 1}</span>
                    {step.title}
                    <small>
                      {step.approved ? l('已确认', 'Approved')
                        : current ? statusLabel(task, locale)
                        : !done && step.review ? l('需确认', 'Review required') : ''}
                    </small>
                  </li>
                )
              })}
            </ol>
          </section>
        )}
        {task.source && <small>{task.source}</small>}
        {(issue || task.description) && (
          <section className="task-description">
            <h3>{l('任务描述', 'Description')}</h3>
            {issue ? (
              <a className="task-issue" href={issue[0]} target="_blank" rel="noreferrer">
                ↗ Meego · #{issue[1]}
              </a>
            ) : (
              task.description && <MarkdownContent content={taskMarkdown(task.description)} loadImages={false} />
            )}
          </section>
        )}
        {currentRun && latest && (
          <section className="task-latest">
            <div className="task-bar">
              <h3>{l('最新进展', 'Latest progress')}</h3>
              <small>
                {formatTaskDate(update?.time ?? currentRun.end ?? currentRun.start, locale)}
                {currentRun.end && ' · ' + Math.round((currentRun.end - currentRun.start) / 1000) + ' s'}
              </small>
            </div>
            <MarkdownContent content={taskMarkdown(latest)} loadImages={false} />
          </section>
        )}

        {hasPastOrDoneReview && (
          <Suspense fallback={null}>
            <TaskReview
              key={task.id + '-' + task.version}
              task={task}
              active={active}
              busy={busy}
            />
          </Suspense>
        )}

        {task.acceptance && !isReview && !task.delivery && (
          <section className="task-criteria">
            <h3>{l('验收标准', 'Acceptance criteria')}</h3>
            <ul>
              {task.acceptance
                .split(/\r?\n/)
                .filter((line) => line.trim())
                .map((line, i) => (
                  <li key={i}>{line.replace(/^\s*[-*•]\s+/, '')}</li>
                ))}
            </ul>
          </section>
        )}

        <div className="task-links">
          {task.followUpOf && rows.some(row => row.id === task.followUpOf) && (
            <Button variant="ghost" size="sm" onClick={() => onViewTask(task.followUpOf!)}>
              {l('原任务', 'Original task')} #{task.followUpOf}
            </Button>
          )}
          {rows.filter(row => row.followUpOf === task.id).map(row =>
            <Button key={row.id} variant="ghost" size="sm" onClick={() => onViewTask(row.id)}>
              {l('后续任务', 'Follow-up')} #{row.id} {row.title}
            </Button>
          )}
          {task.parent && (
            <Button variant="ghost" size="sm" onClick={() => onViewTask(task.parent!)}>
              {l('父任务', 'Parent')} #{task.parent}
            </Button>
          )}
          {rows.filter(row => row.depends.includes(task.id)).map(row =>
            <Button key={'downstream-' + row.id} variant="ghost" size="sm" onClick={() => onViewTask(row.id)}>
              {l('下游', 'Required by')} #{row.id} {row.title} · {statusLabel(row, locale)}
            </Button>
          )}
          {task.depends.map((id) => {
            const dependency = rows.find((t) => t.id === id)
            return (
              <Button
                variant="ghost"
                size="sm"
                key={id}
                disabled={!dependency}
                onClick={() => onViewTask(id)}
              >
                {l('依赖', 'Requires')} #{id} {dependency && dependency.title + ' · ' + statusLabel(dependency, locale)}
              </Button>
            )
          })}
          {childCount && (
            <span className="task-progress">
              {l('子任务', 'Subtasks')} {childCount.done}/{childCount.total}
              <progress
                aria-label={l('已完成子任务', 'Completed subtasks')}
                value={childCount.done}
                max={childCount.total}
              />
            </span>
          )}
          {children.map((t) => (
            <Button variant="ghost" size="sm" key={t.id} onClick={() => onViewTask(t.id)}>
              ↳ #{t.id} {t.title} · {statusLabel(t, locale)}
              {' · '}{bots.find(b => b.botId === t.bot)?.name || t.bot || (t.status === 'todo' ? l('未分配', 'Unassigned') : l('我', 'Me'))}
              {t.depends.length > 0 && ' · ' + l('依赖 ', 'Requires ') + t.depends.map(id => '#' + id).join(', ')}
            </Button>
          ))}
          {canEdit && !recurringRuleId(task) && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => onEditTask({ parent: task.id, bot: task.bot })}
            >
              <PlusIcon size={14} />
              {l('添加子任务', 'Add subtask')}
            </Button>
          )}
        </div>

        {!!pastRuns.length && (
          <Disclosure className="task-runs" summary={<>{l('历史执行记录', 'Run history')} · {pastRuns.length}</>}>
            {pastRuns
              .map((r, i) => (
                <section key={r.start}>
                  <div className="task-bar">
                    <strong>
                      {r.kind === 'plan' ? l('拆分', 'Plan') : l('执行', 'Run')}{' '}
                      {pastRuns.length - i}
                    </strong>
                    <small>
                      {formatTaskDate(r.start, locale)}{' '}
                      {r.end && ' · ' + Math.round((r.end - r.start) / 1000) + ' s'}
                    </small>
                    {r.session && (
                      <Button size="sm" variant="ghost" onClick={() => onOpenSession(r.bot, r.session!)}>
                        {l('查看对话', 'Open chat')}
                      </Button>
                    )}
                  </div>
                  {r.error && <p role="alert">{r.error}</p>}
                  {r.result && <MarkdownContent content={taskMarkdown(r.result)} loadImages={false} />}
                </section>
              ))}
          </Disclosure>
        )}

        {!!activity.length && (
          <section className="task-history">
            <h3>{l('动态记录', 'Activity')}</h3>
            {activity.slice(0, 5)}
            {activity.length > 5 && (
              <Disclosure summary={<>{l('更早的操作', 'Earlier activity')} · {activity.length - 5}</>}>
                {activity.slice(5)}
              </Disclosure>
            )}
          </section>
        )}

      </div>
      <aside className="task-fields">
        <dl>
          <dt>{l('状态', 'Status')}</dt>
          <dd>
            {transitions.length ? <Select ariaLabel={l('更改任务状态', 'Change task status')}
              value="current" disabled={busy} tone={blocked ? 'warning' : 'neutral'}
              options={[{value: 'current', label: statusLabel(task, locale), disabled: true}, ...transitions]}
              onValueChange={value => transitions.find(item => item.value === value)?.apply()} />
              : <TaskStatusBadge task={task} />}
            {task.archived && <small>{l('已归档', 'Archived')}</small>}
          </dd>
          {task.stage && !task.steps && (
            <>
              <dt>{l('阶段', 'Stage')}</dt>
              <dd>{task.stage}</dd>
            </>
          )}
          <dt>{l('优先级', 'Priority')}</dt>
          <dd>
            {canEdit ? (
              <Select
                ariaLabel={l('优先级', 'Priority')}
                value={String(task.priority)}
                disabled={busy}
                options={[0, 1, 2, 3].map((n) => ({ value: String(n), label: 'P' + n }))}
                onValueChange={(v) => changeField({ priority: Number(v) })}
              />
            ) : (
              'P' + task.priority
            )}
          </dd>
          <dt>{l('发起人', 'Created by')}</dt>
          <dd>{task.author === 'user' ? l('我', 'Me') : task.author}</dd>
          <dt>{l('执行人', 'Assignee')}</dt>
          <dd>
            {task.bot && <BotIcon size={14} />}
            {assignee}
          </dd>
          <dt>{l('涉及项目', 'Projects')}</dt>
          <dd>{task.workerProjects?.map(id => projects.find(p => p.workspaceId === id)?.name ?? id).join('、') || '—'}</dd>
          <dt>{l('计划日期', 'Planned day')}</dt>
          <dd>
            {canEdit && !recurringRuleId(task) ? <input type="date"
              key={task.planned ?? 'unplanned'} aria-label={l('计划日期', 'Planned day')}
              disabled={busy} defaultValue={task.planned ?? ''}
              onBlur={e => {
                const input = e.currentTarget
                if (input.validity.valid && input.value !== (task.planned ?? ''))
                  changeField({ planned: input.value || null })
              }} /> : task.planned || '—'}
            {canEdit && !recurringRuleId(task) && task.planned !== localDay() &&
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => changeField({ planned: localDay() })}>
                {l('安排到今天', 'Plan for today')}
              </Button>}
          </dd>
          <dt>{l('截止时间', 'Due')}</dt>
          <dd>
            {canEdit ? (
              <input
                key={task.due ?? '-'}
                type="datetime-local"
                aria-label={l('截止时间', 'Due')}
                disabled={busy}
                defaultValue={formatLocalDatetime(task.due)}
                onBlur={(e) => {
                  const value = e.currentTarget.value
                  if (e.currentTarget.validity.valid && value !== formatLocalDatetime(task.due))
                    changeField({ due: value ? Date.parse(value) : null })
                }}
              />
            ) : task.due ? (
              formatTaskDate(task.due, locale)
            ) : (
              '—'
            )}
          </dd>
          {(task.schedule || canSchedule) && (
            <>
              <dt>{l('定时', 'Schedule')}</dt>
              <dd>
                {task.schedule ? (
                  <span>
                    {formatTaskDate(task.schedule.at, locale)}
                    {task.schedule.minutes && (
                      <small>
                        {' '}
                        · {l('每', 'Every ')}
                        {task.schedule.minutes}
                        {l(' 分钟', ' min')}
                      </small>
                    )}
                  </span>
                ) : (
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={l('设置定时', 'Schedule')}
                    onClick={onOpenSchedule}
                  >
                    <ClockIcon size={14} />
                    {l('未设置', 'Not set')}
                    <ChevronDownIcon size={12} />
                  </Button>
                )}
              </dd>
            </>
          )}
          {(canEdit || !!task.tags.length) && (
            <>
              <dt>{l('标签', 'Tags')}</dt>
              <dd>
                {canEdit ? (
                  <input
                    key={task.tags.join(',')}
                    aria-label={l('标签', 'Tags')}
                    placeholder={l('添加标签', 'Add tags')}
                    disabled={busy}
                    defaultValue={task.tags.join(', ')}
                    onBlur={(e) => {
                      const tags = e.currentTarget.value
                        .split(/[,，]/)
                        .map((v) => v.trim())
                        .filter(Boolean)
                      if (tags.join(',') !== task.tags.join(',')) changeField({ tags })
                    }}
                  />
                ) : (
                  task.tags.join(' · ')
                )}
              </dd>
            </>
          )}
        </dl>
        {!!task.runs.length && <Disclosure summary={l('执行概况', 'Execution overview')}>
          <dl>
            <dt>{l('执行轮次', 'Runs')}</dt><dd>{task.runs.length}</dd>
            <dt>{l('首次开始', 'First start')}</dt><dd>{formatTaskDate(task.runs[0]!.start, locale)}</dd>
            <dt>{l('返工次数', 'Revisions requested')}</dt><dd>{task.history.filter(h => h.action === 'reject').length}</dd>
            <dt>{l('参与 Worker', 'Workers')}</dt><dd>{task.workerRuns?.length ?? 0}</dd>
          </dl>
        </Disclosure>}
        {!!task.workerRuns?.length && (
          <Disclosure className="task-workers" defaultOpen={task.workerRuns.some(run => run.blocked || run.failures?.length)}
            summary={<>
              Workers · {task.workerRuns.length}
              {task.workerRuns.some(run => run.blocked || run.failures?.length) && (
                <span> · {l('需关注', 'Needs attention')}</span>
              )}
            </>}>
            {task.workerRuns.map(run => {
              const source = sessions.find(s => s.sessionId === run.worker)
              const status = locale === 'zh' ? {
                pending: '启动中', running: '执行中', waiting_input: '等待输入', waiting_approval: '等待审批',
                completed: '完成', failed: '失败', interrupted: '已中断', uncertain: '待核实'
              }[run.status] : run.status.replaceAll('_', ' ')
              return (
                <div className="task-worker" key={run.worker}>
                  <Button size="sm" variant="ghost" disabled={!source} title={run.latest}
                    onClick={() => onOpenSession('', run.worker)}>
                    <span>{source?.title || run.title}</span>
                  </Button>
                  <small>
                    <span data-blocked={run.blocked}>{run.blocked && '⚠ '}{status}</span>
                    {' · '}{run.count} {l('次派发', run.count === 1 ? 'dispatch' : 'dispatches')}
                  </small>
                  {!!run.failures?.length && (
                    <Disclosure summary={<>{run.failures.length} {l('次失败待核对', 'unresolved failures')}</>}>
                      {run.failures.map(id => <code key={id}>{id}</code>)}
                    </Disclosure>
                  )}
                </div>
              )
            })}
          </Disclosure>
        )}
      </aside>

        {!task.archived && (
            <div className="task-comment">
              <textarea
                rows={1}
                aria-label={l('评论', 'Comment')}
                placeholder={l('添加评论…', 'Add a comment…')}
                value={note}
                onChange={(e) => onNoteChange(e.target.value)}
              />
              <Button
                size="sm"
                variant={note.trim() ? 'primary' : 'ghost'}
                disabled={busy || !note.trim()}
                title={l('评论', 'Comment')}
                aria-label={l('评论', 'Comment')}
                onClick={() => onCommand('comment', { note })}
              >
                <ArrowUpIcon size={15} />
              </Button>
            </div>
          )}
    </article>
    </ResourceContext.Provider>
  )
}
