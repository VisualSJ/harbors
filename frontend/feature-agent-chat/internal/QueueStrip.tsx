import { useState } from 'react'
import type { QueuedMessage } from '@harbor/contracts'
import { Banner, useI18n } from '../../design-system/index.js'
import type { OptimisticSubmission, useSessionQueue } from '../../state-agents/index.js'

export type QueueControl = ReturnType<typeof useSessionQueue>

export interface QueueStripProps {
  readonly control: QueueControl
  readonly insert: boolean
  readonly hiddenClientMessageIds?: ReadonlySet<string>
  readonly optimisticItems?: readonly OptimisticSubmission[]
  readonly onWithdrawServerItem?: (item: QueuedMessage) => void
  readonly onRetryOptimistic?: (clientMessageId: string) => void
  readonly onWithdrawOptimistic?: (clientMessageId: string) => void
  readonly onDismissOptimistic?: (clientMessageId: string) => void
}

export function QueueStrip({
  control,
  insert,
  hiddenClientMessageIds,
  optimisticItems = [],
  onWithdrawServerItem,
  onRetryOptimistic,
  onWithdrawOptimistic,
  onDismissOptimistic
}: QueueStripProps) {
  const { queue, update, busy, error, dismiss } = control
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const [expanded, expand] = useState(false)
  const [edit, setEdit] = useState<{
    id: string
    content: string
    wasPausedBeforeEdit: boolean
  }>()
  const [drag, setDrag] = useState('')

  const rawItems = queue?.items ?? []
  const items = hiddenClientMessageIds?.size
    ? rawItems.filter(
        (it) => !(it.clientMessageId && hiddenClientMessageIds.has(it.clientMessageId))
      )
    : rawItems
  const serverClientIds = new Set(
    rawItems.flatMap((it) => (it.clientMessageId ? [it.clientMessageId] : []))
  )
  const pendingOptimistic = optimisticItems.filter(
    (opt) => !serverClientIds.has(opt.clientMessageId)
  )
  const totalCount = items.length + pendingOptimistic.length

  const locked = busy || Boolean(queue?.sending)
  const paused = queue?.paused
  const pauseLabel =
    paused &&
    {
      stopped: l('已暂停', 'Paused'),
      failed: l('发送或执行失败，队列暂停', 'Paused after a failure'),
      unknown: l('送达状态未知，请先核对对话', 'Check delivery in the conversation first'),
      changed: l('会话或关联任务已变化，请核对消息', 'Session or task changed. Check messages.')
    }[paused]

  const finishEdit = async (save: boolean) => {
    if (!edit) return
    const currentEdit = edit
    if (save) {
      const saved = await update('edit', {
        id: currentEdit.id,
        content: currentEdit.content
      })
      if (!saved) return
    }
    setEdit(undefined)
    if (!currentEdit.wasPausedBeforeEdit) {
      await update('resume')
    }
  }

  return (
    <>
      {error && (
        <Banner
          variant="warning"
          action={
            <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" onClick={dismiss}>
              {l('关闭', 'Dismiss')}
            </v-button>
          }
        >
          {error}
        </Banner>
      )}
      {totalCount > 0 && (
        <section className="hb-turn-queue" aria-label={l('待发送消息', 'Message queue')}>
          <div className="hb-queue-line">
            <strong>
              {l('待发送', 'Queued')} · {totalCount}
            </strong>
            {pauseLabel && <span role="status">{pauseLabel}</span>}
            {items.length > 0 && paused !== 'changed' && (
              <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                size="sm"
                disabled={locked}
                onClick={() => {
                  if (
                    paused === 'unknown' &&
                    !window.confirm(
                      l(
                        '确认已核对原会话，继续可能重复发送。',
                        'Checked the original conversation? Resuming may send twice.'
                      )
                    )
                  ) {
                    return
                  }
                  void update(paused ? 'resume' : 'pause')
                }}
              >
                {paused ? l('继续队列', 'Resume') : l('暂停', 'Pause')}
              </v-button>
            )}
          </div>
          {items.slice(0, expanded ? items.length : 3).map((item) => {
            const actualIndex = rawItems.findIndex((raw) => raw.id === item.id)
            const displayIndex = items.indexOf(item)
            const isSendingThis = item.id === queue?.sending
            return (
              <div
                className="hb-queue-line"
                key={item.id}
                draggable={!locked && !edit && !isSendingThis}
                onDragStart={(e) => {
                  setDrag(item.id)
                  e.dataTransfer.setData('text/plain', item.id)
                }}
                onDragEnd={() => setDrag('')}
                onDragOver={(e) => {
                  if (drag) e.preventDefault()
                }}
                onDrop={(e) => {
                  if (!drag) return
                  e.preventDefault()
                  if (drag !== item.id && actualIndex >= 0) {
                    void update('move', { id: drag, to: actualIndex })
                  }
                  setDrag('')
                }}
              >
                {edit?.id === item.id ? (
                  <>
                    <textarea
                      rows={2}
                      aria-label={l('编辑消息', 'Edit message')}
                      value={edit.content}
                      onChange={(e) => setEdit({ ...edit, content: e.target.value })}
                    />
                    <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
                      size="sm"
                      disabled={busy}
                      onClick={() => void finishEdit(true)}
                    >
                      {l('保存', 'Save')}
                    </v-button>
                    <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                      size="sm"
                      disabled={busy}
                      onClick={() => void finishEdit(false)}
                    >
                      {l('取消', 'Cancel')}
                    </v-button>
                  </>
                ) : (
                  <>
                    <span className="hb-queue-text" title={item.content}>
                      {displayIndex + 1}. {item.attachments.map((a) => '📎 ' + a.name + ' ')}
                      {item.content}
                    </span>
                    {isSendingThis ? (
                      <span>{l('发送中…', 'Sending…')}</span>
                    ) : (
                      <>
                        {insert && !paused && (
                          <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                            size="sm"
                            disabled={locked}
                            onClick={() => void update('insert', { id: item.id })}
                          >
                            {l('中断并继续', 'Interrupt & send')}
                          </v-button>
                        )}
                        {actualIndex > (queue?.sending ? 1 : 0) && (
                          <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                            size="sm"
                            disabled={busy || !!edit}
                            aria-label={l('上移', 'Move up')}
                            onClick={() =>
                              void update('move', { id: item.id, to: actualIndex - 1 })
                            }
                          >
                            ↑
                          </v-button>
                        )}
                        {onWithdrawServerItem && (
                          <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                            size="sm"
                            disabled={busy || !!edit}
                            aria-label={l('撤回至输入框', 'Withdraw to input')}
                            title={l('撤回至输入框', 'Withdraw to input')}
                            onClick={async () => {
                              if (await update('delete', { id: item.id })) {
                                onWithdrawServerItem(item)
                              }
                            }}
                          >
                            {l('撤回', 'To input')}
                          </v-button>
                        )}
                        <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                          size="sm"
                          disabled={locked || !!edit}
                          onClick={async () => {
                            const wasPaused = Boolean(paused)
                            if (!wasPaused && !(await update('pause'))) return
                            setEdit({
                              id: item.id,
                              content: item.content,
                              wasPausedBeforeEdit: wasPaused
                            })
                          }}
                        >
                          {l('编辑', 'Edit')}
                        </v-button>
                        <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                          size="sm"
                          disabled={busy || !!edit}
                          aria-label={l('移除消息', 'Remove message')}
                          onClick={() => void update('delete', { id: item.id })}
                        >
                          ×
                        </v-button>
                      </>
                    )}
                  </>
                )}
              </div>
            )
          })}
          {pendingOptimistic.map((opt, idx) => (
            <div
              className={`hb-queue-line${opt.status === 'failed' ? ' hb-queue-line--failed' : ''}`}
              key={opt.clientMessageId}
              data-optimistic-queue={opt.clientMessageId}
            >
              <span className="hb-queue-text" title={opt.content}>
                {items.length + idx + 1}. {opt.attachments.map((a) => '📎 ' + a.name + ' ')}
                {opt.content}
              </span>
              {opt.status === 'failed' ? (
                <>
                  <span role="alert" className="hb-queue-error">
                    {opt.errorMessage || l('入队失败', 'Failed')}
                  </span>
                  {onRetryOptimistic && (
                    <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                      size="sm"
                      onClick={() => onRetryOptimistic(opt.clientMessageId)}
                    >
                      {l('重试', 'Retry')}
                    </v-button>
                  )}
                  {onWithdrawOptimistic && (
                    <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                      size="sm"
                      onClick={() => onWithdrawOptimistic(opt.clientMessageId)}
                    >
                      {l('退回输入框', 'Return to input')}
                    </v-button>
                  )}
                  {onDismissOptimistic && (
                    <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                      size="sm"
                      aria-label={l('移除消息', 'Remove message')}
                      onClick={() => onDismissOptimistic(opt.clientMessageId)}
                    >
                      ×
                    </v-button>
                  )}
                </>
              ) : (
                <span>{l('入队中…', 'Queueing…')}</span>
              )}
            </div>
          ))}
          {items.length > 3 && (
            <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" onClick={() => expand(!expanded)}>
              {expanded
                ? l('收起', 'Collapse')
                : l('还有 ' + (items.length - 3) + ' 条', items.length - 3 + ' more')}
            </v-button>
          )}
        </section>
      )}
    </>
  )
}
