import { useState } from 'react'
import type { RequestParams, SessionInteraction } from '@harbor/contracts'
import { Badge, Button, useI18n } from '../../design-system/index.js'
import { respondToInteraction } from '../../state-agents/index.js'

type Reply = RequestParams<'session.respond'>

export function InteractionCard({ card, sessionId, disabled }: {
  card: SessionInteraction
  sessionId: string
  disabled: boolean
}) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => locale === 'zh' ? zh : en
  const [collapsed, collapse] = useState(false)
  const [note, setNote] = useState('')
  const [selected, setSelected] = useState<number[]>([])
  const [custom, setCustom] = useState<string[]>([])
  const [accepting, setAccepting] = useState(false)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const busy = sending || disabled || !!card.busy
  const review = card.kind === 'review'
  const choices = card.choices ?? []
  const selections = choices.map((_, i) => selected[i] === -1 ? custom[i]?.trim() : selected[i])
  const incomplete = selections.some(value => value === undefined || value === '') ||
    (!choices.length && !review && !card.checkpoint && !note.trim())
  async function respond(action: Reply['action']) {
    if (busy) return
    setAccepting(false)
    setError('')
    setSending(true)
    try {
      const reply = await respondToInteraction({
        sessionId, requestId: card.id, action, note: note.trim(),
        selections: action === 'confirm' && selections.length ? selections as (number|string)[] : undefined
      })
      if (!reply.ok) setError(reply.error.message)
      else setNote('')
    } catch {
      setError(l('请刷新会话核对处理结果', 'Refresh the conversation to verify the outcome.'))
    } finally { setSending(false) }
  }
  return (
    <section className="hb-chat__approval-card hb-interaction" aria-label={l('会话请求', 'Conversation request')}>
      <div className="hb-chat__approval-header">
        <div className="hb-chat__approval-heading">
          <Badge variant="warning">{review ? l('待验收', 'Review') : l('待确认', 'Confirmation')}</Badge>
          {card.version && <small>V{card.version}</small>}
          {collapsed && <strong className="hb-chat__approval-title">{card.text}</strong>}
        </div>
        <Button size="sm" variant="ghost" aria-expanded={!collapsed} onClick={() => collapse(!collapsed)}>
          {collapsed ? l('展开', 'Expand') : l('稍后处理', 'Later')}
        </Button>
      </div>
      {!collapsed && <>
        <div className="hb-interaction__body">
          <div>{card.text}</div>
          {card.commit && <code>{card.commit}</code>}
          {choices.map((item, i) => (
            <fieldset key={i} disabled={busy}>
              <legend>{item.question}</legend>
              {item.reason && <small>{item.reason}</small>}
              {[...item.options, l('自定义', 'Custom')].map((label, j) => {
                const value = j === item.options.length ? -1 : j
                return <label key={j}>
                  <input type="radio" name={sessionId + card.id + '-' + i} checked={selected[i] === value}
                    onChange={() => { const next = [...selected]; next[i] = value; setSelected(next) }} />
                  {label}
                </label>
              })}
              {selected[i] === -1 && <input type="text" aria-label={item.question} maxLength={4000}
                value={custom[i] ?? ''} onChange={event => {
                  const next = [...custom]
                  next[i] = event.target.value
                  setCustom(next)
                }} />}
            </fieldset>
          ))}
        </div>
        <textarea rows={2} maxLength={4000} disabled={sending} value={note}
          aria-label={l('回答或意见', 'Answer or feedback')}
          placeholder={review || card.checkpoint ? l('打回时请填写修改意见', 'Feedback required for changes')
            : l('填写回答，或输入想继续讨论的问题', 'Answer or ask a follow-up')}
          onChange={e => setNote(e.target.value)} onKeyDown={e => e.stopPropagation()} />
        {error && <small role="alert">{error}</small>}
        {accepting && <small>{l('确认验收通过？此操作不会合入代码。', 'Accept this delivery? No code will be merged.')}</small>}
        <div className="hb-chat__approval-actions">
          {accepting ? <Button size="sm" variant="ghost" onClick={() => setAccepting(false)}>
            {l('取消', 'Cancel')}
          </Button> : (
          <Button size="sm" variant="ghost" disabled={busy || !note.trim()}
            onClick={() => void respond(review || card.checkpoint ? 'reject' : 'discuss')}>
            {review ? l('打回修改', 'Request changes') : card.checkpoint ? l('提出修改意见', 'Request changes') : l('继续讨论', 'Discuss')}
          </Button>)}
          <Button size="sm" variant="primary" disabled={busy || incomplete || card.missingDelivery}
            onClick={() => review && !accepting ? setAccepting(true) : void respond(review ? 'accept' : 'confirm')}>
            {accepting ? l('确认通过', 'Confirm acceptance') : review ? l('验收通过', 'Accept')
              : card.checkpoint ? l('通过并继续', 'Approve and continue') : l('确认并继续', 'Confirm and continue')}
          </Button>
        </div>
      </>}
    </section>
  )
}
