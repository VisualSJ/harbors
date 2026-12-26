import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent
} from 'react'
import {
  HARBOR_VERSION,
  matchCliCompatibilityProfile,
  MAX_HARBOR_AGENT_PACKAGE_BYTES,
  enginePermissionChoices,
  resolveDefaults,
  type AgentCatalogEntry,
  type AgentPluginDiagnostic,
  type AgentPluginOnlineUpdateEntry,
  type AgentPluginRejectReason,
  type DefaultsRow,
  type PermissionTier
} from '@harbor/contracts'
import { pickDefaultCatalogEntry, RunDefaultsForm } from '../../agent-ui/index.js'
import {
  connectForm, Badge,
  Banner,
  CircleAlertIcon,
  ConfirmDialog,
  CopyButton,
  DownloadIcon,
  FolderIcon,
  GlobeIcon,
  LinkIcon,
  PlusIcon,
  RefreshIcon,
  RotateCcwIcon,
  SCOPE_ICON_KEYS,
  SCOPE_ICONS,
  TrashIcon,
  useI18n,
  type I18nKey,
  type ScopeIconKey
} from '../../design-system/index.js'
import type { SettingsPageProps } from '../../plugin-api/index.js'
import { useAgentsStore } from '../../state-agents/index.js'
import { DefaultsContext, settings, useDefaults } from '../../state-settings/index.js'
import { useWorkspacesStore } from '../../state-workspaces/index.js'
import './agent.css'

const SAFE_ICON_ALLOWLIST = new Set<string>(SCOPE_ICON_KEYS)

function resolveSafeAdapterIconKey(icon: string | undefined, kind: string): ScopeIconKey {
  if (typeof icon === 'string' && SAFE_ICON_ALLOWLIST.has(icon)) {
    return icon as ScopeIconKey
  }
  switch (kind) {
    case 'antigravity':
      return 'sparkles'
    case 'codex':
      return 'code'
    case 'claude':
      return 'brain'
    case 'acp':
      return 'workflow'
    case 'generic':
      return 'terminal'
    default:
      return 'cpu'
  }
}

function readFileAsBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = reader.result
      if (typeof result !== 'string') {
        reject(new Error('Failed to read package file as Data URL'))
        return
      }
      const commaIdx = result.indexOf(',')
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result)
    }
    reader.onerror = () => {
      reject(reader.error ?? new Error('Failed to read package file'))
    }
    reader.readAsDataURL(file)
  })
}

export function joinBrowseChildPath(parentPath: string, childName: string): string {
  const usesBackslash = parentPath.includes('\\') || /^[A-Za-z]:$/.test(parentPath)
  const sep = usesBackslash ? '\\' : '/'
  if (parentPath.endsWith('/') || parentPath.endsWith('\\')) {
    return `${parentPath}${childName}`
  }
  return `${parentPath}${sep}${childName}`
}

function reasonLabelKey(reason: AgentPluginRejectReason): I18nKey {
  switch (reason) {
    case 'incompatible_plugin_too_old':
      return 'prefs.adaptersReasonPluginOld'
    case 'incompatible_host_too_old':
      return 'prefs.adaptersReasonHostOld'
    case 'load_error':
      return 'prefs.adaptersReasonLoadError'
    default:
      return 'prefs.adaptersReasonManifest'
  }
}

function reasonBadgeVariant(reason: AgentPluginRejectReason): 'warning' | 'danger' {
  return reason === 'incompatible_plugin_too_old' || reason === 'incompatible_host_too_old'
    ? 'warning'
    : 'danger'
}

function folderTailName(dirPath: string): string {
  const parts = dirPath.split(/[\\/]+/).filter(Boolean)
  return parts[parts.length - 1] ?? dirPath
}

interface PendingRemoveTarget {
  readonly key: string
  readonly id?: string
  readonly name: string
  readonly linked: boolean
  readonly restoreBuiltin?: boolean
  readonly builtinVersion?: string
}

