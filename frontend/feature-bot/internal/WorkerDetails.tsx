import type { SessionRecord, WorkerDispatch } from '@harbor/contracts'
import { useEffect, useRef, useState } from 'react'
import {
  Badge,
  Banner,
  ConfirmDialog,
  useI18n,
  type I18nKey
} from '../../design-system/index.js'
import { botService } from '../../state-bots/index.js'

const DISPATCH_STATUS_KEYS: Readonly<Record<WorkerDispatch['status'], I18nKey>> = {
  pending: 'worker.dispatch.pending',
  running: 'worker.dispatch.running',
  waiting_approval: 'worker.dispatch.waiting_approval',
  waiting_input: 'worker.dispatch.waiting_input',
  completed: 'worker.dispatch.completed',
  failed: 'worker.dispatch.failed',
  uncertain: 'worker.dispatch.uncertain',
  interrupted: 'worker.dispatch.interrupted'
}

export interface WorkerDetailsProps {
  readonly session: SessionRecord
  readonly parentSessionId?: string
  readonly canMutate?: boolean
  readonly onOpen?: (id: string) => void
}

export function WorkerDetails({
  session,
  parentSessionId,
  canMutate = true,
  onOpen
}: WorkerDetailsProps) {
  const { locale, t } = useI18n()
  const { sessionId } = session
  const resolvedParentId = parentSessionId ?? session.createdBySessionId
  const [rows, setRows] = useState<WorkerDispatch[]>([])
  const [revision, setRevision] = useState(0)
  const [error, setError] = useState('')
  const [confirmId, setConfirmId] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ id: string; text: string }>()
  const mountedRef = useRef(true)
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
  const actSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    let active = true
    const load = async () => {
      const r = await botService.workerDispatches(sessionId, Boolean(session.delegatedFrom?.hostId))
      if (active && mountedRef.current) {
        if (r.ok) setRows(r.value)
        else setError(r.error.message)
      }
    }
    void load()
    return () => {
      active = false
    }
  }, [sessionId, session.status, session.dispatchStatus, session.delegatedFrom?.hostId, revision])

  async function readDispatch(dispatchId: string) {
    const seq = ++actSeqRef.current
    const activeSessionId = sessionId
    setBusy(true)
    setError('')
    const response = await botService.workerRead(activeSessionId, dispatchId)
    if (!mountedRef.current || seq !== actSeqRef.current || sessionIdRef.current !== activeSessionId) {
      return
    }
    setBusy(false)
    if (!response.ok) {
      setError(response.error.message)
      return
    }
    setResult({
      id: dispatchId,
      text: response.value.summary?.assistantReply || t('worker.details.noReply')
    })
  }

  async function resolveDispatch(dispatchId: string) {
    if (!canMutate) return
    const seq = ++actSeqRef.current
    const activeSessionId = sessionId
    setBusy(true)
    setError('')
    const response = await botService.workerResolve(activeSessionId, dispatchId)
    if (!mountedRef.current || seq !== actSeqRef.current || sessionIdRef.current !== activeSessionId) {
      return
    }
    setBusy(false)
    if (!response.ok) {
      setError(response.error.message)
      return
    }
    setRevision((n) => n + 1)
  }

  return (
    <section className="hb-worker-details">
      <div className="hb-session-details__meta">
        <strong>{t('worker.details.history')}</strong>
        <Badge>{rows.length}</Badge>
        {resolvedParentId && onOpen && (
          <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" onClick={() => onOpen(resolvedParentId)}>
            {t('worker.details.parentChat')}
          </v-button>
        )}
        {session.capabilities?.includes('send') && onOpen && (
          <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" onClick={() => onOpen(sessionId)}>
            {t('worker.details.continue')}
          </v-button>
        )}
      </div>
      {error && <Banner variant="danger">{error}</Banner>}
      {rows.map((d, index) => (
        <details key={d.dispatchId}>
          <summary>
            <Badge variant={d.status === 'failed' || d.status === 'uncertain' ? 'warning' : 'neutral'}>
              {t(DISPATCH_STATUS_KEYS[d.status])}
            </Badge>{' '}
            {d.title}
          </summary>
          <p>
            {d.dispatchId} · {new Date(d.createdAtMs).toLocaleString(locale)}
            {d.finishedAtMs && ' · ' + Math.ceil((d.finishedAtMs - d.createdAtMs) / 1000) + 's'}
          </p>
          {d.errorMessage && <p>{d.errorMessage}</p>}
          <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" disabled={busy} onClick={() => void readDispatch(d.dispatchId)}>
            {t('worker.details.viewResult')}
          </v-button>
          {index === 0 && d.status === 'uncertain' && session.activity === 'idle' && canMutate && (
            <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" disabled={busy} onClick={() => setConfirmId(d.dispatchId)}>
              {t('worker.details.confirmStopped')}
            </v-button>
          )}
          {result?.id === d.dispatchId && <pre>{result.text}</pre>}
        </details>
      ))}
      {confirmId &&
        !busy &&
        canMutate &&
        rows[0]?.dispatchId === confirmId &&
        rows[0].status === 'uncertain' &&
        session.activity === 'idle' && (
          <ConfirmDialog
            title={t('worker.details.checkTitle')}
            confirmLabel={t('worker.details.markInterrupted')}
            onClose={() => setConfirmId(undefined)}
            onConfirm={() => void resolveDispatch(confirmId)}
          >
            {t('worker.details.checkDesc')}
          </ConfirmDialog>
        )}
    </section>
  )
}
