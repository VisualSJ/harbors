import { WorkerDetails } from './WorkerDetails.js'
import type { SessionAction, SessionRecord } from '@harbor/contracts'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Badge, Banner, Button, Field, HistoryPager, Input, Modal, PastApprovals, PluginBoundary, useI18n } from '../../design-system/index.js'
import type { ShellSessionDetailSection } from './PluginPage.js'
import { agentStatusLabel } from '../../agent-ui/index.js'
import { useAgentsStore, removeTextDraft } from '../../state-agents/index.js'
import { useTerminalsStore, type SessionCommand } from '../../state-terminals/index.js'

interface Props {
  readonly onOpen?:(id:string)=>void
  readonly parentSessionId?: string
  readonly origin?: string
  readonly session: SessionRecord
  readonly workspace: string
  readonly canMutate?: boolean
  readonly extraSections?: readonly ShellSessionDetailSection[]
  readonly onClose: () => void
}

// Inspection never attaches a PTY or asks the supervisor to wake an agent.
function SessionHistory({ session }: { session: SessionRecord }) {
  const { t } = useI18n()
  const id = session.sessionId
  const feed = useRef<HTMLDivElement>(null)
  const positioned = useRef(false)
  const history = useAgentsStore(s => s.historyBySession[id])
  const turns = useAgentsStore(s => s.bySession[id]?.turns) ?? []
  useEffect(() => useAgentsStore.getState().retainHistory(id, 'readonly'), [id])
  useLayoutEffect(() => {
    if (!feed.current || positioned.current || !history || history.loading || history.error) return
    feed.current.scrollTop = feed.current.scrollHeight
    positioned.current = true
  }, [history])
  return (
    <section className="hb-session-history">
      <h3>{t('session.history')}</h3>
      <div className="hb-session-history__feed" ref={feed}>
        <HistoryPager page={history} viewport={feed}
          onEarlier={() => useAgentsStore.getState().loadOlder(id)}
          onRetry={() => void useAgentsStore.getState().retryHistory(id)} />
        {history && <PastApprovals entries={history.approvals} />}
        {!turns.length && history && !history.loading && !history.error && !history.incomplete &&
          <p>{t(session.runtimeKind === 'pty' ? 'session.terminalHistory' : 'session.noHistory')}</p>}
        {turns.map(turn => (
          <article data-history-row key={turn.turnId}>
            {turn.userPrompt && <p className="hb-session-history__prompt">{turn.userPrompt}</p>}
            {turn.messages.map(message => <p key={`${message.role}:${message.messageId}`}>{message.text}</p>)}
            {turn.tools.map(tool => (
              <details key={tool.toolCallId}>
                <summary>{tool.toolName}</summary>
                {tool.outputSummary}
              </details>
            ))}
            {turn.errorMessage && <p>{turn.errorMessage}</p>}
          </article>
        ))}
      </div>
    </section>
  )
}

