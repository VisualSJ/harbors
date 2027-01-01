import { useRef, useLayoutEffect, useState } from 'react'
import type { QueuedMessage } from '@harbor/contracts'
import { Banner, ConfirmDialog, DropdownMenu, MoreIcon, useI18n, type DropdownMenuItemSpec } from '../../design-system/index.js'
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
  const [resumeTarget, setResumeTarget] = useState<QueueControl['queue']>()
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

  const queueRef = useRef<HTMLElement>(null)
  const [compact, setCompact] = useState(false)
  const hasItems = totalCount > 0
  useLayoutEffect(() => {
    const node = queueRef.current
    if (!node) return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setCompact(entry.contentRect.width <= 440)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [hasItems])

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
      {resumeTarget && resumeTarget === queue && paused === 'unknown' && !locked && (
        <ConfirmDialog
          title={l('继续队列', 'Resume queue')}
          confirmLabel={l('已核对，继续', 'Checked, resume')}
          onClose={() => setResumeTarget(undefined)}
          onConfirm={() => { void update('resume') }}
        >
          {l('请先核对原会话，继续可能重复发送。', 'Check the original conversation first. Resuming may send twice.')}
        </ConfirmDialog>
      )}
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
      {hasItems && (
        <section ref={queueRef} className="hb-turn-queue" aria-label={l('待发送消息', 'Message queue')}>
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
                  if (paused === 'unknown') {
                    setResumeTarget(queue)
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
            const actions: DropdownMenuItemSpec[] = []
            const sendNow = insert && !paused ? {
              id: 'insert', label: l('立即发送', 'Send now'), disabled: locked,
              description: l('中断当前任务并发送这条消息', 'Interrupt the current turn and send this message'),
              onSelect: () => void update('insert', { id: item.id })
            } : null
            if (compact && sendNow) actions.push(sendNow)
            if (actualIndex > (queue?.sending ? 1 : 0)) actions.push({
              id: 'move', label: l('上移', 'Move up'), disabled: busy || !!edit,
              onSelect: () => void update('move', { id: item.id, to: actualIndex - 1 })
            })
            if (onWithdrawServerItem) actions.push({
              id: 'withdraw', label: l('撤回', 'To input'), disabled: busy || !!edit,
              description: l('撤回至输入框', 'Withdraw to input'),
              onSelect: async () => {
                if (await update('delete', { id: item.id })) onWithdrawServerItem(item)
              }
            })
            actions.push({
              id: 'edit', label: l('编辑', 'Edit'), disabled: locked || !!edit,
              onSelect: async () => {
                const wasPaused = Boolean(paused)
                if (!wasPaused && !(await update('pause'))) return
                setEdit({ id: item.id, content: item.content, wasPausedBeforeEdit: wasPaused })
              }
            }, {
              id: 'delete', label: l('移除消息', 'Remove message'), danger: true, disabled: busy || !!edit,
              onSelect: () => void update('delete', { id: item.id })
            })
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
                        {!compact && sendNow && (
                          <v-button className="hb-btn hb-btn--ghost hb-btn--sm hb-queue-action"
                            size="sm" disabled={sendNow.disabled} title={sendNow.description}
                            onClick={sendNow.onSelect}>
                            {sendNow.label}
                          </v-button>
                        )}
                        <span className="hb-queue-more">
                          <DropdownMenu side="top" items={actions} trigger={
                            <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm"
                              aria-label={l('更多操作', 'More actions')} title={l('更多操作', 'More actions')}>
                              <MoreIcon size={16} aria-hidden />
                            </v-button>
                          } />
                        </span>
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
