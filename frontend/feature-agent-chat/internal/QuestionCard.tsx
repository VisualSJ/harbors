import type { AgentQuestionCard } from '@harbor/contracts'
import { useId, useState } from 'react'
import { useT } from '../../design-system/index.js'
import { useAgentsStore } from '../../state-agents/index.js'

interface Draft {
  readonly selected: readonly string[]
  readonly custom: string
}

export function QuestionCard({ card, sessionId, turnId, enabled, answered }: {
  readonly card: AgentQuestionCard
  readonly sessionId: string
  readonly turnId: string
  readonly enabled: boolean
  readonly answered?: string
}) {
  const t = useT()
  const group = useId()
  const [drafts, setDrafts] = useState<Record<number, Draft>>({})
  const [sending, setSending] = useState(false)
  const [sent, setSent] = useState('')
  const [error, setError] = useState(false)
  const result = answered || sent
  const { delivery, requestId, questions } = card
  const answers = questions.map((_, i) => {
    const draft = drafts[i]
    return draft ? [...draft.selected, draft.custom.trim()].filter(Boolean) : []
  })
  const ready = enabled && !sending && answers.every(row => row.length > 0)
  const submit = async () => {
    if (!ready) return
    const text = answers.map((row, i) =>
      delivery === 'async' ? questions[i]!.question + '\n' + row.join(', ') : row.join(', ')
    ).join('\n')
    setSending(true)
    setError(false)
    try {
      const ok = await useAgentsStore.getState().sendTurn(sessionId, text, {
        questionReply: { requestId, turnId, delivery, answers }
      })
      if (ok) setSent(text)
      else setError(true)
    } catch {
      setError(true)
    } finally {
      setSending(false)
    }
  }
  if (result || (!enabled && !sending && !error && !Object.keys(drafts).length)) {
    return (
      <details className="hb-question">
        <summary>{result ? t('chat.question.answered') + ' · ' : ''}{questions[0]?.question}{questions.length > 1 && ' +' + (questions.length - 1)}</summary>
        {questions.map((q, i) => <div key={i}><strong>{q.question}</strong>
          {q.options?.map((option, j) => <div key={j}>{option.label}{option.description && ' — ' + option.description}</div>)}</div>)}
        {result && <div className="hb-question__result">{result}</div>}
      </details>
    )
  }
  return (
    <div className="hb-question">
      {questions.map((q, i) => {
        const draft = drafts[i] ?? { selected: [], custom: '' }
        const change = (next: Draft) => setDrafts(prev => ({ ...prev, [i]: next }))
        const title = group + '-' + i
        return (
          <fieldset key={i} disabled={!enabled || sending}>
            <legend id={title}>
              {questions.length > 1 && (i + 1) + '. '}
              {q.header && q.header + ' · '}{q.question}
              {q.multiSelect && <small> · {t('chat.question.multiple')}</small>}
            </legend>
            {q.options?.map(({ label, description }, j) => (
              <label key={j}>
                <input type={q.multiSelect ? 'checkbox' : 'radio'} name={title}
                  checked={draft.selected.includes(label)}
                  onChange={e => change(q.multiSelect ? {
                    ...draft, selected: e.currentTarget.checked
                      ? [...draft.selected, label] : draft.selected.filter(s => s !== label)
                  } : { selected: [label], custom: '' })} />
                <span>{label}{description && <small>{description}</small>}</span>
              </label>
            ))}
            <v-input className="hb-input" aria-labelledby={title} disabled={!enabled || sending}
              placeholder={t(q.options?.length ? 'chat.question.other' : 'chat.question.input')}
              value={draft.custom} oninput={e => {
                const custom = e.detail.value
                change({ custom, selected: !q.multiSelect && custom.trim() ? [] : draft.selected })
              }} />
          </fieldset>
        )
      })}
      {error && <div role="alert">{t('chat.question.error')}</div>}
      <v-button className="hb-btn hb-btn--primary hb-btn--sm" size="sm"
        disabled={!ready} onClick={() => void submit()}>{t('chat.question.submit')}</v-button>
    </div>
  )
}
