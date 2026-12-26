import { useEffect, useState } from 'react'
import type { RequestResults } from '@harbor/contracts'
import { FolderIcon, useI18n } from '../../design-system/index.js'
import { useWorkspacesStore } from '../../state-workspaces/index.js'

type Page = RequestResults['workspace.directories']

export function DirectoryInput({ host,value, onChange, placeholder, canBrowse }: {
  host?: string
  value: string
  onChange: (path: string) => void
  placeholder: string
  canBrowse: boolean
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  return (
    <>
      <div className="hb-folder-row">
        <v-input className="hb-input hb-input--mono" id="hb-ws-repo-path" required value={value} placeholder={placeholder}
          oninput={e => { setOpen(false); onChange(e.detail.value) }} />
        {canBrowse && <v-button className="hb-btn hb-btn--secondary hb-btn--md" type="button" aria-expanded={String(open)}
          onClick={() => setOpen(!open)}>{t('projectModal.browse')}</v-button>}
      </div>
      {canBrowse && open && <DirectoryBrowser host={host} initial={value.trim() || undefined}
        choose={path => { setOpen(false); onChange(path) }} />}
    </>
  )
}

function DirectoryBrowser({ host,initial, choose }: {
  host?: string
  initial?: string
  choose: (path: string) => void
}) {
  const { t } = useI18n()
  const list = useWorkspacesStore(s => s.listDirectories)
  const [query, setQuery] = useState({ path: initial, offset: 0 })
  const [page, setPage] = useState<Page | null | undefined>()
  function go(path?: string, offset = 0) {
    setPage(undefined)
    setQuery({ path, offset })
  }
  useEffect(() => {
    const controller = new AbortController()
    void list(query.path, query.offset, controller.signal,host).then(result => {
      if (!controller.signal.aborted) setPage(result.ok ? result.value : null)
    }, () => { if (!controller.signal.aborted) setPage(null) })
    return () => controller.abort()
  }, [list, query,host])

  return (
    <div className="hb-folder-browser">
      <div className="hb-folder-row">
        <v-button className="hb-btn hb-btn--ghost hb-btn--sm" type="button" size="sm" onClick={() => go()}>{t('projectModal.home')}</v-button>
        <v-button className="hb-btn hb-btn--ghost hb-btn--sm" type="button" size="sm" disabled={!page?.parent}
          onClick={() => go(page?.parent ?? undefined)}>{t('projectModal.up')}</v-button>
        <v-button className="hb-btn hb-btn--secondary hb-btn--sm" type="button" size="sm" disabled={!page}
          onClick={() => page && choose(page.path)}>{t('projectModal.choose')}</v-button>
      </div>
      <div role="status">{page ? page.path : page === null
        ? t('projectModal.folderError') : t('projectModal.loadingFolders')}</div>
      {page && <>
        <div className="hb-folder-list" key={page.path + ':' + query.offset}>
          {!page.directories.length && t('projectModal.emptyFolder')}
          {page.directories.map(name => (
            <v-button type="button" key={name} onClick={() => go((page.path === '/' ? '' : page.path) + '/' + name)}>
              <FolderIcon size={16} aria-hidden />{name}
            </v-button>
          ))}
        </div>
        <div className="hb-folder-row">
          {query.offset > 0 && <v-button className="hb-btn hb-btn--secondary hb-btn--sm" type="button" size="sm"
            onClick={() => go(page.path, Math.max(0, query.offset - 200))}>{t('projectModal.prevFolders')}</v-button>}
          {page.nextOffset !== null && <v-button className="hb-btn hb-btn--secondary hb-btn--sm" type="button" size="sm"
            onClick={() => go(page.path, page.nextOffset ?? 0)}>{t('projectModal.moreFolders')}</v-button>}
        </div>
      </>}
    </div>
  )
}
