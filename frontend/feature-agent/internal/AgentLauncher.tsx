import {
  type AgentCatalogEntry,
  type ExternalAgentSessionSummary,
  type SessionRecord,
  type WorkspaceInfo
} from '@harbor/contracts'
import { useEffect, useRef, useState } from 'react'
import {
  Badge,
  Banner,
  EmptyState,
  Modal,
  SegmentedControl,
  formatRelativeTime,
  useI18n,
  type SegmentedOption
} from '../../design-system/index.js'
import { useAgentsStore } from '../../state-agents/index.js'
import './agent.css'

export interface AgentLauncherProps {
  readonly remoteCatalog?: readonly AgentCatalogEntry[]
  readonly workspace: WorkspaceInfo
  readonly open: boolean
  readonly connected: boolean
  readonly nowMs: number
  readonly supports: (mode: 'structured' | 'pty') => boolean
  readonly onClose: () => void
  readonly onCreated: (session: SessionRecord) => void
}

// On-demand local CLI session discovery modal for projects (zero background scans unless opened).
export function AgentLauncher({
  remoteCatalog,
  workspace,
  open,
  connected,
  nowMs,
  supports,
  onClose,
  onCreated
}: AgentLauncherProps) {
  const { t, locale } = useI18n()
  const { workspaceId } = workspace
  const [filterKind, setFilterKind] = useState<string>('all')
  const [importing, setImporting] = useState<ExternalAgentSessionSummary | null>(null)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const localCatalog = useAgentsStore((s) => s.catalog)
  const catalog = remoteCatalog ?? localCatalog
  const structuredCatalog = catalog.filter((entry) => entry.supportsStructured)
  const discoveryAdapters = structuredCatalog.filter((entry) => entry.supportsExternalDiscovery)
  const agentError = useAgentsStore((s) => s.error)
  const externalRows = useAgentsStore((s) =>
    s.externalWorkspaceId === workspaceId ? s.externalSessions : null
  )
  const loadingExternal = useAgentsStore(
    (s) => s.loadingExternal && s.externalWorkspaceId === workspaceId
  )
  const loadExternalSessions = useAgentsStore((s) => s.loadExternalSessions)

  const supportsStructured = supports('structured')

  // Enumerate external CLI sessions ONLY on explicit modal open (zero background scans).
  useEffect(() => {
    if (!open || !connected || !supportsStructured) return
    void loadExternalSessions(workspaceId, filterKind === 'all' ? undefined : filterKind)
  }, [open, workspaceId, filterKind, connected, supportsStructured, loadExternalSessions])

  if (!open) return null

  const busy = importing !== null
  const externalSessions = externalRows ?? []

  function close() {
    if (busy) return
    setFilterKind('all')
    onClose()
  }

  async function handleImportExternal(item: ExternalAgentSessionSummary) {
    if (!connected || !supportsStructured || busy || !externalSessions.includes(item)) return
    setImporting(item)
    try {
      const { agentKind, externalSessionId, title } = item
      const session = await useAgentsStore.getState().importExternalSession({
        workspaceId,
        agentKind,
        externalSessionId,
        title
      })
      if (session) onCreated(session)
    } finally {
      if (mountedRef.current) setImporting(null)
    }
  }

  const filterOptions: SegmentedOption<string>[] = [
    { value: 'all', label: t('tools.all'), disabled: busy },
    ...discoveryAdapters.map((entry) => ({
      value: entry.kind,
      label: entry.displayName,
      disabled: busy
    }))
  ]

  return (
    <Modal
      open
      onClose={close}
      title={t('agentModal.importTitle')}
      subtitle={[workspace.name, workspace.path].filter(Boolean).join(' · ')}
      size="md"
      footer={
        <>
          <v-button className="hb-btn hb-btn--secondary hb-btn--md"
            disabled={loadingExternal || busy || !connected}
            onClick={() =>
              void loadExternalSessions(workspaceId, filterKind === 'all' ? undefined : filterKind)
            }
          >
            {loadingExternal ? t('common.refreshing') : t('agentModal.importRefresh')}
          </v-button>
          <v-button className="hb-btn hb-btn--ghost hb-btn--md" disabled={busy} onClick={close}>
            {t('common.close')}
          </v-button>
        </>
      }
    >
      {discoveryAdapters.length > 1 ? (
        <SegmentedControl
          fullWidth
          ariaLabel={t('agentModal.importFilterAria')}
          options={filterOptions}
          value={filterOptions.some((o) => o.value === filterKind) ? filterKind : 'all'}
          onChange={(next) => {
            if (!busy) {
              useAgentsStore.getState().clearError()
              setFilterKind(next)
            }
          }}
        />
      ) : null}

      {loadingExternal && externalSessions.length === 0 ? (
        <EmptyState
          compact
          title={t('agentModal.importLoadingTitle')}
          description={t('agentModal.importLoadingDesc')}
        />
      ) : externalSessions.length === 0 ? (
        <EmptyState
          compact
          title={t('agentModal.importEmptyTitle')}
          description={t('agentModal.importEmptyDesc')}
        />
      ) : (
        <div className="hb-agent-picker">
          {externalSessions.map((item) => {
            const isImporting = importing === item
            return (
              <div key={`${item.agentKind}:${item.externalSessionId}`} className="hb-external-item">
                <div className="hb-external-item__meta">
                  <div className="hb-agent-option__top">
                    <span className="hb-agent-option__name" title={item.title}>
                      {item.title}
                    </span>
                    <div className="hb-agent-option__badges">
                      <Badge variant="neutral">{item.agentKind}</Badge>
                      {item.updatedAtMs ? (
                        <span className="hb-external-item__time hb-tabular">
                          {formatRelativeTime(item.updatedAtMs, nowMs, locale)}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <span className="hb-agent-option__desc" title={item.externalSessionId}>
                    {item.externalSessionId}
                  </span>
                </div>
                <v-button className="hb-btn hb-btn--primary hb-btn--sm"
                  size="sm"
                  disabled={busy || !connected || !supportsStructured}
                  onClick={() => void handleImportExternal(item)}
                >
                  {isImporting ? t('agentModal.importing') : t('agentModal.importButton')}
                </v-button>
              </div>
            )
          })}
        </div>
      )}

      {agentError ? <Banner variant="danger">{agentError}</Banner> : null}
    </Modal>
  )
}
