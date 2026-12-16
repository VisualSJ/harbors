import type { SessionRecord, WorkerDispatch } from '@harbor/contracts'
import { useEffect, useState } from 'react'
import { Badge, Banner, Button, ConfirmDialog, useI18n } from '../../design-system/index.js'
import { sharedProtocolClient as client } from '../../protocol-client/index.js'

const labels = {
  pending: '启动中',
  running: '执行中',
  waiting_approval: '等待审批',
  waiting_input: '等待输入',
  completed: '已完成',
  failed: '失败',
  uncertain: '待核实',
  interrupted: '已中断'
}

export function WorkerDetails({
  session,
  onOpen
}: {
  session: SessionRecord
  onOpen?: (id: string) => void
}) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const { sessionId, createdBySessionId, keepAlive } = session
  const [rows, setRows] = useState<WorkerDispatch[]>([])
  const [revision, setRevision] = useState(0)
  const [error, setError] = useState('')
  const [now, setNow] = useState(Date.now)
  const [confirmId, setConfirmId] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ id: string; text: string }>()
  useEffect(() => {
    let active = true
    void client.call<WorkerDispatch[]>('worker.dispatches', { sessionId }).then((r) => {
      if (active) {
        if (r.ok) setRows(r.value)
        else setError(r.error.message)
      }
    })
    return () => {
      active = false
    }
  }, [sessionId, session.status, session.dispatchStatus, revision])
  const counting = !keepAlive && session.capabilities?.includes('hibernate')
  useEffect(() => {
    if (!counting) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [counting])
  const seconds = Math.max(0, Math.ceil((session.updatedAtMs + 120000 - now) / 1000))
  async function act(method: string, params: Record<string, unknown>) {
    setBusy(true)
    setError('')
    const response = await client.call<{ summary?: { assistantReply: string } }>(method, {
      sessionId,
      ...params
    })
    setBusy(false)
    if (!response.ok) return setError(response.error.message)
    if (method === 'worker.read')
      setResult({
        id: String(params.dispatchId),
        text: response.value.summary?.assistantReply || l('暂无文本结果', 'No reply yet')
      })
    else setRevision((n) => n + 1)
  }
  return (
    <section className="hb-worker-details">
      <div className="hb-session-details__meta">
        <strong>{l('派发历史', 'Dispatch history')}</strong>
        <Badge>{rows.length}</Badge>
        {counting && seconds > 0 && (
          <span>
            {l('预计休眠', 'Sleep in')} {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
          </span>
        )}
        {session.management !== 'archived' && session.runtimeKind === 'structured' && (
          <Button
            size="sm"
            disabled={busy}
            onClick={() => void act('worker.setKeepAlive', { keepAlive: !keepAlive })}
          >
            {keepAlive ? l('恢复自动休眠', 'Allow sleep') : l('保持运行', 'Keep running')}
          </Button>
        )}
        {createdBySessionId && onOpen && (
          <Button size="sm" variant="ghost" onClick={() => onOpen(createdBySessionId)}>
            {l('返回父会话', 'Parent chat')}
          </Button>
        )}
        {session.capabilities?.includes('send') && onOpen && (
          <Button size="sm" onClick={() => onOpen(sessionId)}>
            {l('继续工作', 'Continue')}
          </Button>
        )}
      </div>
      {error && <Banner variant="danger">{error}</Banner>}
      {rows.map((d, index) => (
        <details key={d.dispatchId}>
          <summary>
            <Badge variant={d.status === 'failed' || d.status === 'uncertain' ? 'warning' : 'neutral'}>
              {l(labels[d.status], d.status.replaceAll('_', ' '))}
            </Badge>{' '}
            {d.taskId ? '#' + d.taskId + ' · ' : ''}
            {d.title}
          </summary>
          <p>
            {d.dispatchId} · {new Date(d.createdAtMs).toLocaleString(locale)}
            {d.finishedAtMs && ' · ' + Math.ceil((d.finishedAtMs - d.createdAtMs) / 1000) + 's'}
          </p>
          {d.errorMessage && <p>{d.errorMessage}</p>}
          <Button
            size="sm"
            disabled={busy}
            onClick={() => void act('worker.read', { dispatchId: d.dispatchId })}
          >
            {l('查看结果', 'View result')}
          </Button>
          {index === 0 && d.status === 'uncertain' && session.activity === 'idle' && (
            <Button
              size="sm"
              disabled={busy}
              onClick={() => setConfirmId(d.dispatchId)}
            >
              {l('确认已停止', 'Confirm stopped')}
            </Button>
          )}
          {result?.id === d.dispatchId && <pre>{result.text}</pre>}
        </details>
      ))}
      {confirmId && !busy && rows[0]?.dispatchId === confirmId && rows[0].status === 'uncertain' && session.activity === 'idle' && (
        <ConfirmDialog title={l('核对 Worker', 'Check Worker')}
          confirmLabel={l('标记中断', 'Mark interrupted')}
          onClose={() => setConfirmId(undefined)}
          onConfirm={() => void act('worker.resolve', { dispatchId: confirmId, confirm: true })}>
          {l('已核实该工作不再运行？确认后将标记为中断，不会重试。', 'Verified stopped? Mark interrupted without retrying?')}
        </ConfirmDialog>
      )}
    </section>
  )
}
