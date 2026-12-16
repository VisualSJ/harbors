import { lazy, Suspense, useState } from 'react'
import { hostKey, resourceHost, taskOperation } from '@harbor/contracts'
import type {
  BotRecord,
  SessionRecord,
  TaskCommand,
  TaskRecord,
  WorkspaceInfo
} from '@harbor/contracts'
import {
  Banner, ArrowUpIcon,
  ConfirmDialog, Disclosure, Modal, Textarea,
  BotIcon,
  Button,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  ClockIcon,
  FolderIcon,
  PlusIcon,
  ShieldAlertIcon,
  useI18n
} from '../../design-system/index.js'
import { useResources } from '../../state-resources/index.js'
import { MarkdownContent, ResourceContext } from '../../markdown-renderer/index.js'
import { TaskStatusBadge } from './TaskBoard.js'
import { TaskDecisionPanel } from './TaskDecisionPanel.js'
import type { TaskDraft } from './TaskFormModal.js'
import { canAssignTask, canEditTask, formatTaskDate, recurringRuleId, statusLabel, taskMarkdown } from './task-view.js'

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
  onEditTask: (draft: TaskDraft) => void
  onOpenSchedule: () => void
  onOpenSession: (bot: string, id: string) => void
  onResolveWorker?: (worker: string, dispatch: string) => void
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
  onEditTask,
  onOpenSchedule,
  onOpenSession,
  onResolveWorker,
  onCommand
}: TaskDetailProps) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)

  const resources = useResources({host:task.host ?? resourceHost(task.bot),taskId:task.id})
  const person = (t: TaskRecord) =>
    bots.find((b) => b.botId === t.bot)?.name || t.bot || l('人工处理', 'Manual')

  const children = rows.filter((t) => t.parent === task.id)
  const currentStep = task.steps?.findIndex(s => s.title === task.stage) ?? -1
  const lastRun = task.runs.at(-1)
  const chatSession = lastRun?.session ?? task.linked?.at(-1)
  const chatBot = lastRun?.bot ?? task.bot
  const canEdit = canEditTask(task)
  const manual = !task.bot && canEdit && task.status !== 'cancelled'
  const canSchedule =
    !recurringRuleId(task) && canEdit &&
    !(task.status === 'in_progress' && task.phase === 'tracking') &&
    !!task.bot &&
    !task.parent &&
    !children.length

  const dependencies = rows.filter(r => (r.parent === task.id || task.depends.includes(r.id)) && r.status !== 'done')
  const ownerKind = sessions.find(s => s.sessionId === chatSession)?.agentKind ?? bots.find(b => b.botId === task.bot)?.agentKind
  const request = task.signal === 'approval' || task.signal === 'input'
  const isNeedsMe = (request || task.status === 'needs_me') && !task.archived
  const isReview = !request && isNeedsMe && task.attention === 'review'
  const isDecision = !request && (isNeedsMe && task.attention === 'decision') || (!!task.discussion && !task.archived && !isNeedsMe)
  const isApproval = request || (isNeedsMe && task.attention === 'approval')
  const [interrupt, setInterrupt] = useState<string>()
  const [outcomeId, setOutcomeId] = useState<string>()
  const [outcome, setOutcome] = useState('')
  const uncertainWorker = task.workerRuns?.find(run => run.status === 'uncertain')
  const blocked = task.signal === 'blocked' || task.signal === 'checkWorker'
  const failures = task.workerRuns?.flatMap(run => (run.failureInfo ?? []).map(f => ({ ...f, worker: run.worker, title: run.title }))) ?? []
  const failure = failures.find(f => f.id === outcomeId)
  const isFailed = !request && isNeedsMe && task.attention === 'failed'
  const showDecisionPanel = (isDecision || isFailed) && !!(task.pending || task.discussion)

  const hasPastOrDoneReview =
    !isReview &&
    (!!task.delivery ||
      (task.status === 'done' && !!lastRun?.session) ||
      task.history.some((h) => h.deliveryVersion))

  const pendingQuestion = showDecisionPanel
    ? task.history.findLast((h) => h.action === 'question')
    : undefined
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
    take: l('开始自己处理', 'started working'),
    complete: l('标记完成', 'marked complete'),
    track: l('从讨论转为任务', 'tracked the conversation'),
    link: l('关联了会话', 'linked a conversation'),
    unlink: l('解除了关联', 'unlinked a conversation'),
    create: l('创建了任务', 'created the task'),
    edit: l('修改了任务', 'edited the task'),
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

  const actionButton = (
    key: TaskCommand['action'],
    label: string,
    primary = false,
    needsNote = false
  ) => (
    <Button
      size="sm"
      variant={primary ? 'primary' : 'secondary'}
      disabled={busy || (needsNote && !note.trim()) ||
        (orchestrationPaused && ['start', 'workflow', 'resume', 'ask', 'answer'].includes(key))}
      onClick={() => onCommand(key, needsNote ? { note } : {})}
    >
      {label}
    </Button>
  )

  return (
    <ResourceContext.Provider value={resources}>
    {active && !readOnly && !busy && uncertainWorker && interrupt === uncertainWorker.latest && onResolveWorker && (
      <ConfirmDialog title={l('核对 Worker', 'Check Worker')}
        confirmLabel={l('标记中断', 'Mark interrupted')}
        onClose={() => setInterrupt(undefined)}
        onConfirm={() => onResolveWorker(uncertainWorker.worker, uncertainWorker.latest)}>
        {l('已核对原 Worker 停止且没有未完成的操作？将记录为中断，不会重新派发。',
          'Verified the Worker has stopped? Record interruption without replaying it.')}
      </ConfirmDialog>
    )}
    {active && !readOnly && failure && chatSession && (
      <Modal open size="sm" title={l('记录处理结论', 'Record outcome')}
        subtitle={failure.title}
        onClose={() => setOutcomeId(undefined)}
        onSubmit={event => {
          event.preventDefault()
          if (busy || !outcome.trim()) return
          onCommand('update', { event: 'execution', session: chatSession, worker: failure.worker, dispatch: failure.id, note: outcome.trim() })
          setOutcomeId(undefined)
        }}
        footer={<Button type="submit" variant="primary" disabled={busy || !outcome.trim()}>
          {l('记录处理结论', 'Record outcome')}
        </Button>}>
        <label>{l('已核实结果且无需重试时，请填写处理结论。', 'If no retry is needed, record the verified outcome.')}
          <Textarea required rows={4} value={outcome} onChange={event => setOutcome(event.target.value)} />
        </label>
      </Modal>
    )}
    <article key={task.id} className="task-detail" inert={readOnly}>
      <div className="task-heading">
        <h2>{task.title}</h2>
        {task.bot && orchestrationPaused && <span role="status">
          {l('此主机已停用编排，仍可手动管理任务。', 'Orchestration is disabled on this host. Manual task management is available.')}
        </span>}
        {canEdit && !task.bot && task.status === 'todo' && actionButton('take', l('领取任务', 'Take task'), true)}
        {canEdit && !task.bot && task.status !== 'cancelled' && actionButton('complete', l('直接完成', 'Mark done'))}
        {task.status === 'in_progress' && !isDecision && !request && chatSession && (
          <Button size="sm" onClick={() => onOpenSession(chatBot, chatSession)}>
            {l('查看会话', 'Open conversation')}
          </Button>
        )}
        {canEdit && task.status === 'cancelled' && !!task.bot && !recurringRuleId(task) &&
          actionButton(children.length ? 'workflow' : 'start', l('重新启动', 'Restart'))}
        {canAssignTask(task) &&
          (children.length
            ? actionButton('workflow', l('启动任务组', 'Start workflow'), true)
            : actionButton('start', l('交给 Bot', 'Start'), true))}
      </div>
      <aside className="task-fields">
        <dl>
          <dt>{l('状态', 'Status')}</dt>
          <dd>
            <TaskStatusBadge task={task} />
            {task.archived && <small>{l('已归档', 'Archived')}</small>}
          </dd>
          {task.stage && !task.steps && (
            <>
              <dt>{l('阶段', 'Stage')}</dt>
              <dd>{task.stage}</dd>
            </>
          )}
          <dt>{l('优先级', 'Priority')}</dt>
          <dd>P{task.priority}</dd>
          <dt>{l('负责人', 'Owner')}</dt>
          <dd>{task.history.some(h => h.action === 'take' && h.author === 'user')
            ? l('已人工领取', 'Claimed manually') : l('未分配', 'Unassigned')}</dd>
          <dt>{l('执行方式', 'Execution mode')}</dt>
          <dd>
            {task.bot && <BotIcon size={14} />}
            {person(task)}
          </dd>
          <dt>{l('项目', 'Project')}</dt>
          <dd>
            <FolderIcon size={14} />
            {projects.find((p) => p.workspaceId === task.project)?.name ?? l('无项目', 'None')}
          </dd>
          <dt>{l('截止时间', 'Due')}</dt>
          <dd>{task.due ? formatTaskDate(task.due, locale) : '—'}</dd>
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
          {!!task.tags.length && (
            <>
              <dt>{l('标签', 'Tags')}</dt>
              <dd>{task.tags.join(' · ')}</dd>
            </>
          )}
        </dl>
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

      <div className="task-writing">
        {(blocked || (uncertainWorker && !request && !task.archived && task.status !== 'done' && task.status !== 'cancelled')) && (
          <section className="task-needs-banner" data-attention="interrupted">
            <strong>{uncertainWorker ? l('先核对 Worker 是否已停止', 'Check the Worker first')
              : failures.length ? l('需要核对 Worker 结果', 'Review Worker failures')
              : l('本轮已结束，尚未提交验收', 'Turn ended without a delivery')}</strong>
            {uncertainWorker ? (
              <div className="task-bar">
                <Button size="sm" disabled={busy} onClick={() => onOpenSession('', uncertainWorker.worker)}>
                  {l('查看 Worker', 'View Worker')}
                </Button>
                {onResolveWorker && <Button size="sm" disabled={busy}
                  onClick={() => setInterrupt(uncertainWorker.latest)}>
                  {l('已核实停止，标记中断', 'Verified stopped · mark interrupted')}
                </Button>}
              </div>
            ) : (
              <>
                {failures.map(f => <div key={f.id}>
                  <strong>{f.title} · {f.notStarted ? l('未启动', 'Not started') : l('执行失败', 'Failed')}</strong>
                  <p>{f.reason}</p>
                  <div className="task-bar">
                    {sessions.some(s => s.sessionId === f.worker) &&
                      <Button size="sm" onClick={() => onOpenSession('', f.worker)}>{l('查看 Worker', 'View Worker')}</Button>}
                    {chatSession && <Button size="sm" disabled={busy} onClick={() => {
                      setOutcome('')
                      setOutcomeId(f.id)
                    }}>{l('记录处理结论', 'Record outcome')}</Button>}
                  </div>
                </div>)}
                <p>{l('当前没有任务在执行。可先查看进展，再让 Bot 核对并继续。', 'No active work. Check progress before continuing.')}</p>
                <div className="task-bar">
                  {canEdit && chatSession && task.linked?.includes(chatSession) && (
                    <Button variant="primary" size="sm" disabled={busy}
                      onClick={() => onCommand('start', failures.length ? {
                        note: '核对失败派发，按需重试未完成的部分，逐项记录处理结论。' + failures.map(f => f.id).join(', ')
                      } : {})}>
                      {failures.length ? l('让 Bot 核对并重试', 'Check and retry with Bot') : l('在原会话继续', 'Continue in chat')}
                    </Button>
                  )}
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
            {isDecision && (
              <TaskDecisionPanel
                key={
                  task.id +
                  '-' +
                  JSON.stringify(
                    task.openDecisions ?? (pendingQuestion ? task.history.indexOf(pendingQuestion) : 0)
                  )
                }
                task={task}
                owner={person(task)}
                busy={busy}
                error={error}
                openSession={onOpenSession}
                ask={(text) => onCommand('ask', { note: text })}
                confirm={(decisionNote, selections, verdict, replaceChoices) =>
                  onCommand('answer', { note: decisionNote, selections, verdict, replaceChoices })
                }
              />
            )}

            {isReview && (
              <div className="task-needs-banner__review">
                <div className="task-needs-banner__head">
                  <strong>{l('交付已提交 · 待你验收', 'Delivery submitted · Ready for review')}</strong>
                  {chatSession && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => onOpenSession(chatBot, chatSession)}
                    >
                      {l('查看原对话', 'Open conversation')} <ChevronRightIcon size={13} />
                    </Button>
                  )}
                </div>
                {error && <Banner variant="danger">{error}</Banner>}
                <Suspense fallback={null}>
                  <TaskReview
                    key={task.id + '-' + task.version}
                    task={task}
                    active={active}
                    busy={busy}
                    approve={(merge, commit) =>
                      onCommand(merge ? 'acceptMerge' : 'accept', { commit })
                    }
                    reject={(reason) => onCommand('reject', { note: reason })}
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
                    {!uncertainWorker && (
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
                {showDecisionPanel && (
                  <TaskDecisionPanel
                    key={task.id + '-retry-' + task.version}
                    task={task}
                    owner={person(task)}
                    busy={busy}
                    error={error}
                    openSession={onOpenSession}
                    ask={(text) => onCommand('ask', { note: text })}
                    confirm={(decisionNote, selections, verdict, replaceChoices) =>
                      onCommand('answer', { note: decisionNote, selections, verdict, replaceChoices })
                    }
                  />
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

        {task.waitReason && <p role="status">{task.waitReason}</p>}
        {task.continuation?.reason === 'recovery' && (
          <p role="status">{l('正在恢复执行，Bot 将在原会话核对进度后继续。', 'Recovering execution. The Bot will check progress in the original conversation before continuing.')}</p>
        )}
        {task.continuation?.reason === 'reject' && <p>{l('修改要求', 'Requested changes')} · {task.history.findLast(h => h.action === 'reject')?.note}</p>}
        {task.phase === 'queued' && dependencies.length > 0 && <section>
          <strong>{l('等待前置任务', 'Waiting for dependencies')}</strong>
          {dependencies.map(d => <Button key={d.id} variant="ghost" size="sm" onClick={() => onViewTask(d.id)}>
            #{d.id} {d.title} · {d.archived ? l('已归档', 'Archived') : statusLabel(d, locale)}
          </Button>)}
        </section>}
        {error && !isDecision && !isReview && !showDecisionPanel && <Banner variant="danger">{error}</Banner>}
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
                        : current ? (task.checkpoint ? l('待审核', 'Review') : statusLabel(task, locale))
                        : !done && step.review ? l('需确认', 'Review required') : ''}
                    </small>
                  </li>
                )
              })}
            </ol>
          </section>
        )}
        {task.source && <small>{task.source}</small>}
        {issue ? (
          <a className="task-issue" href={issue[0]} target="_blank" rel="noreferrer">
            ↗ Meego · #{issue[1]}
          </a>
        ) : task.description && <MarkdownContent content={taskMarkdown(task.description)} loadImages={false} />}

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
              approve={(merge, commit) => onCommand(merge ? 'acceptMerge' : 'accept', { commit })}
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
          {task.parent && (
            <Button variant="ghost" size="sm" onClick={() => onViewTask(task.parent!)}>
              {l('父任务', 'Parent')} #{task.parent}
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
                {l('依赖', 'Requires')} #{id} {dependency && statusLabel(dependency, locale)}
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
            </Button>
          ))}
          {canEdit && !recurringRuleId(task) && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => onEditTask({ parent: task.id, project: task.project, bot: task.bot })}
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
            <h3>{l('操作历史', 'Activity')}</h3>
            {activity.slice(0, 5)}
            {activity.length > 5 && (
              <Disclosure summary={<>{l('更早的操作', 'Earlier activity')} · {activity.length - 5}</>}>
                {activity.slice(5)}
              </Disclosure>
            )}
          </section>
        )}

        {!task.archived && (
          <div className="task-comment">
            {manual && <small className="task-manual-hint">
              {l('需要验收时，请写明交付内容和核对方法。直接完成会跳过验收。',
                'For review, describe the result and how to verify it. Mark done skips review.')}
            </small>}
            <textarea
              rows={1}
              aria-label={l('备注', 'Note')}
              placeholder={manual ? l('交付说明或评论…', 'Delivery summary or comment…') : l('添加评论…', 'Add a comment…')}
              value={note}
              onChange={(e) => onNoteChange(e.target.value)}
            />
            {canEdit && actionButton('submit', l('提交验收', 'Submit for review'), manual, true)}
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
      </div>
    </article>
    </ResourceContext.Provider>
  )
}
