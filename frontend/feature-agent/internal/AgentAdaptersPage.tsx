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
  type PluginTransfer,
  type AgentPluginOnlineUpdateEntry,
  type AgentPluginsResult,
  type AgentPluginDiagnostic,
  type AgentPluginRejectReason,
  type DefaultsRow,
  type PermissionTier
} from '@harbor/contracts'
import { AgentInstall, type AgentInstallerProps, pickDefaultCatalogEntry, RunDefaultsForm } from '../../agent-ui/index.js'
import {
  connectForm, Badge, Modal, useUnloadProtection,
  Banner,
  CircleAlertIcon,
  ConfirmDialog,
  CopyButton,
  DownloadIcon,
  FolderIcon,
  LinkIcon,
  PlusIcon,
  RefreshIcon, SearchIcon,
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

function isActive(task?: PluginTransfer) {
  return !!task && task.phase !== 'done' && task.phase !== 'failed'
}

function TransferStatus({ task, zh }: { task: PluginTransfer; zh: boolean }) {
  const percent = task.phase === 'downloading' && task.total
    ? Math.min(100, Math.floor((task.received ?? 0) * 100 / task.total)) : undefined
  const labels = {
    checking: task.id ? (zh ? '正在检查版本' : 'Checking version') : (zh ? '正在查找插件' : 'Checking for plugins'),
    retrying: zh ? '正在重试' : 'Retrying',
    downloading: zh ? '正在下载' : 'Downloading',
    verifying: zh ? '正在校验' : 'Verifying',
    installing: zh ? '正在安装' : 'Installing',
    failed: zh ? '安装失败' : 'Failed',
    done: zh ? '已安装' : 'Installed'
  }
  return <span role="status" className="hb-agent-shop__status">
    <RefreshIcon className="hb-agent-shop__spin" size={14} aria-hidden />
    {labels[task.phase]}{percent !== undefined && ` ${percent}%`}
    {percent !== undefined && <progress aria-label={labels.downloading} max={100} value={percent} />}
  </span>
}

export function AgentAdaptersPage({
  target,
  status,
  drafts,
  installOnly = false,
  marketplace = false,
  missingCli,
  detailKind,
  onInstalled
}: SettingsPageProps & {
  drafts?: Map<string, DefaultsRow>
  installOnly?: boolean
  marketplace?: boolean
  missingCli?: AgentCatalogEntry
  detailKind?: string
  onInstalled?: AgentInstallerProps['onInstalled']
}) {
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
  const uninstallPlugin = useAgentsStore((s) => s.uninstallPlugin)
  const listDirectories = useWorkspacesStore((s) => s.listDirectories)

  const [query, setQuery] = useState('')
  const [localOpen, setLocalOpen] = useState(false)
  const zh = locale === 'zh'
  const [showAddFolder, setShowAddFolder] = useState(false)
  const [folderPath, setFolderPath] = useState('')
  const [actionBusy, setActionBusy] = useState(false)
  const [installingPkg, setInstallingPkg] = useState(false)
  const [settingDefaultAgent, setSettingDefaultAgent] = useState<string | null>(null)
  const [expandedPlugins, setExpandedPlugins] = useState<ReadonlySet<string>>(() => new Set())
  const [expandedCompatKinds, setExpandedCompatKinds] = useState<ReadonlySet<string>>(() => new Set())
  const [formStatuses, setFormStatuses] = useState<
    Readonly<Record<string, { readonly dirty: boolean; readonly busy: boolean }>>
  >({})
  const [installNotice, setInstallNotice] = useState('')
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
  const onlineSeq = useRef(0)
  const activeRequests = useRef(new Map<string, number>())
  const multipleInstalls = useRef(false)
  const [pending, setPending] = useState<ReadonlyMap<string, PluginTransfer>>(new Map())

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    activeRequests.current.clear()
    multipleInstalls.current = false
    setPending(new Map())
    browseSeqRef.current += 1
    actionSeqRef.current += 1
    setActionBusy(false)
    setInstallingPkg(false)
    setSettingDefaultAgent(null)
    setExpandedPlugins(new Set(detailKind ? [detailKind] : []))
    setExpandedCompatKinds(new Set())
    setFormStatuses({})
    setQuery('')
    setLocalOpen(false)
    setInstallNotice('')
    setActionError('')
    setShowAddFolder(false)
    setBrowsing(false)
    setBrowseLoading(false)
    setBrowseDir(null)
    setPendingRemove(null)
    setPurgeData(false)
  }, [host, detailKind])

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
      actionBusy || settingDefaultAgent !== null || anyFormBusy
    )
  }, [status, anyFormDirty, actionBusy, settingDefaultAgent, anyFormBusy, installOnly])

  useEffect(() => {
    if (!installOnly) void loadPlugins(host)
  }, [host, loadPlugins, installOnly])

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

  const installedRef = useRef(onInstalled)
  installedRef.current = onInstalled
  const notifyInstalled = (result: AgentPluginsResult, previous: readonly AgentCatalogEntry[]) => {
    const entry = result.installedPluginId
      ? result.catalog.find(item => item.kind === result.installedPluginId)
      : result.catalog.find(item => !previous.some(old =>
          old.kind === item.kind && old.version === item.version && old.pluginSource === item.pluginSource
        ))
    setInstallNotice(zh ? '插件安装成功' : 'Plugin installed')
    if (entry) installedRef.current?.(entry)
  }

  const handleMountFolder = async (event: FormEvent) => {
    event.preventDefault()
    const trimmed = folderPath.trim()
    if (!trimmed || actionBusy) return
    setInstallNotice('')
    const previous = catalog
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
    notifyInstalled(res.value, previous)
  }

  const handlePackageFileSelected = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || actionBusy) return
    if (file.size > MAX_HARBOR_AGENT_PACKAGE_BYTES) {
      setActionError(t('prefs.adaptersPackageTooLarge'))
      return
    }
    setInstallNotice('')
    const previous = catalog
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
      } else notifyInstalled(res.value, previous)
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

  const [scannedHost, setScannedHost] = useState<string | null>(null)
  const shopSeqRef = useRef(0)
  const refreshShop = useCallback(async (reload: boolean) => {
    const seq = ++shopSeqRef.current
    const activeHost = host
    const valid = () => mountedRef.current && hostRef.current === activeHost && shopSeqRef.current === seq
    await loadPlugins(activeHost, { reload })
    if (valid()) setScannedHost(activeHost)
  }, [host, loadPlugins])
  useEffect(() => {
    if (!installOnly) return
    void refreshShop(false)
    return () => { shopSeqRef.current++ }
  }, [installOnly, refreshShop])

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

  const tasks = new Map(snapshot?.transfers?.map(task => [task.id, task]))
  for (const [id, task] of pending) {
    if (!isActive(tasks.get(id))) tasks.set(id, task)
  }
  const checking = tasks.get('')
  const syncing = [...tasks.values()].some(isActive)
  useEffect(() => {
    if (!installOnly || !syncing || !canManageLocal || loadError) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      await useAgentsStore.getState().loadPlugins(host, { quiet: true })
      if (!stopped) timer = setTimeout(poll, 500)
    }
    timer = setTimeout(poll, 300)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [installOnly, host, syncing, canManageLocal, loadError])

  const runOnline = async (entry?: AgentPluginOnlineUpdateEntry) => {
    const id = entry?.id ?? ''
    if (actionBusy || loading || !canManageLocal || activeRequests.current.has(id) || isActive(tasks.get(id))) return
    const activeHost = host
    const previous = catalog
    const seq = ++onlineSeq.current
    if (entry && [...tasks.values()].some(task => task.id && isActive(task))) multipleInstalls.current = true
    activeRequests.current.set(id, seq)
    setPending(prev => new Map(prev).set(id, { id, phase: 'checking' }))
    setActionError('')
    setInstallNotice('')
    const store = useAgentsStore.getState()
    const result = entry
      ? await store.installOnlinePlugin(entry, activeHost)
      : await store.checkPluginUpdates(activeHost)
    if (!mountedRef.current || activeRequests.current.get(id) !== seq || hostRef.current !== activeHost) return
    activeRequests.current.delete(id)
    setPending(prev => {
      const next = new Map(prev)
      if (result.ok) next.delete(id)
      else next.set(id, { id, phase: 'failed', error: result.error.message })
      return next
    })
    if (result.ok && entry && !multipleInstalls.current) notifyInstalled(result.value, previous)
  }

  const scanning = isActive(checking)
  const [slow, setSlow] = useState(false)
  const [filter, setFilter] = useState<'all' | 'installed' | 'updates'>('all')
  const opened = useRef<string | null>(null)
  useEffect(() => {
    if (!marketplace || scannedHost !== host || !canManageLocal || loading || loadError || opened.current === host) return
    opened.current = host
    if (!scanning) void runOnline()
  }, [marketplace, scannedHost, canManageLocal, host, loading, loadError, scanning, runOnline])
  useEffect(() => {
    if (!scanning) {
      setSlow(false)
      return
    }
    const timer = setTimeout(() => setSlow(true), 5000)
    return () => clearTimeout(timer)
  }, [scanning, host])

  const search = query.trim().toLowerCase()
  const localById = new Map(catalog.map(item => [item.kind, item]))
  if (missingCli && !localById.has(missingCli.kind)) localById.set(missingCli.kind, missingCli)
  const remote = new Map(snapshot?.updates?.map(item => [item.id, item]))
  const updates = [...remote.values()].filter(item => item.status === 'update_available')
  const allIds = new Set([...localById.keys(), ...remote.keys()])
  const ids = [...allIds].filter(id => {
    const local = localById.get(id)
    const item = remote.get(id)
    if (filter === 'installed' && !local) return false
    if (filter === 'updates' && item?.status !== 'update_available') return false
    return [id, local?.displayName, local?.description, local?.descriptionZh, item?.displayName,
      item?.description, item?.descriptionZh].join(' ').toLowerCase().includes(search)
  })
  const showLocal = !installOnly || localOpen || (!marketplace && !localById.size)
  const checked = snapshot?.checkedAt && new Date(snapshot.checkedAt).toLocaleString(locale)
  const busy = actionBusy || loading || scanning || (marketplace && scannedHost !== host)
  const filters = [
    ['all', zh ? '全部' : 'All', allIds.size],
    ['installed', zh ? '已安装' : 'Installed', localById.size],
    ['updates', zh ? '可更新' : 'Updates', snapshot?.updates ? updates.length : '—']
  ] as const
  const hostBaselineVersion = snapshot?.harborVersion ?? HARBOR_VERSION

  return (
    <div className="hb-pref-form hb-adapters-page">
      {!detailKind && <>
      {installOnly && <div className="hb-agent-shop">
        {(marketplace || allIds.size > 0) && <label className="hb-agent-shop__search">
          <SearchIcon size={15} aria-hidden />
          <input type="search" value={query} onChange={event => setQuery(event.currentTarget.value)}
            aria-label={zh ? '搜索 Agent' : 'Search agents'} placeholder={zh ? '搜索 Agent' : 'Search agents'} />
        </label>}
        <div className="hb-agent-shop__bar">
          {filters.map(([key, label, count]) => <v-button key={key} type="button" size="sm"
            className="hb-btn hb-btn--ghost hb-btn--sm" aria-pressed={filter === key}
            onClick={() => setFilter(key)}>{label} {count}</v-button>)}
          {canManageLocal && <v-button type="button" className="hb-btn hb-btn--secondary hb-btn--sm hb-agent-shop__check"
            size="sm" disabled={busy} onClick={() => loadError ? void refreshShop(true) : void runOnline()}>
            <RefreshIcon className={scanning ? 'hb-agent-shop__spin' : undefined} size={14} aria-hidden />
            {scanning ? (zh ? '检查中…' : 'Checking…') : loadError || checking?.error ? (zh ? '重试' : 'Retry') : (zh ? '检查更新' : 'Check for updates')}
          </v-button>}
          {canManageLocal && updates.length > 0 && <v-button type="button" className="hb-btn hb-btn--primary hb-btn--sm"
            size="sm" disabled={busy || updates.every(item => isActive(tasks.get(item.id)))}
            onClick={() => { for (const item of updates) void runOnline(item) }}>
            {zh ? '全部更新' : 'Update all'}
          </v-button>}
        </div>
        <div className="hb-agent-shop__notice" role="status">
          {loading || (!snapshot && !loadError) ? <span className="hb-agent-shop__status">
            <RefreshIcon className="hb-agent-shop__spin" size={15} aria-hidden />
            {zh ? '正在扫描本地插件…' : 'Scanning local plugins…'}
          </span> : scanning ? slow
            ? (zh ? 'GitHub 响应较慢，仍在检查线上更新…' : 'GitHub is responding slowly. Still checking for updates…')
            : (zh ? '正在获取线上目录并检查更新…' : 'Fetching the catalog and checking for updates…')
            : loadError ? (zh ? '本地扫描失败，请重新扫描。' : 'Local scan failed. Rescan to retry.')
            : checking?.error ? <details>
              <summary>{zh ? '线上检查失败，当前显示本地和缓存数据。查看详情' : 'Check failed. Showing local and cached data. Details'}</summary>
              {checking.error}
            </details> : snapshot?.updates
              ? (zh ? `检查完成，${updates.length} 个插件可更新` : `Check complete · ${updates.length} updates available`)
              : (zh ? '尚未获取线上版本信息' : 'Online versions not yet available')}
          {checked && <span>{zh ? '上次成功检查 ' : 'Last successful check '}{checked}</span>}
        </div>
        {!loading && !loadError && !ids.length && !scanning &&
          <p role="status">{zh ? '没有匹配的 Agent' : 'No matching agents'}</p>}
        {ids.map(id => {
          const local = localById.get(id)
          const item = remote.get(id)
          const info = local ?? item!
          const Icon = SCOPE_ICONS[resolveSafeAdapterIconKey(info.icon, id)]
          const task = tasks.get(id)
          const update = item?.status === 'update_available'
          const version = local?.version ?? item?.localVersion ?? item?.remoteVersion
          return <article className="hb-agent-shop__row" key={id}>
            <span className="hb-adapter-card__icon"><Icon size={18} aria-hidden /></span>
            <div>
              <strong>{info.displayName}</strong>
              <p>{zh ? info.descriptionZh || info.description : info.description}</p>
              <small>{version && 'v' + version}{update && ' → v' + item.remoteVersion}
                {local && ' · ' + (local.installed ? (zh ? 'CLI 已就绪' : 'CLI ready') : t(id === 'acp' ? 'agent.configure' : 'agent.missing'))}
              </small>
              {local && !local.installed && <details className="hb-agent-shop__dev" open={missingCli?.kind === id}>
                <summary>{zh ? '配置 CLI' : 'Set up CLI'}</summary>
                <AgentInstall mode="cli" host={host} entry={local} onReady={onInstalled} />
              </details>}
              {item?.message && <small>{item.message}</small>}
              {task?.error && <details className="hb-agent-shop__dev">
                <summary>{/timeout|timed out|超时/i.test(task.error)
                  ? (zh ? '下载超时，请检查网络。查看详情' : 'Download timed out. Check your connection. Details')
                  : (zh ? '操作失败。查看详情' : 'Operation failed. Details')}</summary>
                {task.error}
              </details>}
            </div>
            {task && isActive(task) ? <TransferStatus task={task} zh={zh} />
              : canManageLocal && item && (update || item.status === 'available_install') ?
                <v-button type="button" size="sm" className="hb-btn hb-btn--primary hb-btn--sm"
                  disabled={busy} onClick={() => void runOnline(item)}>
                  {task?.error ? (zh ? '重试' : 'Retry') : update ? (zh ? '更新' : 'Update') : (zh ? '安装' : 'Install')}
                </v-button> : local && <Badge variant="neutral">{t('agentModal.installedBadge')}</Badge>}
          </article>
        })}
        {canManageLocal && <details className="hb-agent-shop__dev">
          <summary>{zh ? '更多安装方式' : 'More installation options'}</summary>
          <div className="hb-agent-shop__footer">
            <a href="https://github.com/itharbors/harbors/releases?q=plugin-" target="_blank" rel="noopener noreferrer">
              {zh ? '前往 GitHub Releases 下载' : 'Download from GitHub Releases'} ↗
            </a>
            {(marketplace || !!localById.size) && <v-button type="button" className="hb-btn hb-btn--ghost hb-btn--sm" size="sm"
              aria-expanded={String(localOpen)} onClick={() => setLocalOpen(prev => !prev)}>
              {zh ? '从本地安装' : 'Install locally'} {localOpen ? '▴' : '▾'}
            </v-button>}
            <v-button type="button" className="hb-btn hb-btn--ghost hb-btn--sm" size="sm"
              disabled={busy} onClick={() => void refreshShop(true)}>{zh ? '重新扫描本地插件' : 'Rescan local plugins'}</v-button>
          </div>
        </details>}
      </div>}
      {!installOnly && <p>{t('prefs.adaptersDesc')}</p>}

      <div className="hb-adapters-toolbar" hidden={!showLocal}>
        {installOnly && snapshot && <details className="hb-agent-shop__dev">
          <summary>{zh ? '开发者信息' : 'Developer information'}</summary>
          {t('prefs.adaptersContract', { harborVersion: snapshot.harborVersion, apiVersion: snapshot.hostApiVersion })}
        </details>}
        <div className="hb-adapters-toolbar__meta">
          {snapshot && !installOnly ? (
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
                disabled={actionBusy}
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
                disabled={actionBusy}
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
          {!installOnly && <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
            size="sm"
            disabled={loading || actionBusy}
            onClick={() => {
              setActionError('')
              void loadPlugins(host, { reload: true })
            }}
          >
            <RefreshIcon size={14} aria-hidden />
            {loading ? t('prefs.adaptersRescanning') : t('prefs.adaptersRescan')}
          </v-button>}
        </div>
      </div>

      {!canManageLocal && snapshot ? (
        <Banner variant="info" layout="strip">
          {t('prefs.adaptersReadonlyHost')}
        </Banner>
      ) : null}

      {canManageLocal && showAddFolder && showLocal ? (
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

      </>}
      {installNotice && !actionError && !loadError && <p role="status">{installNotice}</p>}
      {actionError || loadError ? (
        <Banner variant="danger">{actionError || loadError}</Banner>
      ) : null}

      {!detailKind && rejected.length > 0 ? (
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

      {!installOnly && <section
        className="hb-adapters-section"
        aria-label={t('prefs.adaptersLoadedTitle', { count: catalog.length })}
      >
        {!detailKind && <h3 className="hb-adapters-section__title">
          <span>{t('prefs.adaptersLoadedTitle', { count: catalog.length })}</span>
        </h3>}
        <div className="hb-adapters-list">
          {catalog.length === 0 && canManageLocal && (
            <p>{locale === 'zh'
              ? '尚未安装插件。可安装本地插件包或添加开发文件夹。'
              : 'No plugins installed. Install a package or link a local folder.'}</p>
          )}
          {catalog.filter(entry => !detailKind || entry.kind === detailKind).map((entry) => {
            const isPlugin = entry.source === 'plugin'
            const isLinked = entry.pluginSource === 'linked'
            const hasBuiltinOverride = !isPlugin && entry.hasOverride === true
            const effectiveVersion = entry.version ?? hostBaselineVersion
            const builtinVersion = entry.builtinVersion ?? hostBaselineVersion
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

                    {canManageLocal && !detailKind ? (
                      <>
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
                      {!detailKind && <div className="hb-adapter-card__defaults-bar">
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
                      </div>}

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

        </div>
      </section>}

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

export function AgentManagementDialog({ host, hostName, onClose, onInstalled, missingCli, detailKind }: AgentInstallerProps & { detailKind?: string }) {
  const { locale, t } = useI18n()
  const [dirty, setDirty] = useState(false)
  const [busy, setBusy] = useState(false)
  const [discard, setDiscard] = useState(false)
  const status = useCallback((changed: boolean, saving: boolean) => {
    setDirty(changed)
    setBusy(saving)
  }, [])
  useUnloadProtection(dirty || busy)
  const close = () => {
    if (busy) return
    if (dirty) setDiscard(true)
    else onClose()
  }
  const title = detailKind ? t('prefs.adaptersConfigureDefaults') : locale === 'zh' ? '安装 Agent' : 'Install agent'
  return <Modal open size="lg" title={title} subtitle={hostName || host || t('agent.local')} onClose={close}>
    <AgentAdaptersPage target={host} close={close} status={status} installOnly={!detailKind}
      detailKind={detailKind} missingCli={missingCli} onInstalled={onInstalled} />
    {discard && <ConfirmDialog title={t('prefs.adaptersConfigureDefaults')} confirmLabel={t('prefs.discard')}
      onClose={() => setDiscard(false)} onConfirm={onClose}>{t('prefs.confirmDiscard')}</ConfirmDialog>}
  </Modal>
}
