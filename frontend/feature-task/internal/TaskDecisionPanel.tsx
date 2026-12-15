import { pendingDecisions, type TaskRecord } from '@harbor/contracts'
import { MarkdownContent } from '../../markdown-renderer/index.js'
import { useReleaseState } from '../../plugin-api/index.js'
import { Button, ChevronRightIcon, useI18n } from '../../design-system/index.js'
import { formatTaskDate, hasOpenRun } from './task-view.js'

export interface TaskDecisionPanelProps {
  task: TaskRecord
  owner: string
  busy: boolean
  error?: string
  openSession: (bot: string, id: string) => void
  confirm: (note: string, selections: number[], verdict?: "approve" | "revise") => void
}

export function TaskDecisionPanel({
  task,
  owner,
  busy,
  error,
  openSession,
  confirm
}: TaskDecisionPanelProps) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const question = task.history.findLast((h) => h.action === 'question')
  const session = question?.session
  const open = pendingDecisions(task)
  const choices = open.flatMap((d) => d.choice ?? [])
  const [note, setNote] = useReleaseState('note:' + task.id + ':' + task.version, '')
  const [selected, setSelected] = useReleaseState(
    'choices:' + task.id + ':' + task.version,
    choices.map(() => -1)
  )
  const linked = !!session && !!task.linked?.includes(session)
  const ready =
    !hasOpenRun(task) &&
    (task.phase === 'discussing' || (task.status === 'needs_me' &&
      (task.attention === 'decision' || task.attention === 'failed')))

  return (
    <section className="task-decision" tabIndex={-1}>
      <div className="task-bar">
        <strong>
          {owner} · {task.checkpoint ? task.stage : task.phase === 'processing' ? l('处理中', 'Processing')
            : task.discussion ? l('讨论中', 'Discussing') : l('需要你做决策', 'Needs your decision')}
        </strong>
        {question && <small>{formatTaskDate(question.time)}</small>}
        {session && (
          <Button variant="ghost" size="sm" onClick={() => openSession(task.bot, session)}>
            {l('查看原对话', 'Open conversation')} <ChevronRightIcon size={13} />
          </Button>
        )}
      </div>
      {task.checkpoint ? (
        <MarkdownContent content={task.pending ?? ''} loadImages={false} />
      ) : (
        <p>{choices.length && task.pending !== question?.note
          ? l('剩余待决事项', 'Remaining decisions')
          : (task.pending ?? task.discussion)}</p>
      )}
      {!task.checkpoint && <small>
        {open.map(d => d.id + '@' + d.revision).join(' · ')} · {l(
          '也可在原会话逐行回复「D1 确认 选项原文」或「D1 授权跳过 原因」。追问不会确认。全部确认后，本轮结束时自动继续。',
          'In chat use “D1 确认 exact answer” or “D1 授权跳过 reason” on separate lines. Questions keep decisions open. Work resumes after the final confirmation turn.'
        )}
      </small>}
      {choices.map((choice, index) => (
        <fieldset key={index}>
          <legend>
            {open[index]?.id} · {choice.question}
          </legend>
          {choice.options.map((option, n) => (
            <label key={n}>
              <input
                type="radio"
                name={'choice-' + index}
                checked={selected[index] === n}
                onChange={() =>
                  setSelected((previous) => previous.map((v, i) => (i === index ? n : v)))
                }
              />
              {option}
              {n === 0 && <small>{l('推荐', 'Recommended')}</small>}
            </label>
          ))}
          {choice.reason && <small>{choice.reason}</small>}
        </fieldset>
      ))}
      <textarea
        rows={2}
        value={note}
        maxLength={4000}
        aria-label={l('方案决定', 'Decision')}
        placeholder={
          task.checkpoint ? l('需要调整时，请填写修改意见', 'Describe requested changes')
          : choices.length
            ? l('补充要求（可选）', 'Additional requirements (optional)')
            : l('写下你的决定或调整要求…', 'Enter your decision or adjustments…')
        }
        onChange={(e) => setNote(e.target.value)}
      />
      {error && <p role="alert">{error}</p>}
      <div className="task-bar">
        <small>
          {!linked
            ? l('请先关联原提问会话', 'Reconnect the original conversation')
            : !ready
              ? l('请等待原会话结束当前轮次或处理审批', 'Finish the current turn or approval first')
              : l(
                  owner + ' 将在原会话继续，不代表验收或合入。',
                  owner + ' will continue in the same chat. No acceptance or merge.'
                )}
        </small>
        {task.checkpoint && (
          <Button size="sm" disabled={busy || !linked || !ready || !note.trim()}
            onClick={() => confirm(note.trim(), [], 'revise')}>
            {l('提出修改意见', 'Request changes')}
          </Button>
        )}
        <Button
          size="sm"
          variant="primary"
          disabled={busy || !linked || !ready || selected.some(n => n < 0) || (!task.checkpoint && !choices.length && !note.trim())}
          onClick={() => confirm(note.trim(), selected, task.checkpoint ? 'approve' : undefined)}
        >
          {task.checkpoint ? l('通过并继续', 'Approve & continue') : l('确认方案并继续', 'Confirm & continue')}
        </Button>
      </div>
    </section>
  )
}
