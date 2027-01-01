import { resourceHost, type SessionAction, type SessionRecord } from '@harbor/contracts'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  connectForm, Badge, Banner, Field, HistoryPager, Modal, PastApprovals, PluginBoundary, useI18n
} from '../../design-system/index.js'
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
  readonly historyOffline?: boolean
  readonly canMutate?: boolean
  readonly extraSections?: readonly ShellSessionDetailSection[]
  readonly onClose: () => void
}

// Inspection never attaches a PTY or asks the supervisor to wake an agent.
function SessionHistory({ session, historyOffline }: Pick<Props, 'session' | 'historyOffline'>) {
  const { t } = useI18n()
  const id = session.sessionId
  const feed = useRef<HTMLDivElement>(null)
  const positioned = useRef(false)
  const history = useAgentsStore(s => s.historyBySession[id])
  const turns = useAgentsStore(s => s.bySession[id]?.turns) ?? []
  useEffect(() => {
    if (!historyOffline) return useAgentsStore.getState().retainHistory(id, 'readonly')
  }, [id, historyOffline])
  useLayoutEffect(() => {
    if (!feed.current || positioned.current || !history || history.loading || history.error) return
    feed.current.scrollTop = feed.current.scrollHeight
    positioned.current = true
  }, [history])
  return (
    <section className="hb-session-history">
      <h3>{t('session.history')}</h3>
      <div className="hb-session-history__feed" ref={feed}>
        {historyOffline ? (
          <p>{t(turns.length ? 'nodes.hostOfflineReadonly' : 'history.noCachedMessages')}</p>
        ) : <HistoryPager page={history} viewport={feed}
          onEarlier={() => useAgentsStore.getState().loadOlder(id)}
          onRetry={() => void useAgentsStore.getState().retryHistory(id)} />}
        {history && <PastApprovals entries={history.approvals} />}
        {!historyOffline && !turns.length && history && !history.loading && !history.error && !history.incomplete &&
          <p>{t(session.runtimeKind === 'pty' ? 'session.terminalHistory' : 'session.noHistory')}</p>}
        {turns.map(turn => (
          <article data-history-row key={turn.turnId}>
            {turn.agentSwitch && <p>{turn.agentSwitch.from} → {turn.agentSwitch.to}</p>}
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

export function SessionDetails({ session, workspace, onClose, origin, parentSessionId, onOpen, historyOffline, canMutate = true, extraSections }: Props) {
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
          <v-button className="hb-btn hb-btn--secondary hb-btn--md" disabled={busy} onClick={() => setConfirmation(null)}>{t('common.cancel')}</v-button>
          <v-button className="hb-btn hb-btn--danger hb-btn--md" disabled={busy || !can(confirmation)}
            onClick={() => void submit(confirmation === 'delete'
              ? { action: 'delete', confirm: true } : { action: 'stop' })}>
            {t(confirmation === 'delete' ? 'session.confirmDelete' : 'session.confirmStop')}
          </v-button>
        </>
      ) : archived ? (
        <>
          {can('delete') && (
            <v-button className="hb-btn hb-btn--danger hb-btn--md" disabled={busy} onClick={() => setConfirmation('delete')}>
              {t('session.delete')}
            </v-button>
          )}
          {can('restore') && (
            <v-button className="hb-btn hb-btn--primary hb-btn--md" disabled={busy} onClick={() => void submit({ action: 'restore' })}>
              {t('session.restore')}
            </v-button>
          )}
        </>
      ) : (
        <>
          {can('interrupt') && (
            <v-button className="hb-btn hb-btn--secondary hb-btn--md" disabled={busy} onClick={() => void interruptTurn()}>{t('chat.stop')}</v-button>
          )}
          {can('stop') && (
            <v-button className="hb-btn hb-btn--secondary hb-btn--md" disabled={busy} onClick={() => setConfirmation('stop')}>{t('session.stop')}</v-button>
          )}
          <v-button className="hb-btn hb-btn--primary hb-btn--md" disabled={busy || !can('archive')} onClick={() => void submit({ action: 'archive' })}>
            {t('session.archive')}
          </v-button>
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
          {extraSections?.map(section => (
            <PluginBoundary key={section.id} fallback={null}>
              {section.render({ session, parentSessionId, canMutate, onOpen })}
            </PluginBoundary>
          ))}
          {can('rename') && (
            <form ref={connectForm} onSubmit={event => {
              event.preventDefault()
              if (name.trim() && name.trim() !== title) void submit({ action: 'rename', title: name.trim() })
            }}>
              <Field htmlFor="hb-session-title" label={t('session.title')}>
                <div className="hb-session-details__rename">
                  <v-input className="hb-input" id="hb-session-title" value={name} maxlength={120} disabled={busy || !canMutate}
                    oninput={event => setDraft(event.detail.value)} />
                  <v-button className="hb-btn hb-btn--secondary hb-btn--md" type="submit" disabled={busy || !canMutate || !name.trim() || name.trim() === title}>
                    {t('session.rename')}
                  </v-button>
                </div>
              </Field>
            </form>
          )}
          {!archived && can('rename') && hasAgentSwitch(session) && (
            <SessionAgentField key={sessionId} session={session} canMutate={canMutate}
              busy={busy} setBusy={setBusy} onClose={onClose} />
          )}
          <Banner>{t(hint)}</Banner>
          {archived && <SessionHistory key={sessionId} session={session} historyOffline={historyOffline} />}
        </>
      )}
    </Modal>
  )
}

export function hasAgentSwitch(session: SessionRecord) {
  return session.agentMode === 'structured' && !!session.agentKind && !!session.capabilities?.includes('rename') &&
    Boolean(session.externalSessionId || session.launch?.switchedAtSeq || session.status !== 'dormant')
}

export function canChangeAgent(session: SessionRecord, canMutate: boolean) {
  return canMutate && hasAgentSwitch(session) && session.management === 'active' && session.runtimeState !== 'stopped' &&
    ['idle', 'error', 'dormant'].includes(session.status) && !session.pendingApprovalCount &&
    !session.execution?.pendingWork && !session.execution?.pendingApprovalCount
}

function SessionAgentField({ session, canMutate = false, onClose, busy, setBusy }:
  Pick<Props, 'session' | 'canMutate' | 'onClose'> & { busy: boolean; setBusy: (busy: boolean) => void }) {
  const { t } = useI18n()
  const { sessionId } = session
  const [error, setError] = useState<string | null>(null)
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const host = resourceHost(sessionId)
  const catalog = useAgentsStore(s => host ? s.pluginsByHost[host]?.snapshot?.catalog : s.catalog)
  useEffect(() => {
    if (host && canMutate && !useAgentsStore.getState().pluginsByHost[host]?.loading) {
      void useAgentsStore.getState().loadPlugins(host)
    }
  }, [host, canMutate])
  const choices = (catalog ?? []).filter(a => a.installed && a.supportsStructured)
    .map(a => ({ value: a.kind, label: a.displayName, disabled: a.supportsResume === false }))
  const current = session.agentKind
  if (current && !choices.some(a => a.value === current)) choices.unshift({ value: current, label: current, disabled: true })
  const [selected, setSelected] = useState('')
  const switching = useRef(false)
  const canSwitch = canChangeAgent(session, canMutate)
  const valid = !!selected && selected !== current && choices.some(choice => choice.value === selected && !choice.disabled)
  async function switchAgent() {
    if (!canSwitch || !valid || switching.current || busy) return
    switching.current = true
    setBusy(true)
    setError(null)
    try {
      const changed = await useAgentsStore.getState().setConfigOption(sessionId, 'switchAgent', selected)
      if (!mounted.current) return
      if (changed) onClose()
      else setError(useAgentsStore.getState().errorBySession[sessionId] ?? t('session.conflict'))
    } finally {
      switching.current = false
      if (mounted.current) setBusy(false)
    }
  }

  if (!current || !hasAgentSwitch(session)) return null
  return (
    <>
      {error && <Banner variant="danger">{error}</Banner>}
      {!canSwitch && <Banner>{t('session.switchUnavailable')}</Banner>}
      <Field htmlFor="hb-switch-agent" label={t('chat.configCategoryAgent')}>
        <div className="hb-session-details__rename">
          <v-select className="hb-select hb-select--default" id="hb-switch-agent" options={choices} value={selected || current}
            disabled={busy || !canSwitch} onchange={event => setSelected(event.detail.value)} />
          <v-button className="hb-btn hb-btn--secondary hb-btn--md" disabled={busy || !canSwitch || !valid}
            onClick={() => void switchAgent()}>{t('session.switchAgent')}</v-button>
        </div>
      </Field>
    </>
  )
}