export function AgentAdaptersPage({
  target,
  status,
  drafts
}: SettingsPageProps & { drafts?: Map<string, DefaultsRow> }) {
  const { locale, t } = useI18n()
  const host = target

  const localDefaults = useContext(DefaultsContext)
  const remoteDefaults = useDefaults(host ? host : localDefaults ? '' : 'standalone', host)
  const activeDefaults = host ? remoteDefaults : (localDefaults ?? remoteDefaults)

  const hostState = useAgentsStore((s) => s.pluginsByHost[host || ''])
  const fallbackCatalog = useAgentsStore((s) => s.catalog)
  const loadPlugins = useAgentsStore((s) => s.loadPlugins)
  const installPluginLink = useAgentsStore((s) => s.installPluginLink)
  const installPluginPackage = useAgentsStore((s) => s.installPluginPackage)
  const checkPluginUpdates = useAgentsStore((s) => s.checkPluginUpdates)
  const installOnlinePlugin = useAgentsStore((s) => s.installOnlinePlugin)
  const uninstallPlugin = useAgentsStore((s) => s.uninstallPlugin)
  const listDirectories = useWorkspacesStore((s) => s.listDirectories)

  const [showAddFolder, setShowAddFolder] = useState(false)
  const [folderPath, setFolderPath] = useState('')
  const [actionBusy, setActionBusy] = useState(false)
  const [installingPkg, setInstallingPkg] = useState(false)
  const [checkingUpdates, setCheckingUpdates] = useState(false)
  const [updatingPluginId, setUpdatingPluginId] = useState<string | null>(null)
  const [settingDefaultAgent, setSettingDefaultAgent] = useState<string | null>(null)
  const [expandedPlugins, setExpandedPlugins] = useState<ReadonlySet<string>>(() => new Set())
  const [expandedCompatKinds, setExpandedCompatKinds] = useState<ReadonlySet<string>>(() => new Set())
  const [formStatuses, setFormStatuses] = useState<
    Readonly<Record<string, { readonly dirty: boolean; readonly busy: boolean }>>
  >({})
  const [checkedOnlineOnce, setCheckedOnlineOnce] = useState(false)
  const [actionError, setActionError] = useState('')
  const [pendingRemove, setPendingRemove] = useState<PendingRemoveTarget | null>(null)
  const purgeId = useId()
  const [purgeData, setPurgeData] = useState(false)

  const [browsing, setBrowsing] = useState(false)
  const [browseDir, setBrowseDir] = useState<{
    readonly path: string
    readonly parent: string | null
    readonly directories: readonly string[]
  } | null>(null)
  const [browseLoading, setBrowseLoading] = useState(false)

  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const mountedRef = useRef(true)
  const hostRef = useRef(host)
  hostRef.current = host
  const folderPathRef = useRef(folderPath)
  folderPathRef.current = folderPath
  const browseSeqRef = useRef(0)
  const actionSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    browseSeqRef.current += 1
    actionSeqRef.current += 1
    setActionBusy(false)
    setInstallingPkg(false)
    setCheckingUpdates(false)
    setUpdatingPluginId(null)
    setSettingDefaultAgent(null)
    setExpandedPlugins(new Set())
    setExpandedCompatKinds(new Set())
    setFormStatuses({})
    setCheckedOnlineOnce(false)
    setActionError('')
    setShowAddFolder(false)
    setBrowsing(false)
    setBrowseLoading(false)
    setBrowseDir(null)
    setPendingRemove(null)
    setPurgeData(false)
  }, [host])

  const anyFormDirty = useMemo(() => {
    if (Object.values(formStatuses).some((item) => item.dirty)) return true
    if (drafts) {
      const prefix = `agent:${host ? `@${host}/` : ''}`
      for (const key of drafts.keys()) {
        if (key.startsWith(prefix)) {
          const rest = key.slice(prefix.length)
          if (host || !rest.startsWith('@')) return true
        }
      }
    }
    return false
  }, [formStatuses, drafts, host])

  const anyFormBusy = useMemo(
    () => Object.values(formStatuses).some((item) => item.busy),
    [formStatuses]
  )

  useEffect(() => {
    status(
      anyFormDirty,
      actionBusy || checkingUpdates || settingDefaultAgent !== null || anyFormBusy
    )
  }, [status, anyFormDirty, actionBusy, checkingUpdates, settingDefaultAgent, anyFormBusy])

  useEffect(() => {
    void loadPlugins(host)
  }, [host, loadPlugins])

  const snapshot = hostState?.snapshot ?? null
  const loading = hostState?.loading ?? false
  const loadError = hostState?.error ?? null
  const canManageLocal = Boolean(snapshot?.canManageLocal)
  const catalog: readonly AgentCatalogEntry[] = snapshot?.catalog ?? (host ? [] : fallbackCatalog)
  const structuredCatalog = useMemo(
    () => catalog.filter((entry) => entry.supportsStructured),
    [catalog]
  )
  const rejected: readonly AgentPluginDiagnostic[] = snapshot?.rejected ?? []
  const onlineUpdates: readonly AgentPluginOnlineUpdateEntry[] = snapshot?.updates ?? []

  const defaultsData = activeDefaults?.data
  const defaultsRows = useMemo(
    () => (Array.isArray(defaultsData?.rows) ? defaultsData.rows : []),
    [defaultsData]
  )
  const globalRow = useMemo(
    () => defaultsRows.find((row) => row.scope === 'global' && row.id === ''),
    [defaultsRows]
  )
  const effectiveDefaultAgent =
    globalRow?.values.agent ?? pickDefaultCatalogEntry(structuredCatalog)?.kind

  const handleDiscoverModels = useCallback(
    (kind: string, signal: AbortSignal) => settings.discoverModels(host, kind, signal),
    [host]
  )

  const handleSaveDefaults = useCallback(
    (row: DefaultsRow) => settings.save(row, host),
    [host]
  )

  const handleSetDefaultAgent = async (kind: string) => {
    if (!kind || actionBusy || settingDefaultAgent !== null) return
    const seq = ++actionSeqRef.current
    const activeHost = host
    const baseVersion = globalRow?.version ?? 0
    setActionError('')
    setSettingDefaultAgent(kind)
    const res = await settings.save(
      {
        scope: 'global',
        id: '',
        version: baseVersion,
        values: { agent: kind }
      },
      activeHost
    )
    if (!mountedRef.current || seq !== actionSeqRef.current || hostRef.current !== activeHost) {
      return
    }
    setSettingDefaultAgent(null)
    if (!res.ok) {
      setActionError(res.error.code === 'CONFLICT' ? t('prefs.conflict') : res.error.message)
      activeDefaults?.reload()
      return
    }
    activeDefaults?.reload()
  }

  const toggleExpanded = (kind: string) => {
    setExpandedPlugins((prev) => {
      const next = new Set(prev)
      if (next.has(kind)) next.delete(kind)
      else next.add(kind)
      return next
    })
  }

  const toggleCompatExpanded = (kind: string) => {
    setExpandedCompatKinds((prev) => {
      const next = new Set(prev)
      if (next.has(kind)) next.delete(kind)
      else next.add(kind)
      return next
    })
  }

  const updateFormStatus = useCallback((kind: string, dirty: boolean, formBusy: boolean) => {
    setFormStatuses((prev) => {
      const existing = prev[kind]
      if (existing && existing.dirty === dirty && existing.busy === formBusy) return prev
      return { ...prev, [kind]: { dirty, busy: formBusy } }
    })
  }, [])

  const updatesById = useMemo(() => {
    const map = new Map<string, AgentPluginOnlineUpdateEntry>()
    for (const item of onlineUpdates) {
      map.set(item.id, item)
    }
    return map
  }, [onlineUpdates])

  const availableUpdateCount = useMemo(
    () =>
      onlineUpdates.filter(
        (u) => u.status === 'update_available' || u.status === 'available_install'
      ).length,
    [onlineUpdates]
  )

  const uninstalledOnlineEntries = useMemo(() => {
    const loadedIds = new Set(catalog.map((c) => c.kind))
    return onlineUpdates.filter((u) => !loadedIds.has(u.id))
  }, [catalog, onlineUpdates])

  const openDirectoryBrowser = async (targetPath?: string) => {
    const seq = ++browseSeqRef.current
    const activeHost = host
    setBrowseLoading(true)
    const res = await listDirectories(targetPath, undefined, undefined, activeHost)
    if (!mountedRef.current || seq !== browseSeqRef.current || hostRef.current !== activeHost) return
    setBrowseLoading(false)
    if (res.ok) {
      setBrowsing(true)
      setBrowseDir({
        path: res.value.path,
        parent: res.value.parent,
        directories: res.value.directories
      })
      if (!folderPathRef.current.trim()) {
        setFolderPath(res.value.path)
      }
    } else {
      setActionError(res.error.message)
    }
  }

  const handleMountFolder = async (event: FormEvent) => {
    event.preventDefault()
    const trimmed = folderPath.trim()
    if (!trimmed || actionBusy) return
    const seq = ++actionSeqRef.current
    const activeHost = host
    setActionError('')
    setActionBusy(true)
    const res = await installPluginLink(trimmed, activeHost)
    if (!mountedRef.current || seq !== actionSeqRef.current || hostRef.current !== activeHost) return
    setActionBusy(false)
    if (!res.ok) {
      setActionError(res.error.message)
      return
    }
    setFolderPath('')
    setBrowsing(false)
    setShowAddFolder(false)
  }

  const handlePackageFileSelected = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || actionBusy) return
    if (file.size > MAX_HARBOR_AGENT_PACKAGE_BYTES) {
      setActionError(t('prefs.adaptersPackageTooLarge'))
      return
    }
    const seq = ++actionSeqRef.current
    const activeHost = host
    setActionError('')
    setActionBusy(true)
    setInstallingPkg(true)
    try {
      const base64 = await readFileAsBase64(file)
      if (!mountedRef.current || seq !== actionSeqRef.current || hostRef.current !== activeHost) {
        return
      }
      const res = await installPluginPackage(base64, activeHost)
      if (!mountedRef.current || seq !== actionSeqRef.current || hostRef.current !== activeHost) {
        return
      }
      if (!res.ok) {
        setActionError(res.error.message)
      }
    } catch (cause) {
      if (mountedRef.current && seq === actionSeqRef.current && hostRef.current === activeHost) {
        setActionError(cause instanceof Error ? cause.message : String(cause))
      }
    } finally {
      if (mountedRef.current && seq === actionSeqRef.current && hostRef.current === activeHost) {
        setInstallingPkg(false)
        setActionBusy(false)
      }
    }
  }

  const handleCheckOnlineUpdates = async () => {
    if (checkingUpdates || actionBusy) return
    const seq = ++actionSeqRef.current
    const activeHost = host
    setActionError('')
    setCheckingUpdates(true)
    const res = await checkPluginUpdates(activeHost)
    if (!mountedRef.current || seq !== actionSeqRef.current || hostRef.current !== activeHost) return
    setCheckingUpdates(false)
    if (!res.ok) {
      setActionError(res.error.message)
      return
    }
    setCheckedOnlineOnce(true)
  }

  const handleInstallOnline = async (entry: AgentPluginOnlineUpdateEntry) => {
    const pluginId = entry.id
    if (!pluginId || actionBusy) return
    const seq = ++actionSeqRef.current
    const activeHost = host
    setActionError('')
    setActionBusy(true)
    setUpdatingPluginId(pluginId)
    const res = await installOnlinePlugin(entry, activeHost)
    if (!mountedRef.current || seq !== actionSeqRef.current || hostRef.current !== activeHost) return
    setUpdatingPluginId(null)
    setActionBusy(false)
    if (!res.ok) {
      setActionError(res.error.message)
    }
  }

  const handleRemovePlugin = async (idOrPath: string, shouldPurgeData: boolean) => {
    if (!idOrPath || actionBusy) return
    const seq = ++actionSeqRef.current
    const activeHost = host
    setActionError('')
    setActionBusy(true)
    setPendingRemove(null)
    setPurgeData(false)
    const res = await uninstallPlugin(idOrPath, activeHost, { purgeData: shouldPurgeData })
    if (!mountedRef.current || seq !== actionSeqRef.current || hostRef.current !== activeHost) return
    setActionBusy(false)
    if (!res.ok) {
      setActionError(res.error.message)
    }
  }

  const hostBaselineVersion = snapshot?.harborVersion ?? HARBOR_VERSION

  return (
    <div className="hb-pref-form hb-adapters-page">
      <p>{t('prefs.adaptersDesc')}</p>

      <div className="hb-adapters-toolbar">
        <div className="hb-adapters-toolbar__meta">
          {snapshot ? (
            <Badge variant="neutral">
              {t('prefs.adaptersContract', {
                harborVersion: snapshot.harborVersion,
                apiVersion: snapshot.hostApiVersion
              })}
            </Badge>
          ) : null}
          {canManageLocal && snapshot?.agentsDir ? (
            <div className="hb-adapters-dir-pill">
              <FolderIcon size={13} aria-hidden />
              <span className="hb-adapters-dir-pill__label">{t('prefs.adaptersManagedDir')}:</span>
              <code className="hb-adapters-dir-pill__code">{snapshot.agentsDir}</code>
              <CopyButton size="sm" variant="ghost" text={snapshot.agentsDir} />
            </div>
          ) : null}
        </div>

        <div className="hb-adapters-toolbar__actions">
          {canManageLocal ? (
            <>
              <input
                ref={fileInputRef}
                type="file"
                accept=".harbor-agent"
                className="hb-adapters-file-input"
                aria-label={t('prefs.adaptersInstallPackage')}
                onChange={(e) => void handlePackageFileSelected(e)}
              />
              <v-button className="hb-btn hb-btn--primary hb-btn--sm"
                size="sm"
                disabled={actionBusy || checkingUpdates}
                onClick={() => {
                  setActionError('')
                  fileInputRef.current?.click()
                }}
              >
                <DownloadIcon size={14} aria-hidden />
                {installingPkg
                  ? t('prefs.adaptersInstallingPackage')
                  : t('prefs.adaptersInstallPackage')}
              </v-button>
              <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
                size="sm"
                disabled={actionBusy || checkingUpdates}
                onClick={() => void handleCheckOnlineUpdates()}
              >
                <GlobeIcon size={14} aria-hidden />
                {checkingUpdates
                  ? t('prefs.adaptersCheckingUpdates')
                  : t('prefs.adaptersCheckUpdates')}
              </v-button>
              <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
                size="sm"
                disabled={actionBusy || checkingUpdates}
                onClick={() => {
                  setActionError('')
                  setShowAddFolder((prev) => !prev)
                  if (showAddFolder) setBrowsing(false)
                }}
              >
                <PlusIcon size={14} aria-hidden />
                {t('prefs.adaptersAddFolder')}
              </v-button>
            </>
          ) : null}
          <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
            size="sm"
            disabled={loading || actionBusy || checkingUpdates}
            onClick={() => {
              setActionError('')
              void loadPlugins(host, { reload: true })
            }}
          >
            <RefreshIcon size={14} aria-hidden />
            {loading ? t('prefs.adaptersRescanning') : t('prefs.adaptersRescan')}
          </v-button>
        </div>
      </div>

      {!canManageLocal && snapshot ? (
        <Banner variant="info" layout="strip">
          {t('prefs.adaptersReadonlyHost')}
        </Banner>
      ) : null}

      {checkedOnlineOnce && !actionError && !loadError ? (
        <Banner variant={availableUpdateCount > 0 ? 'info' : 'success'} layout="strip">
          {availableUpdateCount > 0
            ? t('prefs.adaptersUpdatesAvailable', { count: availableUpdateCount })
            : t('prefs.adaptersUpToDate')}
        </Banner>
      ) : null}

      {canManageLocal && showAddFolder ? (
        <form ref={connectForm} className="hb-adapters-mount-box" onSubmit={(e) => void handleMountFolder(e)}>
          <div className="hb-adapters-mount-box__row">
            <v-input className="hb-input"
              value={folderPath}
              disabled={actionBusy}
              placeholder={t('prefs.adaptersFolderPlaceholder')}
              aria-label={t('prefs.adaptersAddFolder')}
              oninput={(e) => setFolderPath(e.detail.value)}
            />
            <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
              size="sm"
              disabled={actionBusy || browseLoading}
              onClick={() => void openDirectoryBrowser(browseDir?.path)}
            >
              <FolderIcon size={13} aria-hidden />
              {t('prefs.adaptersBrowse')}
            </v-button>
            <v-button className="hb-btn hb-btn--primary hb-btn--sm"
              size="sm"
              type="submit"
              disabled={actionBusy || !folderPath.trim()}
            >
              {t('prefs.adaptersMount')}
            </v-button>
            <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
              size="sm"
              disabled={actionBusy}
              onClick={() => {
                setShowAddFolder(false)
                setBrowsing(false)
                setActionError('')
              }}
            >
              {t('common.cancel')}
            </v-button>
          </div>

          {browsing && browseDir ? (
            <div className="hb-adapters-browser">
              <div className="hb-adapters-browser__header">
                <code>{browseDir.path}</code>
                <div className="hb-adapters-browser__nav">
                  {browseDir.parent ? (
                    <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                      size="sm"
                      disabled={browseLoading}
                      onClick={() => void openDirectoryBrowser(browseDir.parent!)}
                    >
                      {t('prefs.adaptersParentDir')}
                    </v-button>
                  ) : null}
                  <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
                    size="sm"
                    onClick={() => {
                      setFolderPath(browseDir.path)
                      setBrowsing(false)
                    }}
                  >
                    {t('prefs.adaptersUseCurrentDir')}
                  </v-button>
                </div>
              </div>
              {browseDir.directories.length > 0 ? (
                <div className="hb-adapters-browser__list">
                  {browseDir.directories.map((dirName) => {
                    const childPath = joinBrowseChildPath(browseDir.path, dirName)
                    return (
                      <v-button
                        key={dirName}
                        type="button"
                        className="hb-adapters-browser__item"
                        onClick={() => {
                          setFolderPath(childPath)
                          void openDirectoryBrowser(childPath)
                        }}
                      >
                        <FolderIcon size={13} aria-hidden />
                        <span>{dirName}</span>
                      </v-button>
                    )
                  })}
                </div>
              ) : null}
            </div>
          ) : null}
        </form>
      ) : null}

      {actionError || loadError ? (
        <Banner variant="danger">{actionError || loadError}</Banner>
      ) : null}

      {rejected.length > 0 ? (
        <section
          className="hb-adapters-section"
          aria-label={t('prefs.adaptersRejectedTitle', { count: rejected.length })}
        >
          <h3 className="hb-adapters-section__title hb-adapters-section__title--warning">
            <CircleAlertIcon size={15} aria-hidden />
            <span>{t('prefs.adaptersRejectedTitle', { count: rejected.length })}</span>
          </h3>
          <div className="hb-adapters-list">
            {rejected.map((diag) => {
              const title = diag.displayName ?? diag.id ?? folderTailName(diag.pluginDir)
              const removeKey = diag.id ?? diag.pluginDir
              const isLinked = diag.pluginSource === 'linked'
              return (
                <article
                  key={`${diag.pluginSource}:${diag.pluginDir}`}
                  className="hb-adapter-card hb-adapter-card--rejected"
                >
                  <div className="hb-adapter-card__header">
                    <div className="hb-adapter-card__title-group">
                      <span className="hb-adapter-card__name">{title}</span>
                      {diag.id && diag.displayName ? (
                        <code className="hb-adapter-card__id">{diag.id}</code>
                      ) : null}
                      {diag.version ? <Badge variant="neutral">v{diag.version}</Badge> : null}
                      {diag.adapterApiVersion ? (
                        <Badge variant="neutral">API {diag.adapterApiVersion}</Badge>
                      ) : null}
                      <Badge variant={reasonBadgeVariant(diag.reason)}>
                        {t(reasonLabelKey(diag.reason))}
                      </Badge>
                      {isLinked ? (
                        <Badge variant="accent">
                          <LinkIcon size={11} aria-hidden /> {t('prefs.adaptersSourceLinked')}
                        </Badge>
                      ) : null}
                    </div>
                    {canManageLocal ? (
                      <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                        size="sm"
                        disabled={actionBusy}
                        onClick={() => {
                          setPurgeData(false)
                          setPendingRemove({
                            key: removeKey,
                            id: diag.id,
                            name: title,
                            linked: isLinked
                          })
                        }}
                      >
                        <TrashIcon size={13} aria-hidden />
                        {isLinked ? t('prefs.adaptersUnlink') : t('prefs.adaptersRemove')}
                      </v-button>
                    ) : null}
                  </div>

                  <p className="hb-adapter-card__reason">{diag.message}</p>
                  <code className="hb-adapter-card__path">{diag.pluginDir}</code>

                  {diag.upgradeHint ? (
                    <div className="hb-adapter-card__cmd">
                      <span className="hb-adapter-card__cmd-label">
                        {t('prefs.adaptersUpgradeCmd')}
                      </span>
                      <code>{diag.upgradeHint}</code>
                      <CopyButton size="sm" variant="secondary" text={diag.upgradeHint} />
                    </div>
                  ) : null}
                </article>
              )
            })}
          </div>
        </section>
      ) : null}

      <section
        className="hb-adapters-section"
        aria-label={t('prefs.adaptersLoadedTitle', { count: catalog.length })}
      >
        <h3 className="hb-adapters-section__title">
          <span>{t('prefs.adaptersLoadedTitle', { count: catalog.length })}</span>
        </h3>
        <div className="hb-adapters-list">
          {catalog.map((entry) => {
            const isPlugin = entry.source === 'plugin'
            const isLinked = entry.pluginSource === 'linked'
            const hasBuiltinOverride = !isPlugin && entry.hasOverride === true
            const effectiveVersion = entry.version ?? hostBaselineVersion
            const builtinVersion = entry.builtinVersion ?? hostBaselineVersion
            const onlineUpdate = updatesById.get(entry.kind)
            const IconComponent = SCOPE_ICONS[resolveSafeAdapterIconKey(entry.icon, entry.kind)]
            const desc =
              locale === 'zh' ? entry.descriptionZh ?? entry.description : entry.description
            return (
              <article key={entry.kind} className="hb-adapter-card">
                <div className="hb-adapter-card__header">
                  <div className="hb-adapter-card__title-group">
                    <span className="hb-adapter-card__icon" aria-hidden>
                      <IconComponent size={15} strokeWidth={1.75} aria-hidden />
                    </span>
                    <span className="hb-adapter-card__name">{entry.displayName}</span>
                    <code className="hb-adapter-card__id">{entry.kind}</code>
                    {!isPlugin ? (
                      hasBuiltinOverride ? (
                        <Badge variant="accent">
                          {t('prefs.adaptersSourceHotUpdated', {
                            version: effectiveVersion,
                            builtinVersion
                          })}
                        </Badge>
                      ) : (
                        <Badge variant="neutral">
                          {t('prefs.adaptersSourceBuiltinVersion', {
                            version: effectiveVersion
                          })}
                        </Badge>
                      )
                    ) : isLinked ? (
                      <>
                        <Badge variant="accent">{t('prefs.adaptersSourceLinked')}</Badge>
                        <Badge variant="neutral">
                          v{entry.version ?? '0.1.0'} · API {entry.adapterApiVersion ?? '1.0'}
                        </Badge>
                      </>
                    ) : (
                      <Badge variant="accent">
                        {t('prefs.adaptersSourceCustom', {
                          version: entry.version ?? '0.1.0',
                          api: entry.adapterApiVersion ?? '1.0'
                        })}
                      </Badge>
                    )}
                    {entry.supportsStructured && entry.kind === effectiveDefaultAgent ? (
                      <Badge variant="accent">{t('prefs.adaptersDefaultBadge')}</Badge>
                    ) : null}
                    {entry.supportsStructured ? (
                      <Badge variant="neutral">{t('prefs.adaptersModeChat')}</Badge>
                    ) : null}
                    {entry.supportsPty ? (
                      <Badge variant="neutral">{t('prefs.adaptersModePty')}</Badge>
                    ) : null}
                    <Badge variant={entry.installed ? 'success' : 'neutral'}>
                      {entry.installed
                        ? t('agentModal.installedBadge')
                        : t('agentModal.notInstalledBadge')}
                    </Badge>
                  </div>

                  <div className="hb-adapter-card__actions">
                    {entry.supportsStructured &&
                    entry.installed &&
                    entry.kind !== effectiveDefaultAgent ? (
                      <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
                        size="sm"
                        disabled={actionBusy || settingDefaultAgent !== null}
                        onClick={() => void handleSetDefaultAgent(entry.kind)}
                      >
                        {t('prefs.adaptersSetDefault')}
                      </v-button>
                    ) : null}

                    {canManageLocal ? (
                      <>
                        {onlineUpdate?.status === 'update_available' ? (
                          <v-button className="hb-btn hb-btn--primary hb-btn--sm"
                            size="sm"
                            disabled={actionBusy}
                            onClick={() => void handleInstallOnline(onlineUpdate)}
                          >
                            <DownloadIcon size={13} aria-hidden />
                            {updatingPluginId === entry.kind
                              ? t('prefs.adaptersInstallingPackage')
                              : t('prefs.adaptersHotUpdateTo', {
                                  version: onlineUpdate.remoteVersion
                                })}
                          </v-button>
                        ) : null}

                        {hasBuiltinOverride ? (
                          <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
                            size="sm"
                            disabled={actionBusy}
                            onClick={() => {
                              setPurgeData(false)
                              setPendingRemove({
                                key: entry.kind,
                                id: entry.kind,
                                name: entry.displayName,
                                linked: isLinked,
                                restoreBuiltin: true,
                                builtinVersion
                              })
                            }}
                          >
                            <RotateCcwIcon size={13} aria-hidden />
                            {t('prefs.adaptersRestoreBuiltin')}
                          </v-button>
                        ) : isPlugin ? (
                          <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                            size="sm"
                            disabled={actionBusy}
                            onClick={() => {
                              setPurgeData(false)
                              setPendingRemove({
                                key: entry.kind,
                                id: entry.kind,
                                name: entry.displayName,
                                linked: isLinked
                              })
                            }}
                          >
                            <TrashIcon size={13} aria-hidden />
                            {isLinked ? t('prefs.adaptersUnlink') : t('prefs.adaptersRemove')}
                          </v-button>
                        ) : null}
                      </>
                    ) : null}
                  </div>
                </div>

                <p className="hb-adapter-card__desc">{desc}</p>

                {onlineUpdate &&
                (onlineUpdate.status === 'incompatible_host_too_old' ||
                  onlineUpdate.status === 'incompatible_plugin_too_old') ? (
                  <p className="hb-adapter-card__compat-warn">
                    <CircleAlertIcon size={13} aria-hidden />
                    <span>
                      {t('prefs.adaptersHostUpgradeNeeded', {
                        message: onlineUpdate.message ?? `v${onlineUpdate.remoteVersion}`
                      })}
                    </span>
                  </p>
                ) : null}

                {entry.pluginDir && canManageLocal ? (
                  <code className="hb-adapter-card__path">{entry.pluginDir}</code>
                ) : null}

                {(() => {
                  const cliCompat = entry.cliCompatibility
                  const matchedProfile = cliCompat
                    ? (cliCompat.profiles.find((p) => p.id === entry.matchedCliProfileId) ??
                        (entry.detectedCliVersion
                          ? matchCliCompatibilityProfile(cliCompat, entry.detectedCliVersion)
                          : null))
                    : null
                  const profileLabel = matchedProfile
                    ? (locale === 'zh'
                        ? (matchedProfile.labelZh ?? matchedProfile.label)
                        : matchedProfile.label)
                    : null
                  const isCompatExpanded = expandedCompatKinds.has(entry.kind)
                  const compatTooltip = cliCompat
                    ? [
                        cliCompat.recommended
                          ? t('prefs.adaptersCompatRecommended', { range: cliCompat.recommended })
                          : null,
                        ...cliCompat.profiles.map((p) => {
                          const lbl = locale === 'zh' ? (p.labelZh ?? p.label) : p.label
                          return `${p.range}: ${lbl}`
                        })
                      ]
                        .filter(Boolean)
                        .join(' | ')
                    : undefined
                  const legacyUpgradeCmd = entry.upgradeHint ?? entry.installHint

                  return (
                    <div className="hb-adapter-card__compat">
                      {entry.installed && entry.resolvedBinaryPath ? (
                        <div className="hb-adapter-card__cli hb-adapter-card__cli--ok">
                          <span>{t('prefs.adaptersCliFound')}</span>
                          <code>{entry.resolvedBinaryPath}</code>
                          {entry.detectedCliVersion ? (
                            <Badge variant="neutral">
                              {t('prefs.adaptersCliVersionBadge', {
                                version: entry.detectedCliVersion
                              })}
                            </Badge>
                          ) : null}
                          {matchedProfile && profileLabel ? (
                            <Badge
                              variant={matchedProfile.legacy ? 'warning' : 'success'}
                              title={compatTooltip}
                            >
                              {t('prefs.adaptersCliProfileBadge', {
                                profile: `${matchedProfile.id} (${matchedProfile.range})`
                              })}
                            </Badge>
                          ) : null}
                          {cliCompat ? (
                            <span className="hb-adapter-card__compat-toggle" title={compatTooltip}>
                              <v-button
                                size="sm"
                                className={`hb-btn hb-btn--sm hb-btn--${isCompatExpanded ? 'secondary' : 'ghost'}`}
                                aria-expanded={isCompatExpanded ? 'true' : 'false'}
                                onClick={() => toggleCompatExpanded(entry.kind)}
                              >
                                {t('prefs.adaptersCompatTableToggle')}
                              </v-button>
                            </span>
                          ) : null}
                        </div>
                      ) : (
                        <div className="hb-adapter-card__cli">
                          <div className="hb-adapter-card__cli hb-adapter-card__cli--ok">
                            <span>
                              {t('prefs.adaptersCliMissing', { cmd: entry.defaultCommand })}
                            </span>
                            {cliCompat ? (
                              <span
                                className="hb-adapter-card__compat-toggle"
                                title={compatTooltip}
                              >
                                <v-button
                                  size="sm"
                                  className={`hb-btn hb-btn--sm hb-btn--${isCompatExpanded ? 'secondary' : 'ghost'}`}
                                  aria-expanded={isCompatExpanded ? 'true' : 'false'}
                                  onClick={() => toggleCompatExpanded(entry.kind)}
                                >
                                  {t('prefs.adaptersCompatTableToggle')}
                                </v-button>
                              </span>
                            ) : null}
                          </div>
                          {entry.installHint ? (
                            <div className="hb-adapter-card__cmd">
                              <span className="hb-adapter-card__cmd-label">
                                {t('prefs.adaptersInstallCmd')}
                              </span>
                              <code>{entry.installHint}</code>
                              <CopyButton size="sm" variant="ghost" text={entry.installHint} />
                            </div>
                          ) : null}
                        </div>
                      )}

                      {entry.installed && matchedProfile?.legacy ? (
                        <div className="hb-adapter-card__compat-legacy" role="status">
                          <div className="hb-adapter-card__compat-legacy-row">
                            <CircleAlertIcon size={13} aria-hidden />
                            <span>
                              {t('prefs.adaptersCliLegacyHint', {
                                profile: profileLabel ?? matchedProfile.id,
                                recommended:
                                  cliCompat?.recommended ??
                                  cliCompat?.profiles[0]?.range ??
                                  'latest'
                              })}
                            </span>
                          </div>
                          {legacyUpgradeCmd ? (
                            <div className="hb-adapter-card__cmd">
                              <span className="hb-adapter-card__cmd-label">
                                {t('prefs.adaptersUpgradeCmd')}
                              </span>
                              <code>{legacyUpgradeCmd}</code>
                              <CopyButton size="sm" variant="ghost" text={legacyUpgradeCmd} />
                            </div>
                          ) : null}
                        </div>
                      ) : null}

                      {cliCompat && isCompatExpanded ? (
                        <div className="hb-adapter-card__compat-table">
                          {cliCompat.recommended ? (
                            <div className="hb-adapter-card__compat-rec">
                              {t('prefs.adaptersCompatRecommended', {
                                range: cliCompat.recommended
                              })}
                            </div>
                          ) : null}
                          {cliCompat.profiles.map((prof) => {
                            const isActive = matchedProfile?.id === prof.id
                            const profText =
                              locale === 'zh' ? (prof.labelZh ?? prof.label) : prof.label
                            return (
                              <div
                                key={prof.id}
                                className={
                                  isActive
                                    ? 'hb-adapter-card__compat-row hb-adapter-card__compat-row--active'
                                    : 'hb-adapter-card__compat-row'
                                }
                              >
                                <div className="hb-adapter-card__compat-row-main">
                                  <code className="hb-adapter-card__compat-range">
                                    {prof.range}
                                  </code>
                                  <span>{profText}</span>
                                </div>
                                <div className="hb-adapter-card__compat-row-main">
                                  {prof.legacy ? (
                                    <Badge variant="warning">
                                      {t('prefs.adaptersCompatLegacyBadge')}
                                    </Badge>
                                  ) : null}
                                  {isActive ? (
                                    <Badge variant="success">
                                      {t('prefs.adaptersCompatActiveBadge')}
                                    </Badge>
                                  ) : null}
                                </div>
                              </div>
                            )
                          })}
                        </div>
                      ) : null}
                    </div>
                  )
                })()}

                {entry.supportsStructured ? (() => {
                  const pluginDraftKey = `agent:${host ? `@${host}/${entry.kind}` : entry.kind}`
                  const pendingDraft = drafts?.get(pluginDraftKey)
                  const effectiveRowsForCard = pendingDraft
                    ? [
                        ...defaultsRows.filter(
                          (row) => !(row.scope === 'agent' && row.id === entry.kind)
                        ),
                        pendingDraft
                      ]
                    : defaultsRows
                  const pluginResolved = resolveDefaults(effectiveRowsForCard, {
                    selected: entry.kind
                  })
                  const supported = entry.supportedSafetyModes
                  const knownTier =
                    entry.kind === 'codex' ||
                    entry.kind === 'claude' ||
                    entry.kind === 'antigravity'
                  const tierChoices = (
                    supported || knownTier ? enginePermissionChoices(entry.kind) : []
                  ).filter(
                    (choice) =>
                      !supported || supported.includes(choice.value as PermissionTier)
                  )
                  const nativeChoices = (entry.nativeLaunchModes ?? []).filter((c) => !c.disabled)
                  const safetySummary = pluginResolved.nativeLaunchMode
                    ? (nativeChoices.find((c) => c.value === pluginResolved.nativeLaunchMode)?.name ??
                        pluginResolved.nativeLaunchMode)
                    : (tierChoices.find(
                        (c) => c.value === (pluginResolved.safetyMode ?? 'default')
                      )?.name ??
                        pluginResolved.safetyMode ??
                        t('prefs.factory'))
                  const modelSummary = pluginResolved.model ?? t('prefs.cliDefault')
                  const effortSummary = pluginResolved.effort ?? t('prefs.cliDefault')
                  const isExpanded = expandedPlugins.has(entry.kind)
                  const isPluginDirty =
                    Boolean(formStatuses[entry.kind]?.dirty) || Boolean(pendingDraft)

                  return (
                    <div className="hb-adapter-card__defaults">
                      <div className="hb-adapter-card__defaults-bar">
                        <div className="hb-adapter-card__defaults-meta">
                          <span className="hb-adapter-card__defaults-label">
                            {t('prefs.adaptersSummaryLabel')}
                          </span>
                          <span className="hb-adapter-card__defaults-summary">
                            {modelSummary} · {effortSummary}{pluginResolved.speed && ' · ' + pluginResolved.speed} · {safetySummary}
                          </span>
                        </div>
                        <v-button className={`hb-btn hb-btn--${isExpanded ? 'secondary' : 'ghost'} hb-btn--sm`}
                          size="sm"
                          aria-expanded={String(isExpanded)}
                          onClick={() => toggleExpanded(entry.kind)}
                        >
                          {isExpanded
                            ? t('prefs.adaptersCollapseDefaults')
                            : t('prefs.adaptersConfigureDefaults')}
                          {isPluginDirty ? ' •' : ''}
                        </v-button>
                      </div>

                      {isExpanded ? (
                        <div className="hb-adapter-card__defaults-editor">
                          <RunDefaultsForm
                            scope="agent"
                            rowTarget={entry.kind}
                            draftKey={pluginDraftKey}
                            data={
                              defaultsData ??
                              (!activeDefaults?.error && !localDefaults && !host
                                ? { rows: [], codex: [] }
                                : undefined)
                            }
                            error={activeDefaults?.error}
                            reload={() => activeDefaults?.reload()}
                            agents={structuredCatalog}
                            onDiscoverModels={handleDiscoverModels}
                            onSave={handleSaveDefaults}
                            onStatusChange={(dirty, formBusy) =>
                              updateFormStatus(entry.kind, dirty, formBusy)
                            }
                            drafts={drafts}
                            hideHint
                          />
                        </div>
                      ) : null}
                    </div>
                  )
                })() : null}
              </article>
            )
          })}

          {canManageLocal &&
            uninstalledOnlineEntries.map((item) => {
              const IconComponent = SCOPE_ICONS[resolveSafeAdapterIconKey(item.icon, item.id)]
              const desc = locale === 'zh' ? item.descriptionZh ?? item.description : item.description
              const incompatible =
                item.status === 'incompatible_host_too_old' ||
                item.status === 'incompatible_plugin_too_old'
              return (
                <article key={`online:${item.id}`} className="hb-adapter-card">
                  <div className="hb-adapter-card__header">
                    <div className="hb-adapter-card__title-group">
                      <span className="hb-adapter-card__icon" aria-hidden>
                        <IconComponent size={15} strokeWidth={1.75} aria-hidden />
                      </span>
                      <span className="hb-adapter-card__name">{item.displayName}</span>
                      <code className="hb-adapter-card__id">{item.id}</code>
                      <Badge variant="accent">v{item.remoteVersion}</Badge>
                      <Badge variant="neutral">API {item.adapterApiVersion}</Badge>
                    </div>
                    {!incompatible ? (
                      <v-button className="hb-btn hb-btn--primary hb-btn--sm"
                        size="sm"
                        disabled={actionBusy}
                        onClick={() => void handleInstallOnline(item)}
                      >
                        <DownloadIcon size={13} aria-hidden />
                        {updatingPluginId === item.id
                          ? t('prefs.adaptersInstallingPackage')
                          : t('prefs.adaptersInstallOnlineTo', { version: item.remoteVersion })}
                      </v-button>
                    ) : null}
                  </div>
                  <p className="hb-adapter-card__desc">{desc}</p>
                  {incompatible ? (
                    <p className="hb-adapter-card__compat-warn">
                      <CircleAlertIcon size={13} aria-hidden />
                      <span>
                        {t('prefs.adaptersHostUpgradeNeeded', {
                          message: item.message ?? `v${item.remoteVersion}`
                        })}
                      </span>
                    </p>
                  ) : null}
                </article>
              )
            })}
        </div>
      </section>

      {pendingRemove && !actionBusy ? (
        <ConfirmDialog
          title={t(
            pendingRemove.restoreBuiltin
              ? 'prefs.adaptersConfirmRestoreTitle'
              : pendingRemove.linked
                ? 'prefs.adaptersConfirmUnlinkTitle'
                : 'prefs.adaptersConfirmRemoveTitle'
          )}
          confirmLabel={t(
            pendingRemove.restoreBuiltin
              ? 'prefs.adaptersRestoreBuiltin'
              : pendingRemove.linked
                ? 'prefs.adaptersUnlink'
                : 'prefs.adaptersRemove'
          )}
          onClose={() => {
            setPendingRemove(null)
            setPurgeData(false)
          }}
          onConfirm={() => void handleRemovePlugin(pendingRemove.key, purgeData)}
        >
          <div className="hb-adapters-confirm-body">
            <p>
              {pendingRemove.restoreBuiltin
                ? t('prefs.adaptersConfirmRestoreDesc', {
                    name: pendingRemove.name,
                    builtinVersion: pendingRemove.builtinVersion ?? hostBaselineVersion
                  })
                : t(
                    pendingRemove.linked
                      ? 'prefs.adaptersConfirmUnlinkDesc'
                      : 'prefs.adaptersConfirmRemoveDesc',
                    { name: pendingRemove.name }
                  )}
            </p>
            {pendingRemove.id ? (
              <div className="hb-adapters-purge-toggle">
                <v-checkbox id={purgeId}
                  checked={purgeData}
                  onchange={(e) => setPurgeData(e.detail.checked)}
                />
                <label htmlFor={purgeId}>{t('prefs.adaptersPurgeDataLabel', { id: pendingRemove.id })}</label>
              </div>
            ) : null}
          </div>
        </ConfirmDialog>
      ) : null}
    </div>
  )
}
