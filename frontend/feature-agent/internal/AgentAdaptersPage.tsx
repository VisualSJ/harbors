import { useEffect, useRef, useState, type FormEvent } from 'react'
import type {
  AgentCatalogEntry,
  AgentPluginDiagnostic,
  AgentPluginRejectReason
} from '@harbor/contracts'
import {
  Badge,
  Banner,
  Button,
  CircleAlertIcon,
  ConfirmDialog,
  CopyButton,
  FolderIcon,
  Input,
  LinkIcon,
  PlusIcon,
  RefreshIcon,
  TrashIcon,
  useI18n,
  type I18nKey
} from '../../design-system/index.js'
import type { SettingsPageProps } from '../../plugin-api/index.js'
import { useAgentsStore } from '../../state-agents/index.js'
import { useWorkspacesStore } from '../../state-workspaces/index.js'
import './agent.css'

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
  readonly name: string
  readonly linked: boolean
}

export function AgentAdaptersPage({ target, status }: SettingsPageProps) {
  const { locale, t } = useI18n()
  const host = target

  const hostState = useAgentsStore((s) => s.pluginsByHost[host || ''])
  const fallbackCatalog = useAgentsStore((s) => s.catalog)
  const loadPlugins = useAgentsStore((s) => s.loadPlugins)
  const installPluginLink = useAgentsStore((s) => s.installPluginLink)
  const uninstallPlugin = useAgentsStore((s) => s.uninstallPlugin)
  const listDirectories = useWorkspacesStore((s) => s.listDirectories)

  const [showAddFolder, setShowAddFolder] = useState(false)
  const [folderPath, setFolderPath] = useState('')
  const [actionBusy, setActionBusy] = useState(false)
  const [actionError, setActionError] = useState('')
  const [pendingRemove, setPendingRemove] = useState<PendingRemoveTarget | null>(null)

  const [browsing, setBrowsing] = useState(false)
  const [browseDir, setBrowseDir] = useState<{
    readonly path: string
    readonly parent: string | null
    readonly directories: readonly string[]
  } | null>(null)
  const [browseLoading, setBrowseLoading] = useState(false)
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
    setActionError('')
    setShowAddFolder(false)
    setBrowsing(false)
    setBrowseLoading(false)
    setBrowseDir(null)
    setPendingRemove(null)
  }, [host])

  useEffect(() => {
    status(false, actionBusy)
  }, [status, actionBusy])

  useEffect(() => {
    void loadPlugins(host)
  }, [host, loadPlugins])

  const snapshot = hostState?.snapshot ?? null
  const loading = hostState?.loading ?? false
  const loadError = hostState?.error ?? null
  const canManageLocal = Boolean(snapshot?.canManageLocal)
  const catalog: readonly AgentCatalogEntry[] = snapshot?.catalog ?? (host ? [] : fallbackCatalog)
  const rejected: readonly AgentPluginDiagnostic[] = snapshot?.rejected ?? []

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

  const handleRemovePlugin = async (idOrPath: string) => {
    if (!idOrPath || actionBusy) return
    const seq = ++actionSeqRef.current
    const activeHost = host
    setActionError('')
    setActionBusy(true)
    const res = await uninstallPlugin(idOrPath, activeHost)
    if (!mountedRef.current || seq !== actionSeqRef.current || hostRef.current !== activeHost) return
    setActionBusy(false)
    if (!res.ok) {
      setActionError(res.error.message)
    }
  }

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
            <Button
              size="sm"
              variant="secondary"
              disabled={actionBusy}
              onClick={() => {
                setActionError('')
                setShowAddFolder((prev) => !prev)
                if (showAddFolder) setBrowsing(false)
              }}
            >
              <PlusIcon size={14} aria-hidden />
              {t('prefs.adaptersAddFolder')}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="secondary"
            disabled={loading || actionBusy}
            onClick={() => {
              setActionError('')
              void loadPlugins(host, { reload: true })
            }}
          >
            <RefreshIcon size={14} aria-hidden />
            {loading ? t('prefs.adaptersRescanning') : t('prefs.adaptersRescan')}
          </Button>
        </div>
      </div>

      {!canManageLocal && snapshot ? (
        <Banner variant="info" layout="strip">
          {t('prefs.adaptersReadonlyHost')}
        </Banner>
      ) : null}

      {canManageLocal && showAddFolder ? (
        <form className="hb-adapters-mount-box" onSubmit={(e) => void handleMountFolder(e)}>
          <div className="hb-adapters-mount-box__row">
            <Input
              value={folderPath}
              disabled={actionBusy}
              placeholder={t('prefs.adaptersFolderPlaceholder')}
              aria-label={t('prefs.adaptersAddFolder')}
              onChange={(e) => setFolderPath(e.target.value)}
            />
            <Button
              size="sm"
              variant="secondary"
              disabled={actionBusy || browseLoading}
              onClick={() => void openDirectoryBrowser(browseDir?.path)}
            >
              <FolderIcon size={13} aria-hidden />
              {t('prefs.adaptersBrowse')}
            </Button>
            <Button
              size="sm"
              variant="primary"
              type="submit"
              disabled={actionBusy || !folderPath.trim()}
            >
              {t('prefs.adaptersMount')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={actionBusy}
              onClick={() => {
                setShowAddFolder(false)
                setBrowsing(false)
                setActionError('')
              }}
            >
              {t('common.cancel')}
            </Button>
          </div>

          {browsing && browseDir ? (
            <div className="hb-adapters-browser">
              <div className="hb-adapters-browser__header">
                <code>{browseDir.path}</code>
                <div className="hb-adapters-browser__nav">
                  {browseDir.parent ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={browseLoading}
                      onClick={() => void openDirectoryBrowser(browseDir.parent!)}
                    >
                      {t('prefs.adaptersParentDir')}
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      setFolderPath(browseDir.path)
                      setBrowsing(false)
                    }}
                  >
                    {t('prefs.adaptersUseCurrentDir')}
                  </Button>
                </div>
              </div>
              {browseDir.directories.length > 0 ? (
                <div className="hb-adapters-browser__list">
                  {browseDir.directories.map((dirName) => {
                    const sep = browseDir.path.endsWith('/') ? '' : '/'
                    const childPath = `${browseDir.path}${sep}${dirName}`
                    return (
                      <button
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
                      </button>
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
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={actionBusy}
                        onClick={() =>
                          setPendingRemove({ key: removeKey, name: title, linked: isLinked })
                        }
                      >
                        <TrashIcon size={13} aria-hidden />
                        {isLinked ? t('prefs.adaptersUnlink') : t('prefs.adaptersRemove')}
                      </Button>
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
            const desc =
              locale === 'zh' ? entry.descriptionZh ?? entry.description : entry.description
            return (
              <article key={entry.kind} className="hb-adapter-card">
                <div className="hb-adapter-card__header">
                  <div className="hb-adapter-card__title-group">
                    <span className="hb-adapter-card__name">{entry.displayName}</span>
                    <code className="hb-adapter-card__id">{entry.kind}</code>
                    {!isPlugin ? (
                      <Badge variant="neutral">{t('prefs.adaptersSourceBuiltin')}</Badge>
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

                  {canManageLocal && isPlugin ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={actionBusy}
                      onClick={() =>
                        setPendingRemove({
                          key: entry.kind,
                          name: entry.displayName,
                          linked: isLinked
                        })
                      }
                    >
                      <TrashIcon size={13} aria-hidden />
                      {isLinked ? t('prefs.adaptersUnlink') : t('prefs.adaptersRemove')}
                    </Button>
                  ) : null}
                </div>

                <p className="hb-adapter-card__desc">{desc}</p>

                {entry.pluginDir && canManageLocal ? (
                  <code className="hb-adapter-card__path">{entry.pluginDir}</code>
                ) : null}

                {entry.installed && entry.resolvedBinaryPath ? (
                  <div className="hb-adapter-card__cli hb-adapter-card__cli--ok">
                    <span>{t('prefs.adaptersCliFound')}</span>
                    <code>{entry.resolvedBinaryPath}</code>
                  </div>
                ) : (
                  <div className="hb-adapter-card__cli">
                    <span>{t('prefs.adaptersCliMissing', { cmd: entry.defaultCommand })}</span>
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
              </article>
            )
          })}
        </div>
      </section>

      {pendingRemove && !actionBusy ? (
        <ConfirmDialog
          title={t(
            pendingRemove.linked
              ? 'prefs.adaptersConfirmUnlinkTitle'
              : 'prefs.adaptersConfirmRemoveTitle'
          )}
          confirmLabel={t(pendingRemove.linked ? 'prefs.adaptersUnlink' : 'prefs.adaptersRemove')}
          onClose={() => setPendingRemove(null)}
          onConfirm={() => void handleRemovePlugin(pendingRemove.key)}
        >
          <p>
            {t(
              pendingRemove.linked
                ? 'prefs.adaptersConfirmUnlinkDesc'
                : 'prefs.adaptersConfirmRemoveDesc',
              { name: pendingRemove.name }
            )}
          </p>
        </ConfirmDialog>
      ) : null}
    </div>
  )
}
