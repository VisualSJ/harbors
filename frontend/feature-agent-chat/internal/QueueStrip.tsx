import { useState } from 'react'
import { Banner, Button, useI18n } from '../../design-system/index.js'
import type { useSessionQueue } from '../../state-agents/index.js'

export type QueueControl = ReturnType<typeof useSessionQueue>

export function QueueStrip({ control, insert }: { control: QueueControl; insert: boolean }) {
  const { queue, update, busy, error, dismiss } = control
  const { locale } = useI18n()
  const l = (zh: string, en: string) => locale === 'zh' ? zh : en
  const [expanded, expand] = useState(false)
  const [edit, setEdit] = useState<{id: string; content: string; version: number}>()
  const [drag, setDrag] = useState('')
  const items = queue?.items ?? []
  const locked = busy || !!queue?.sending
  const paused = queue?.paused
  const pauseLabel = paused && {
    stopped: l('已暂停', 'Paused'),
    failed: l('发送或执行失败，队列暂停', 'Paused after a failure'),
    unknown: l('送达状态未知，请先核对对话', 'Check delivery in the conversation first'),
    changed: l('会话或关联任务已变化，请核对消息', 'Session or task changed. Check messages.')
  }[paused]
  return <>
    {error && <Banner variant="warning" action={<Button size="sm" onClick={dismiss}>{l('关闭','Dismiss')}</Button>}>{error}</Banner>}
    {!!items.length && <section className="hb-turn-queue" aria-label={l('待发送消息', 'Message queue')}>
      <div className="hb-queue-line">
        <strong>{l('待发送', 'Queued')} · {items.length}</strong>
        {pauseLabel && <span role="status">{pauseLabel}</span>}
        {paused !== 'changed' && <Button size="sm" variant="ghost" disabled={locked} onClick={() => {
          if (paused === 'unknown' && !window.confirm(l('确认已核对原会话，继续可能重复发送。','Checked the original conversation? Resuming may send twice.'))) return
          void update(paused ? 'resume' : 'pause')
        }}>{paused ? l('继续队列', 'Resume') : l('暂停', 'Pause')}</Button>}
      </div>
      {items.slice(0, expanded ? items.length : 3).map((item, index) => (
        <div className="hb-queue-line" key={item.id} draggable={!locked && !edit}
          onDragStart={e => {setDrag(item.id); e.dataTransfer.setData('text/plain', item.id)}}
          onDragEnd={() => setDrag('')} onDragOver={e => {if (drag) e.preventDefault()}}
          onDrop={e => {
            if (!drag) return
            e.preventDefault()
            if (drag !== item.id) void update('move', { id: drag, to: index })
            setDrag('')
          }}>
          {edit?.id === item.id ? <>
            <textarea rows={2} aria-label={l('编辑消息', 'Edit message')} value={edit.content}
              onChange={e => setEdit({...edit, content: e.target.value})}/>
            <Button size="sm" disabled={locked} onClick={async () => {
              if (await update('edit', edit)) setEdit(undefined)
            }}>{l('保存', 'Save')}</Button>
            <Button size="sm" variant="ghost" onClick={() => setEdit(undefined)}>{l('取消', 'Cancel')}</Button>
          </> : <>
            <span className="hb-queue-text" title={item.content}>
              {index + 1}. {item.attachments.map(a => '📎 ' + a.name + ' ')}{item.content}
            </span>
            {item.id === queue?.sending ? l('发送中…', 'Sending…') : <>
              {insert && !paused && <Button size="sm" variant="ghost" disabled={locked}
                onClick={() => void update('insert', {id: item.id})}>{l('中断并继续', 'Interrupt & send')}</Button>}
              {index > 0 && <Button size="sm" variant="ghost" disabled={locked || !!edit} aria-label={l('上移', 'Move up')}
                onClick={() => void update('move', {id: item.id, to: index - 1})}>↑</Button>}
              <Button size="sm" variant="ghost" disabled={locked || !!edit} onClick={async () => {
                // Do not deliver the original while the user is editing it.
                if (!paused && !await update('pause')) return
                setEdit({id: item.id, content: item.content, version: queue!.version + (paused ? 0 : 1)})
              }}>{l('编辑', 'Edit')}</Button>
              <Button size="sm" variant="ghost" disabled={locked || !!edit} aria-label={l('移除消息', 'Remove message')}
                onClick={() => void update('delete', {id: item.id})}>×</Button>
            </>}
          </>}
        </div>
      ))}
      {items.length > 3 && <Button size="sm" variant="ghost" onClick={() => expand(!expanded)}>
        {expanded ? l('收起', 'Collapse') : l('还有 ' + (items.length - 3) + ' 条', (items.length - 3) + ' more')}
      </Button>}
    </section>}
  </>
}
