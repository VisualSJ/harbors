import {
  type AgentCatalogEntry,
  type AgentKind,
  type ExternalAgentSessionSummary,
  type PermissionTier,
  type SessionRecord,
  type WorkspaceInfo
} from '@harbor/contracts'
import { useEffect, useState } from 'react'
import {
  Badge,
  Banner,
  Button,
  EmptyState,
  Modal,
  SegmentedControl,
  useI18n,
  type SegmentedOption
} from '../../design-system/index.js'
import { useAgentsStore } from '../../state-agents/index.js'
import {
  formatRelativeTime,
  pickDefaultCatalogEntry
} from './app-shell-helpers.js'

export interface GlobalProjectLaunchDefaults {
  readonly agent?: AgentKind
  readonly model?: string
  readonly effort?: string
  readonly safetyMode?: PermissionTier
}

export function resolveInstantProjectLaunch(
  catalog: readonly AgentCatalogEntry[],
  globalDefaults: GlobalProjectLaunchDefaults = {}
): {
  readonly agentKind: AgentKind
  readonly model?: string
  readonly effort?: string
  readonly safetyMode?: PermissionTier
} | null {
  const { agent: fallbackAgent, model: fallbackModel, effort: fallbackEffort, safetyMode } = globalDefaults
  const candidates = catalog.filter((entry) => entry.supportsStructured)
  const defaultMatch =
    fallbackAgent &&
    candidates.find((entry) => entry.kind === fallbackAgent && entry.installed)
  if (defaultMatch) {
    return {
      agentKind: defaultMatch.kind,
      ...(fallbackModel ? { model: fallbackModel } : {}),
      ...(fallbackEffort ? { effort: fallbackEffort } : {}),
      ...(safetyMode ? { safetyMode } : {})
    }
  }
  const picked = pickDefaultCatalogEntry(candidates, fallbackAgent)
  if (picked) {
    const matchesGlobal = picked.kind === fallbackAgent
    return {
      agentKind: picked.kind,
      ...(matchesGlobal && fallbackModel ? { model: fallbackModel } : {}),
      ...(matchesGlobal && fallbackEffort ? { effort: fallbackEffort } : {}),
      ...(safetyMode ? { safetyMode } : {})
    }
  }
  // Catalog may still be loading on initial render; fall back to global default or built-in structured kind.
  const rawKind = fallbackAgent || 'codex'
  const knownNonStructured = catalog.some((entry) => entry.kind === rawKind && !entry.supportsStructured)
  if (knownNonStructured) return null
  const matchesGlobal = rawKind === fallbackAgent
  return {
    agentKind: rawKind,
    ...(matchesGlobal && fallbackModel ? { model: fallbackModel } : {}),
    ...(matchesGlobal && fallbackEffort ? { effort: fallbackEffort } : {}),
    ...(safetyMode ? { safetyMode } : {})
  }
}

interface Props {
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
}: Props) {
  const { t, locale } = useI18n()
  const { workspaceId } = workspace
  const [filterKind, setFilterKind] = useState<string>('all')
  const [importing, setImporting] = useState<ExternalAgentSessionSummary | null>(null)
  const localCatalog = useAgentsStore((s) => s.catalog)
  const catalog = remoteCatalog ?? localCatalog
  const structuredCatalog = catalog.filter((entry) => entry.supportsStructured)
  const discoveryAdapters = structuredCatalog.filter((entry) => entry.supportsExternalDiscovery)
  const agentError = useAgentsStore((s) => s.error)
  const externalRows = useAgentsStore((s) => (s.externalWorkspaceId === workspaceId ? s.externalSessions : null))
  const loadingExternal = useAgentsStore((s) => s.loadingExternal && s.externalWorkspaceId === workspaceId)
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
      setImporting(null)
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
          <Button
            variant="secondary"
            disabled={loadingExternal || busy || !connected}
            onClick={() => void loadExternalSessions(workspaceId, filterKind === 'all' ? undefined : filterKind)}
          >
            {loadingExternal ? t('common.refreshing') : t('agentModal.importRefresh')}
          </Button>
          <Button variant="ghost" disabled={busy} onClick={close}>
            {t('common.close')}
          </Button>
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
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busy || !connected || !supportsStructured}
                  onClick={() => void handleImportExternal(item)}
                >
                  {isImporting ? t('agentModal.importing') : t('agentModal.importButton')}
                </Button>
              </div>
            )
          })}
        </div>
      )}

      {agentError ? <Banner variant="danger">{agentError}</Banner> : null}
    </Modal>
  )
}
