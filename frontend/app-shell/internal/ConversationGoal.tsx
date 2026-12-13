import { useEffect, useState } from 'react'
import { RPC_METHOD, type TaskContext, type TaskRecord } from '@harbor/contracts'
import { Button, Modal, TaskIcon, useI18n } from '../../design-system/index.js'
import { sharedProtocolClient as client } from '../../protocol-client/index.js'
import { useAgentsStore } from '../../state-agents/index.js'

interface Props {
  session: string
  bot: string
  show: (id: number) => void
}

export function ConversationGoal({ session, bot, show }: Props) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const [unsupported, setUnsupported] = useState(false)
  const [context, setContext] = useState<TaskContext>({})
  const [mode, setMode] = useState<'choose' | 'track'>()
  const [tasks, setTasks] = useState<TaskRecord[]>([])
  const [title, setTitle] = useState('')
  const [note, setNote] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const turns = useAgentsStore((s) => s.bySession[session]?.turns)
  const { task, suggestion } = context
  const progress =
    task?.pending ||
    task?.history.findLast((h) =>
      ['progress', 'stage', 'answer', 'decision', 'execution', 'deliverable', 'submit'].includes(h.action)
    )?.note ||
    task?.stage

  useEffect(() => {
    if (busy) return
    let live = true
    async function read() {
      const result = await client.call<TaskContext>(RPC_METHOD.TASK_CONTEXT, {
        action: 'read',
        session
      })
      if (!live) return
      if (result.ok) {
        setContext(result.value)
        setUnsupported(false)
      } else if (result.error.code === 'NOT_FOUND') {
        setUnsupported(true)
        clearInterval(timer)
      }
    }
    void read()
    const timer = setInterval(() => void read(), 4000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [session, busy])

  async function choose() {
    setMode('choose')
    setError('')
    const result = await client.call<TaskRecord[]>(RPC_METHOD.TASK_LIST,{compact:true})
    if (!result.ok) return setError(result.error.message)
    setTasks(
      result.value.filter(
        (t) =>
          t.bot === bot && !t.archived && !t.schedule && !['done', 'cancelled'].includes(t.status)
      )
    )
  }
  function prepare() {
    setMode('track')
    setTitle(suggestion?.title ?? '')
    setNote(suggestion?.note ?? '')
    setSelected([])
    setError('')
  }
  async function change(action: 'track' | 'link' | 'unlink' | 'dismiss', target?: TaskRecord) {
    if (busy) return
    setBusy(true)
    setError('')
    if (action === 'dismiss') {
      const result = await client.call<TaskContext>(RPC_METHOD.TASK_CONTEXT, { action, session })
      if (result.ok) setContext(result.value)
      else setError(result.error.message)
    } else {
      const result = await client.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, {
        action,
        session,
        id: target?.id,
        version: target?.version,
        fields:
          action === 'track' ? { title: title.trim(), description: note.trim(), bot } : undefined
      })
      if (result.ok) {
        setContext(action === 'unlink' ? {} : { task: result.value })
        setMode(undefined)
      } else setError(result.error.message)
    }
    setBusy(false)
  }
  if (unsupported) return null
  const track = l('转为任务', 'Track goal')
  const manage = l('关联任务', 'Link task')
  return (
    <div className="goal-strip">
      <TaskIcon size={14} aria-hidden />
      {task ? (
        <>
          <button
            className="goal-summary"
            onClick={() => show(task.id)}
            title={progress || task.title}
          >
            <strong>
              #{task.id} {task.title}
            </strong>
            <span>
              {task.status === 'review'
                ? l('待验收', 'Review')
                : task.pending
                  ? l('待确认', 'Needs input')
                  : task.stage}{' '}
              {progress !== task.stage && progress}
            </span>
          </button>
          <Button variant="ghost" size="sm" onClick={choose}>
            {l('切换', 'Switch')}
          </Button>
        </>
      ) : suggestion ? (
        <>
          <span className="goal-summary">
            {l('建议跟踪', 'Suggested')} · {suggestion.title}
          </span>
          <Button size="sm" disabled={busy} onClick={prepare}>
            {track}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void change('dismiss')}>
            {l('暂不', 'Dismiss')}
          </Button>
        </>
      ) : (
        <>
          <Button variant="ghost" size="sm" onClick={prepare}>
            {track}
          </Button>
          <Button variant="ghost" size="sm" onClick={choose}>
            {manage}
          </Button>
        </>
      )}
      {!mode && error && <small role="alert">{error}</small>}
      <Modal
        open={!!mode}
        title={mode === 'track' ? track : manage}
        className="hb-tasks goal-dialog"
        onClose={() => {
          if (!busy) {
            setError('')
            setMode(undefined)
          }
        }}
        footer={
          mode === 'track' ? (
            <Button
              variant="primary"
              disabled={busy || !title.trim()}
              onClick={() => void change('track')}
            >
              {l('确认跟踪', 'Confirm tracking')}
            </Button>
          ) : undefined
        }
      >
        <small>
          {l(
            '仅关联当前会话，允许负责人记录相关进展。不会重新派发或启动工作。',
            'Link this conversation and authorize relevant updates. No work will be dispatched.'
          )}
        </small>
        {error && <div role="alert">{error}</div>}
        {mode === 'choose' ? (
          <>
            {tasks.map((t) => (
              <Button
                key={t.id}
                variant="ghost"
                disabled={busy || t.id === task?.id}
                onClick={() => void change('link', t)}
              >
                #{t.id} {t.title}
              </Button>
            ))}
            {!tasks.length && (
              <small>{l('此 Bot 暂无可关联的任务', 'No available tasks for this Bot')}</small>
            )}
            {task && (
              <Button disabled={busy} onClick={() => void change('unlink', task)}>
                {l('解除关联', 'Unlink')}
              </Button>
            )}
            <Button disabled={busy} onClick={prepare}>
              {track}
            </Button>
          </>
        ) : (
          <>
            <label>
              {l('目标', 'Goal')}
              <input maxLength={160} value={title} onChange={(e) => setTitle(e.target.value)} />
            </label>
            <label>
              {l('讨论、调研和决策', 'Research and decisions')}
              <textarea
                rows={6}
                maxLength={16000}
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
            </label>
            <small>
              {l(
                '从已加载的对话中加入相关内容，可在上方编辑。',
                'Add relevant turns from loaded history and edit above.'
              )}
            </small>
            {turns?.map((turn) => {
              const text = [
                turn.userPrompt,
                ...turn.messages.filter((m) => m.role === 'assistant').map((m) => m.text)
              ]
                .filter(Boolean)
                .join('\n')
              if (!text) return null
              return (
                <Button
                  key={turn.turnId}
                  variant="ghost"
                  disabled={selected.includes(turn.turnId)}
                  onClick={() => {
                    const next = [note, text].filter(Boolean).join('\n\n')
                    if (next.length > 16000)
                      return setError(
                        l('超过 16000 字，请手动摘录相关内容', 'Too long. Paste a shorter excerpt.')
                      )
                    setError('')
                    setNote(next)
                    setSelected([...selected, turn.turnId])
                  }}
                >
                  {selected.includes(turn.turnId) ? '✓' : '+'} {text.slice(0, 100)}
                </Button>
              )
            })}
            <Button variant="ghost" onClick={choose}>
              {l('改为关联已有任务', 'Link existing task')}
            </Button>
          </>
        )}
      </Modal>
    </div>
  )
}