export function SessionDetails({ session, workspace, onClose, origin, parentSessionId, onOpen, canMutate = true, extraSections }: Props) {
  const { t, locale } = useI18n()
  const [draft, setDraft] = useState<string | null>(null)
  const [confirmation, setConfirmation] = useState<'stop' | 'delete' | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const manage = useTerminalsStore(s => s.manageSession)
  const { sessionId, title, activity } = session
  const archived = session.management === 'archived'
  const name = draft ?? title
  const can = (action: SessionAction) => canMutate && Boolean(session.capabilities?.includes(action))

  async function submit(command: SessionCommand) {
    if (busy || !can(command.action)) return
    setError(null)
    setBusy(true)
    const result = await manage(sessionId, command)
    if (result.ok && command.action === 'delete') removeTextDraft(sessionId)
    if (!mounted.current) return
    setBusy(false)
    setConfirmation(null)
    if (!result.ok) {
      setError(result.error.code === 'CONFLICT' && !result.error.message.includes('Worker') ? t('session.conflict') : result.error.message)
    } else if (command.action !== 'stop') {
      onClose()
    }
  }

  async function interruptTurn() {
    if (busy || !can('interrupt')) return
    setError(null)
    setBusy(true)
    const success = await useAgentsStore.getState().sendTurn(sessionId, '', { interrupt: true })
    if (!mounted.current) return
    setBusy(false)
    if (!success) setError(useAgentsStore.getState().errorBySession[sessionId] ?? t('session.conflict'))
  }

  const hint = archived
    ? session.botId && !can('restore') ? 'session.botHistory' : 'session.restoreHint'
    : !session.capabilities ? 'session.legacy'
    : can('archive') ? 'session.archiveHint'
    : activity && activity !== 'idle' ? 'session.busy'
    : can('stop') ? 'session.stopFirst' : 'session.unavailable'

  return (
    <Modal open title={t('session.details')} subtitle={workspace + ' · ' + title}
      className="hb-session-details" size="lg" onClose={onClose}
      footer={confirmation ? (
        <>
          <Button disabled={busy} onClick={() => setConfirmation(null)}>{t('common.cancel')}</Button>
          <Button variant="danger" disabled={busy || !can(confirmation)}
            onClick={() => void submit(confirmation === 'delete'
              ? { action: 'delete', confirm: true } : { action: 'stop' })}>
            {t(confirmation === 'delete' ? 'session.confirmDelete' : 'session.confirmStop')}
          </Button>
        </>
      ) : archived ? (
        <>
          {can('delete') && (
            <Button variant="danger" disabled={busy} onClick={() => setConfirmation('delete')}>
              {t('session.delete')}
            </Button>
          )}
          {can('restore') && (
            <Button variant="primary" disabled={busy} onClick={() => void submit({ action: 'restore' })}>
              {t('session.restore')}
            </Button>
          )}
        </>
      ) : (
        <>
          {can('interrupt') && (
            <Button disabled={busy} onClick={() => void interruptTurn()}>{t('chat.stop')}</Button>
          )}
          {can('stop') && (
            <Button disabled={busy} onClick={() => setConfirmation('stop')}>{t('session.stop')}</Button>
          )}
          <Button variant="primary" disabled={busy || !can('archive')} onClick={() => void submit({ action: 'archive' })}>
            {t('session.archive')}
          </Button>
        </>
      )}
    >
      {error && <Banner variant="danger">{error}</Banner>}
      {confirmation ? (
        <Banner variant="warning">
          {t(confirmation === 'delete' ? 'session.deleteWarning' : 'session.stopWarning', { title })}
        </Banner>
      ) : (
        <>
          <div className="hb-session-details__meta">
            {session.sessionKind && <Badge>{t(`session.${session.sessionKind}`)}</Badge>}
            {archived ? (
              <Badge>{t('session.archived')}</Badge>
            ) : (
              <Badge>{agentStatusLabel(session.execution?.status ?? session.status, t)}</Badge>
            )}
            <span>{new Date(session.updatedAtMs).toLocaleString(locale)}</span>
          </div>
          <div className="hb-session-details__path">
            {origin && <div>{t('sidebar.createdByBotTooltip', { name: origin })}</div>}
            <div>{session.cwd}</div>
            <div>{sessionId}</div>
            {session.agentKind && (
              <div>{t(session.sessionKind === 'terminal' ? 'session.detectedCli' : 'session.adapter',
                { name: session.agentKind })}</div>
            )}
            {session.externalSessionId && <div>{t('session.externalId', { id: session.externalSessionId })}</div>}
          </div>
          {(session.createdByBotId || session.delegatedFrom) && (
            <WorkerDetails session={session} parentSessionId={parentSessionId} onOpen={onOpen} />
          )}
          {extraSections?.map(section => (
            <PluginBoundary key={section.id} fallback={null}>
              {section.render({ session, parentSessionId, canMutate, onOpen })}
            </PluginBoundary>
          ))}
          {can('rename') && (
            <form onSubmit={event => {
              event.preventDefault()
              if (name.trim() && name.trim() !== title) void submit({ action: 'rename', title: name.trim() })
            }}>
              <Field htmlFor="hb-session-title" label={t('session.title')}>
                <div className="hb-session-details__rename">
                  <Input id="hb-session-title" value={name} maxLength={120} disabled={busy || !canMutate}
                    onChange={event => setDraft(event.target.value)} />
                  <Button type="submit" disabled={busy || !canMutate || !name.trim() || name.trim() === title}>
                    {t('session.rename')}
                  </Button>
                </div>
              </Field>
            </form>
          )}
          <Banner>{t(hint)}</Banner>
          {archived && <SessionHistory key={sessionId} session={session} />}
        </>
      )}
    </Modal>
  )
}
