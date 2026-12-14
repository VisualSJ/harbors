import { useReleaseState } from '../../plugin-api/index.js'
import type { TraceContext, WorkspaceDiffFile, WorkspaceId } from '@harbor/contracts'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import {
  Badge,
  Banner,
  Button,
  EmptyState,
  Panel,
  SplitPane,
  useT,
  type BadgeVariant,
  type TranslatorFn
} from '../../design-system/index.js'
import { useWorkspacesStore } from '../../state-workspaces/index.js'
import { requestDiff, type DiffResult } from './request-diff.js'
import './diff-viewer.css'

export interface DiffViewerPaneProps {
  readonly trace?: TraceContext
  readonly workspaceId: WorkspaceId | null
}

function statusBadge(status: WorkspaceDiffFile['status']): {
  readonly label: string
  readonly variant: BadgeVariant
} {
  switch (status) {
    case 'added':
      return { label: 'A', variant: 'success' }
    case 'deleted':
      return { label: 'D', variant: 'danger' }
    case 'renamed':
      return { label: 'R', variant: 'info' }
    case 'untracked':
      return { label: '?', variant: 'warning' }
    case 'modified':
    default:
      return { label: 'M', variant: 'accent' }
  }
}

function classifyPatchLine(line: string): string {
  if (line.startsWith('@@')) return 'hb-diff-line hb-diff-line--hunk'
  if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff --git')) {
    return 'hb-diff-line hb-diff-line--meta'
  }
  if (line.startsWith('+')) return 'hb-diff-line hb-diff-line--add'
  if (line.startsWith('-')) return 'hb-diff-line hb-diff-line--del'
  return 'hb-diff-line'
}

function diffStatusLabel(status: WorkspaceDiffFile['status'], t: TranslatorFn): string {
  switch (status) {
    case 'added':
      return t('diff.statusAdded')
    case 'deleted':
      return t('diff.statusDeleted')
    case 'renamed':
      return t('diff.statusRenamed')
    case 'untracked':
      return t('diff.statusUntracked')
    case 'modified':
    default:
      return t('diff.statusModified')
  }
}

// A narrow split on a desktop needs the same vertical arrangement as a phone.
// Keep the selection, file list and divider state when the panel changes size.
function DiffSplit({ files, patch }: { files: ReactNode; patch: ReactNode }) {
  const element = useRef<HTMLDivElement>(null)
  const [compact, setCompact] = useState(false)
  useLayoutEffect(() => {
    const container = element.current!
    const update = () => setCompact(container.clientWidth <= 540)
    const observer = new ResizeObserver(update)
    observer.observe(container)
    update()
    return () => observer.disconnect()
  }, [])
  return (
    <div className="hb-diff-split" ref={element}>
      <SplitPane direction={compact ? 'vertical' : 'horizontal'} initialRatio={0.3}
        minRatio={0.18} maxRatio={0.55} primary={files} secondary={patch} />
    </div>
  )
}

export function DiffViewerPane({ workspaceId, trace }: DiffViewerPaneProps) {
  const t = useT()
  const workspace = useWorkspacesStore((s) =>
    workspaceId ? s.workspaces.find((w) => w.workspaceId === workspaceId) : undefined
  )
  const [result, setResult] = useState<DiffResult | null>(null)
  const [revision, setRevision] = useState(0)
  const [selectedPath, setSelectedPath] = useReleaseState<string | null>('selectedPath', null)

  useEffect(() => {
    if (!workspaceId) return
    setResult(null)
    return requestDiff(workspaceId, setResult, trace)
  }, [workspaceId, revision, trace])

  if (!workspaceId) {
    return (
      <Panel title={t('diff.title')}>
        <EmptyState
          icon="±"
          title={t('diff.noWorkspaceTitle')}
          description={t('diff.noWorkspaceDesc')}
        />
      </Panel>
    )
  }

  const loading = result === null
  const files = result?.ok ? result.value : []
  const selectedFile = files.find((f) => f.path === selectedPath) ?? files[0] ?? null
  const totalAdd = files.reduce((acc, f) => acc + f.additions, 0)
  const totalDel = files.reduce((acc, f) => acc + f.deletions, 0)

  const fileList = (
    <div className="hb-diff-list">
      {files.map((file) => {
        const badge = statusBadge(file.status)
        const isActive = selectedFile?.path === file.path
        return (
          <button
            key={file.path}
            type="button"
            aria-pressed={isActive}
            className={`hb-diff-file${isActive ? ' hb-diff-file--active' : ''}`}
            onClick={() => setSelectedPath(file.path)}
          >
            <Badge variant={badge.variant}>{badge.label}</Badge>
            <span className="hb-diff-file__path" title={file.path}>
              {file.path}
            </span>
            <span className="hb-diff-file__stats hb-tabular">
              {file.additions > 0 ? <span className="hb-diff-stat--add">+{file.additions}</span> : null}
              {file.deletions > 0 ? <span className="hb-diff-stat--del">-{file.deletions}</span> : null}
            </span>
          </button>
        )
      })}
    </div>
  )

  const patchViewer = selectedFile ? (
    <div className="hb-diff-patch">
      <div className="hb-diff-patch__header">
        <span className="hb-diff-patch__path">{selectedFile.path}</span>
        <span className="hb-diff-file__stats hb-tabular">
          <span className="hb-diff-stat--add">+{selectedFile.additions}</span>
          <span className="hb-diff-stat--del">-{selectedFile.deletions}</span>
        </span>
      </div>
      {selectedFile.patch ? (
        <div className="hb-diff-patch__lines">
          {selectedFile.patch.split('\n').map((line, index) => (
            <div key={index} className={classifyPatchLine(line)}>
              <span className="hb-diff-line__num hb-tabular">{index + 1}</span>
              <span className="hb-diff-line__code">{line}</span>
            </div>
          ))}
        </div>
      ) : (
        <EmptyState
          title={t('diff.noPatchTitle')}
          description={t('diff.noPatchDesc', { status: diffStatusLabel(selectedFile.status, t) })}
        />
      )}
    </div>
  ) : (
    <EmptyState title={t('diff.noFileTitle')} description={t('diff.noFileDesc')} />
  )

  return (
    <Panel
      title={t('diff.titleWithName', { name: workspace?.name ?? workspaceId })}
      subtitle={workspace?.branch}
      actions={
        <>
          {result?.ok ? (
            <Badge variant="neutral">
              {t(files.length === 1 ? 'diff.filesCountSingular' : 'diff.filesCountPlural', {
                count: files.length
              })}
            </Badge>
          ) : null}
          {totalAdd > 0 ? <Badge variant="success">+{totalAdd}</Badge> : null}
          {totalDel > 0 ? <Badge variant="danger">-{totalDel}</Badge> : null}
          <Button
            size="sm"
            variant="secondary"
            disabled={loading}
            onClick={() => setRevision((previous) => previous + 1)}
          >
            {loading ? t('common.refreshing') : t('common.refresh')}
          </Button>
        </>
      }
    >
      {loading ? (
        <EmptyState title={t('diff.loadingTitle')} />
      ) : !result.ok ? (
        <Banner variant="danger" layout="strip" title={t('diff.errorTitle')}>
          {result.error.message}
        </Banner>
      ) : files.length === 0 ? (
        <EmptyState
          icon="✓"
          title={t('diff.cleanTitle')}
          description={t('diff.cleanDesc')}
        />
      ) : (
        <DiffSplit files={fileList} patch={patchViewer} />
      )}
    </Panel>
  )
}
