import type { AgentKind, ExternalAgentSessionSummary, SessionRecord, WorkspaceInfo } from '@harbor/contracts'
import { useState, type FormEvent } from 'react'
import {
  Badge, Banner, Button, CopyButton, Disclosure, EmptyState, Field, Input, Modal,
  SegmentedControl, Select, Textarea, useI18n, type SegmentedOption
} from '../../design-system/index.js'
import { useAgentsStore } from '../../state-agents/index.js'
import { AgentPicker } from '../../agent-ui/index.js'
import {
  canLaunchAgentSelection, formatRelativeTime, isInstallCommandHint,
  pickDefaultCatalogEntry, resolveDefaultAgentMode
} from './app-shell-helpers.js'

type Mode = 'structured' | 'pty'
type Tab = 'new' | 'import'
interface Props {
  readonly remoteCatalog?: readonly import('@harbor/contracts').AgentCatalogEntry[]
  readonly preferred?: string
  readonly parentId?: string
  readonly workspace: WorkspaceInfo
  readonly open: boolean
  readonly connected: boolean
  readonly nowMs: number
  readonly supports: (mode: Mode) => boolean
  readonly onClose: () => void
  readonly onCreated: (session: SessionRecord) => void
}

// Keyed by workspace in AppShell. A cancelled draft belongs to this project alone.
export function AgentLauncher({ remoteCatalog,preferred, parentId, workspace, open, connected, nowMs, supports, onClose, onCreated }: Props) {
  const { t, locale } = useI18n()
  const { workspaceId } = workspace
  const [tab, setTab] = useState<Tab>('new')
  const [picked, setPicked] = useState<AgentKind>()
  const [chosenMode, setMode] = useState<Mode>()
  const [taskLink,setTaskLink]=useState('current')
  const [prompt, setPrompt] = useState('')
  const [command, setCommand] = useState('')
  const [showAdvancedOptions, setShowAdvancedOptions] = useState(false)
  const [launchingAgent, setLaunchingAgent] = useState(false)
  const [importing, setImporting] = useState<ExternalAgentSessionSummary | null>(null)
  const localCatalog = useAgentsStore(s => s.catalog)
  const catalog=remoteCatalog??localCatalog
  const agentError = useAgentsStore(s => s.error)
  const externalRows = useAgentsStore(s => s.externalWorkspaceId === workspaceId ? s.externalSessions : null)
  const loadingExternal = useAgentsStore(s => s.loadingExternal && s.externalWorkspaceId === workspaceId)
  const loadExternalSessions = useAgentsStore(s => s.loadExternalSessions)
  if (!open) return null

  const busy = launchingAgent || importing !== null
  const externalSessions = externalRows ?? []
  const selectedAgentEntry = pickDefaultCatalogEntry(catalog, picked ?? preferred)
  const defaultMode = selectedAgentEntry ? resolveDefaultAgentMode(selectedAgentEntry) : 'structured'
  const mode = chosenMode === 'pty' && selectedAgentEntry?.supportsPty ? 'pty'
    : chosenMode === 'structured' && selectedAgentEntry?.supportsStructured ? 'structured' : defaultMode
  const hasCustomAdvancedOptions = command.trim().length > 0 || mode !== defaultMode
  const canLaunchAgent = connected && supports(mode) && canLaunchAgentSelection(workspaceId, selectedAgentEntry, command)
  const agentModeOptions = [
    { value: 'structured', label: t('mode.interactiveChat'), disabled: !selectedAgentEntry?.supportsStructured },
    { value: 'pty', label: t('mode.classicTerminal'), disabled: !selectedAgentEntry?.supportsPty }
  ]
  const tabs: SegmentedOption<Tab>[] = [
    { value: 'new', label: t('agentModal.tabNew'), disabled: busy },
    {
      value: 'import', label: t('agentModal.tabImport'), disabled: !!remoteCatalog || busy || !connected || !supports('structured'),
      badge: externalSessions.length > 0 ? <Badge variant="neutral">{externalSessions.length}</Badge> : undefined
    }
  ]

  function close() {
    if (busy) return
    setTab('new')
    setPicked(undefined)
    setMode(undefined)
    setShowAdvancedOptions(command.trim().length > 0)
    onClose()
  }

  function handleAgentModalTabChange(next: Tab) {
    if (busy || tab === next) return
    useAgentsStore.getState().clearError()
    setTab(next)
    // Enumerating CLI history can involve disk I/O. Only request it on explicit import.
    if (next === 'import') void loadExternalSessions(workspaceId)
  }

  async function handleImportExternal(item: ExternalAgentSessionSummary) {
    if (!connected || !supports('structured') || busy || !externalSessions.includes(item)) return
    setImporting(item)
    try {
      const { agentKind, externalSessionId, title } = item
      const session = await useAgentsStore.getState().importExternalSession({
        workspaceId, agentKind, externalSessionId, title
      })
      if (session) onCreated(session)
    } finally {
      setImporting(null)
    }
  }

  async function handleCreateAgentSubmit(event: FormEvent) {
    event.preventDefault()
    if (!canLaunchAgent || !selectedAgentEntry || busy) return
    setLaunchingAgent(true)
    try {
      const [commandOverride, ...args] = command.trim().split(/\s+/)
      const session = await useAgentsStore.getState().createAgent({
        workspaceId, createdBySessionId: parentId, agentKind: selectedAgentEntry.kind, mode,
        taskId:parentId&&taskLink==='none'?null:undefined,
        initialPrompt: prompt.trim() || undefined,
        commandOverride: commandOverride || undefined,
        argsOverride: args.length ? args : undefined
      })
      if (session) onCreated(session)
    } finally {
      setLaunchingAgent(false)
    }
  }

  return (
    <Modal
      open
      onClose={close}
      title={t(parentId ? 'bot.startWorker' : 'agentModal.title')}
      subtitle={t('agentModal.subtitle', { name: workspace.name })}
      size="md"
      onSubmit={tab === 'new' ? (e) => void handleCreateAgentSubmit(e) : undefined}
      footer={
        tab === 'new' ? (
          <>
            <Button variant="ghost" disabled={busy} onClick={close}>
              {t('common.cancel')}
            </Button>
            <Button variant="primary" type="submit" disabled={!canLaunchAgent || busy}>
              {launchingAgent ? t('agentModal.launching') : t('agentModal.title')}
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="secondary"
              disabled={loadingExternal || busy || !connected}
              onClick={() => void loadExternalSessions(workspaceId)}
            >
              {loadingExternal ? t('common.refreshing') : t('agentModal.importRefresh')}
            </Button>
            <Button
              variant="ghost"
              disabled={busy}
              onClick={close}
            >
              {t('common.close')}
            </Button>
          </>
        )
      }
    >
      {!parentId && <SegmentedControl
        fullWidth
        ariaLabel={t('agentModal.modeAria')}
        options={tabs}
        value={tab}
        onChange={handleAgentModalTabChange}
      />}

      {tab === 'import' ? (
        loadingExternal && externalSessions.length === 0 ? (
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
                    disabled={busy || !connected || !supports('structured')}
                    onClick={() => void handleImportExternal(item)}
                  >
                    {isImporting ? t('agentModal.importing') : t('agentModal.importButton')}
                  </Button>
                </div>
              )
            })}
          </div>
        )
      ) : (
        <>
          <Field label={t('agentModal.agentLabel')} required>
            <AgentPicker catalog={catalog} selected={selectedAgentEntry}
              label={t('agentModal.pickerAria')} onSelect={entry => {
                setPicked(entry.kind)
                setMode(undefined)
              }} />
          </Field>

          {selectedAgentEntry && !selectedAgentEntry.installed ? (
            <Banner
              variant="info"
              title={t('agentModal.notInstalledTitle', { name: selectedAgentEntry.displayName })}
            >
              {selectedAgentEntry.installHint && isInstallCommandHint(selectedAgentEntry.installHint) ? (
                <>
                  <div className="hb-install-cmd">
                    <code className="hb-install-cmd__code">{selectedAgentEntry.installHint}</code>
                    <CopyButton
                      text={selectedAgentEntry.installHint}
                      size="sm"
                      variant="secondary"
                      ariaLabel={t('agentModal.copyInstallCmdAria', {
                        name: selectedAgentEntry.displayName
                      })}
                    />
                  </div>
                  <p className="hb-install-cmd__note">{t('agentModal.installCmdNote')}</p>
                </>
              ) : selectedAgentEntry.installHint ? (
                <>
                  <span>{selectedAgentEntry.installHint}</span>
                  {selectedAgentEntry.defaultCommand ? (
                    <div className="hb-install-cmd">
                      <code className="hb-install-cmd__code">{selectedAgentEntry.defaultCommand}</code>
                      <CopyButton
                        text={selectedAgentEntry.defaultCommand}
                        size="sm"
                        variant="secondary"
                        ariaLabel={t('agentModal.copyBinaryAria', {
                          name: selectedAgentEntry.displayName
                        })}
                      />
                    </div>
                  ) : null}
                </>
              ) : (
                <span>
                  {t('agentModal.installFallbackPrefix')}
                  <code>{selectedAgentEntry.defaultCommand}</code>
                  {t('agentModal.installFallbackSuffix')}
                </span>
              )}
            </Banner>
          ) : null}

          {parentId&&mode==='structured'&&<Select ariaLabel={locale==='zh'?'关联任务':'Task link'} value={taskLink}
            options={[{value:'current',label:locale==='zh'?'关联当前任务（如有）':'Link current task if present'},
              {value:'none',label:locale==='zh'?'独立工作，不关联任务':'Independent work'}]}
            onValueChange={setTaskLink}/>}
          <Field
            label={t('agentModal.firstMessageLabel')}
            htmlFor="hb-agent-prompt"
            hint={t('agentModal.firstMessageHint')}
          >
            <Textarea
              id="hb-agent-prompt"
              autoResize
              rows={2}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder={t('agentModal.firstMessagePlaceholder')}
            />
          </Field>

          <Disclosure
            variant="card"
            open={showAdvancedOptions}
            onOpenChange={setShowAdvancedOptions}
            summary={t('agentModal.advancedOptions')}
            trailing={
              hasCustomAdvancedOptions ? (
                <Badge variant="accent">{t('agentModal.customBadge')}</Badge>
              ) : undefined
            }
          >
            <Field
              label={t('agentModal.interactionModeLabel')}
              htmlFor="hb-agent-mode"
              hint={
                selectedAgentEntry && !selectedAgentEntry.supportsStructured
                  ? t('agentModal.ptyOnlyHint', { name: selectedAgentEntry.displayName })
                  : undefined
              }
            >
              <Select
                id="hb-agent-mode"
                value={mode}
                onValueChange={(nextValue) => setMode(nextValue === 'pty' ? 'pty' : 'structured')}
                options={agentModeOptions}
                disabled={!selectedAgentEntry}
              />
            </Field>

            <Field
              label={t('agentModal.commandOverrideLabel')}
              htmlFor="hb-agent-cmd"
              hint={
                selectedAgentEntry
                  ? t('agentModal.commandOverrideDefaultHint', {
                      cmd: selectedAgentEntry.defaultCommand
                    })
                  : t('agentModal.commandOverrideFallbackHint')
              }
            >
              <Input
                id="hb-agent-cmd"
                monospace
                value={command}
                onChange={(e) => setCommand(e.target.value)}
                placeholder={t('agentModal.commandOverridePlaceholder')}
              />
            </Field>
          </Disclosure>
        </>
      )}

      {agentError ? <Banner variant="danger">{agentError}</Banner> : null}
    </Modal>
  )
}
