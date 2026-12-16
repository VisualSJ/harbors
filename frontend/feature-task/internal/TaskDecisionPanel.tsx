import { useEffect } from 'react'
import { pendingDecisions, type TaskRecord } from '@harbor/contracts'
import { MarkdownContent } from '../../markdown-renderer/index.js'
import { useReleaseState } from '../../plugin-api/index.js'
import { Banner, Button, ChevronRightIcon, useI18n } from '../../design-system/index.js'
import { formatTaskDate, hasOpenRun } from './task-view.js'

export interface TaskDecisionPanelProps {
  task: TaskRecord
  owner: string
  busy: boolean
  error?: string
  openSession: (bot: string, id: string) => void
  ask: (text: string) => void
  confirm: (note: string, selections: (number | string)[], verdict?: "approve" | "revise", replaceChoices?: true) => void
}

export function TaskDecisionPanel({
  task,
  owner,
  busy,
  error,
  openSession,
  ask,
  confirm
}: TaskDecisionPanelProps) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const question = task.history.findLast((h) => h.action === 'question')
  const session = question?.session
  const open = pendingDecisions(task)
  const choices = open.flatMap((d) => d.choice ? [{ ...d.choice, id: d.id }] : [])
  const key = session + ':' + task.id + ':' + open.map(d => d.id + '@' + d.revision).join(',')
  const [note, setNote] = useReleaseState('note:' + key + ':' + task.version, '')
  const [selected, setSelected] = useReleaseState('choices:' + key, choices.map(() => -1))
  const [custom, setCustom] = useReleaseState('other:' + key, choices.map(() => ''))
  const answers = choices.map((choice, i) =>
    selected[i] === choice.options.length ? custom[i]?.trim() ?? '' : selected[i] ?? -1
  )
  const incomplete = answers.some(answer => answer === -1 || answer === '')
  const [replace, setReplace] = useReleaseState('replace:' + key, false)
  const processing = task.phase === 'processing' || task.signal === 'working'
  useEffect(() => {
    if (processing) setNote('')
  }, [processing, setNote])
  const sent = task.history.findLast(h => h.action === 'processing')

  const linked = !!session && !!task.linked?.includes(session)
  const ready =
    !task.runs.at(-1)?.uncertain && !hasOpenRun(task) &&
    (task.phase === 'discussing' || (task.status === 'needs_me' &&
      (task.attention === 'decision' || task.attention === 'failed')))

  if (processing) return (
    <section className="task-decision task-decision--processing" role="status">
      <div className="task-bar">
        <strong>{owner} {l('正在处理你的回复', 'is processing your reply')}</strong>
        {sent && <small>{formatTaskDate(sent.time, locale)}</small>}
        {session && (
          <Button variant="ghost" size="sm" onClick={() => openSession(task.bot, session)}>
            {l('查看原对话', 'Open conversation')} <ChevronRightIcon size={13} />
          </Button>
        )}
      </div>
      {task.processingReply && <blockquote>{task.processingReply}</blockquote>}
      {error && <Banner variant="danger">{error}</Banner>}
    </section>
  )

  return (
    <section className="task-decision" tabIndex={-1}>
      <div className="task-bar">
        <strong>
          {owner} · {task.checkpoint ? task.stage
            : task.discussion ? l('讨论中', 'Discussing') : l('需要你做决策', 'Needs your decision')}
        </strong>
        {question && <small>{formatTaskDate(question.time, locale)}</small>}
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
      {!task.checkpoint && choices.length > 0 && (
        <label>
          <input type="checkbox" checked={replace} onChange={e => setReplace(e.target.checked)} />
          {l('用新方案替换全部剩余选项', 'Replace all remaining choices with a new plan')}
        </label>
      )}
      {!replace && choices.map((choice, index) => (
        <fieldset key={index}>
          <legend>
            {choice.id} · {choice.question}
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
              <span>{option}</span>
              {n === 0 && !/推荐|recommended/i.test(option) && <small>{l('推荐', 'Recommended')}</small>}
            </label>
          ))}
          <label>
            <input
              type="radio"
              name={'choice-' + index}
              checked={selected[index] === choice.options.length}
              onChange={() => setSelected(previous => previous.map((v, i) => i === index ? choice.options.length : v))}
            />
            {l('其他', 'Other')}
          </label>
          {selected[index] === choice.options.length && (
            <textarea
              rows={2}
              value={custom[index] ?? ''}
              aria-label={choice.id + l(' 的其他回答', ' other answer')}
              placeholder={l('填写这道题的答案', 'Enter your answer to this question')}
              maxLength={4000}
              onChange={e => {
                const value = e.target.value
                setCustom(previous => previous.map((v, i) => i === index ? value : v))
              }}
            />
          )}
          {choice.reason && <small>{choice.reason}</small>}
        </fieldset>
      ))}
      <textarea
        rows={2}
        value={note}
        maxLength={4000}
        aria-label={task.checkpoint ? l('方案决定', 'Decision') : l('追问或补充说明', 'Question or additional notes')}
        placeholder={
          task.checkpoint ? l('需要调整时，请填写修改意见', 'Describe requested changes')
          : replace ? l('完整写下确认采用的新方案…', 'Describe the complete replacement plan…')
          : choices.length
            ? l('写下追问，或为确认的方案补充说明（可选）', 'Ask a question or add a note to your decision')
            : l('写下你的决定或追问…', 'Enter your decision or question…')
        }
        onChange={(e) => setNote(e.target.value)}
      />
      {error && <Banner variant="danger">{error}</Banner>}
      <div className="task-bar">
        <small>
          {!linked
            ? l('请先关联原提问会话', 'Reconnect the original conversation')
            : !ready
              ? l('请等待原会话结束当前轮次或处理审批', 'Finish the current turn or approval first')
              : !task.checkpoint
                ? l('继续讨论只发送上面的文字，保留待决事项。', 'Discuss sends only the note and keeps decisions open.')
                : l(
                  owner + ' 将在原会话继续，不代表验收或合入。',
                  owner + ' will continue in the same chat. No acceptance or merge.'
                )}
        </small>
        {!task.checkpoint && (
          <Button size="sm" disabled={busy || !linked || !ready || !note.trim()}
            onClick={() => ask(note.trim())}>
            {l('继续讨论', 'Discuss')}
          </Button>
        )}
        {task.checkpoint && (
          <Button size="sm" disabled={busy || !linked || !ready || !note.trim()}
            onClick={() => confirm(note.trim(), [], 'revise')}>
            {l('提出修改意见', 'Request changes')}
          </Button>
        )}
        <Button
          size="sm"
          variant="primary"
          disabled={busy || !linked || !ready || (replace ? !note.trim() : incomplete || (!task.checkpoint && !choices.length && !note.trim()))}
          onClick={() => replace ? confirm(note.trim(), [], undefined, true) : confirm(note.trim(), answers, task.checkpoint ? 'approve' : undefined)}
        >
          {replace ? l('确认新方案并继续', 'Confirm new plan & continue') : task.checkpoint ? l('通过并继续', 'Approve & continue') : l('确认方案并继续', 'Confirm & continue')}
        </Button>
      </div>
    </section>
  )
}
