import { useEffect, useMemo, useState } from 'react'
import {
  ArchiveIcon,
  BotIcon,
  Button,
  CloseIcon,
  ConfirmDialog,
  EmptyState,
  HostLabel,
  RotateCcwIcon,
  SearchIcon,
  Select,
  Tooltip,
  TrashIcon,
  useI18n,
  type HostBadgeMeta
} from '../../design-system/index.js'
import type { HostedTask } from '../../state-tasks/index.js'
import { TaskStatusBadge } from './TaskBoard.js'
import {
  canPermanentlyDeleteTask,
  deduplicateCascadeTargets,
  planBatchPermanentDelete,
  taskKey
} from './task-planning.js'
import {
  formatTaskDate,
  matchesTaskSearch,
  newestTaskFirst,
  recentlyUpdatedTaskFirst,
  taskLastUpdatedMs
} from './task-view.js'

const ARCHIVE_PAGE_STEP = 80

export type ArchiveSegment = 'unarchived' | 'archived' | 'all'
export type ArchiveStatusFilter = 'all' | 'done' | 'cancelled' | 'open_archived'
export type ArchiveSortMode = 'updated' | 'created'

export interface TaskArchiveViewState {
  readonly segment: ArchiveSegment
  readonly query: string
  readonly statusFilter: ArchiveStatusFilter
  readonly tagFilter: string
  readonly botFilter: string
  readonly sortBy: ArchiveSortMode
}

export const DEFAULT_ARCHIVE_VIEW_STATE: TaskArchiveViewState = {
  segment: 'unarchived',
  query: '',
  statusFilter: 'all',
  tagFilter: '',
  botFilter: '',
  sortBy: 'updated'
}

export function belongsToOpenUnarchivedParent(
  row: HostedTask,
  byKey: ReadonlyMap<string, HostedTask>
): boolean {
  const seen = new Set([taskKey(row)])
  let pid = row.parent
  while (pid) {
    const pKey = taskKey(row, pid)
    if (seen.has(pKey)) break
    seen.add(pKey)
    const p = byKey.get(pKey)
    if (!p) break
    if (!p.archived && (p.status === 'todo' || p.status === 'in_progress')) {
      return true
    }
    pid = p.parent
  }
  return false
}

export interface TaskArchiveViewProps {
  readonly allRows: readonly HostedTask[]
  readonly state: TaskArchiveViewState
  readonly onStateChange: (patch: Partial<TaskArchiveViewState>) => void
  readonly progress: ReadonlyMap<string, { done: number; total: number }>
  readonly progressByHost?: ReadonlyMap<string, ReadonlyMap<string, { done: number; total: number }>>
  readonly botName?: (botId: string) => string | undefined
  readonly hostBadge?: (host: string) => HostBadgeMeta
  readonly readOnly?: (host: string) => boolean
  readonly busy?: boolean
  readonly onOpenTask: (task: HostedTask) => void
  readonly onReopen: (task: HostedTask) => void
  readonly onArchive: (task: HostedTask) => void
  readonly onRestore: (task: HostedTask) => void
  readonly onDelete: (task: HostedTask) => void
  readonly onArchiveAllUnarchived: () => void
  readonly onBatchArchive: (roots: readonly HostedTask[]) => void
  readonly onBatchRestore: (roots: readonly HostedTask[]) => void
  readonly onBatchDelete: (orderedRoots: readonly HostedTask[]) => void
}

export function TaskArchiveView({
  allRows,
  state,
  onStateChange,
  progress,
  progressByHost,
  botName,
  hostBadge,
  readOnly,
  busy = false,
  onOpenTask,
  onReopen,
  onArchive,
  onRestore,
  onDelete,
  onArchiveAllUnarchived,
  onBatchArchive,
  onBatchRestore,
  onBatchDelete
}: TaskArchiveViewProps) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)

  const [selectedKeys, setSelectedKeys] = useState<ReadonlySet<string>>(() => new Set())
  const [visibleLimit, setVisibleLimit] = useState(ARCHIVE_PAGE_STEP)
  const [batchDeleteConfirmOpen, setBatchDeleteConfirmOpen] = useState(false)

  useEffect(() => {
    setVisibleLimit(ARCHIVE_PAGE_STEP)
  }, [state.segment, state.query, state.statusFilter, state.tagFilter, state.botFilter, state.sortBy])

  const byKey = useMemo(() => new Map(allRows.map((r) => [taskKey(r), r])), [allRows])

  // Unarchived closed pool (excludes closed subtasks whose parent is still actively open & unarchived)
  const unarchivedPool = useMemo(
    () =>
      allRows.filter(
        (r) =>
          !r.archived &&
          (r.status === 'done' || r.status === 'cancelled') &&
          !belongsToOpenUnarchivedParent(r, byKey)
      ),
    [allRows, byKey]
  )
  const unarchivedPoolKeys = useMemo(() => new Set(unarchivedPool.map((r) => taskKey(r))), [unarchivedPool])
  const unarchivedRoots = useMemo(
    () => unarchivedPool.filter((r) => !r.parent || !unarchivedPoolKeys.has(taskKey(r, r.parent))),
    [unarchivedPool, unarchivedPoolKeys]
  )

  const archivedPool = useMemo(() => allRows.filter((r) => r.archived), [allRows])
  const archivedPoolKeys = useMemo(() => new Set(archivedPool.map((r) => taskKey(r))), [archivedPool])
  const archivedRoots = useMemo(
    () => archivedPool.filter((r) => !r.parent || !archivedPoolKeys.has(taskKey(r, r.parent))),
    [archivedPool, archivedPoolKeys]
  )

  const unarchivedCount = unarchivedRoots.length
  const archivedCount = archivedRoots.length
  const totalCount = unarchivedCount + archivedCount

  const segmentPool = useMemo(() => {
    if (state.segment === 'unarchived') return unarchivedPool
    if (state.segment === 'archived') return archivedPool
    return [...unarchivedPool, ...archivedPool]
  }, [state.segment, unarchivedPool, archivedPool])

  const availableTags = useMemo(() => {
    const tags = new Set<string>()
    for (const r of segmentPool) {
      for (const tag of r.tags) tags.add(tag)
    }
    return [...tags].sort((a, b) => a.localeCompare(b))
  }, [segmentPool])

  const availableBots = useMemo(() => {
    const bots = new Map<string, string>()
    for (const r of segmentPool) {
      if (r.assigneeBotId && !bots.has(r.assigneeBotId)) {
        bots.set(r.assigneeBotId, botName?.(r.assigneeBotId) ?? r.assigneeBotId)
      }
    }
    return [...bots.entries()].map(([id, name]) => ({ id, name }))
  }, [segmentPool, botName])

  const hasNarrowingCriteria = Boolean(
    state.query.trim() ||
      state.statusFilter !== 'all' ||
      (state.tagFilter && availableTags.includes(state.tagFilter)) ||
      (state.botFilter && availableBots.some((b) => b.id === state.botFilter))
  )

  const filteredRows = useMemo(() => {
    const lowerQuery = state.query.trim().toLowerCase()
    const effectiveTag = state.tagFilter && availableTags.includes(state.tagFilter) ? state.tagFilter : ''
    const effectiveBot =
      state.botFilter && availableBots.some((b) => b.id === state.botFilter) ? state.botFilter : ''

    const matchesItem = (r: HostedTask) => {
      if (!matchesTaskSearch(r, lowerQuery)) return false
      if (state.statusFilter === 'done' && r.status !== 'done') return false
      if (state.statusFilter === 'cancelled' && r.status !== 'cancelled') return false
      if (
        state.statusFilter === 'open_archived' &&
        !(r.archived && (r.status === 'todo' || r.status === 'in_progress'))
      ) {
        return false
      }
      if (effectiveTag && !r.tags.includes(effectiveTag)) return false
      if (effectiveBot && r.assigneeBotId !== effectiveBot) return false
      return true
    }

    const matchedPool = segmentPool.filter(matchesItem)
    const matchedKeys = new Set(matchedPool.map((r) => taskKey(r)))

    // Aggregate subtasks under their closed/archived parent when the parent itself is in the matched list
    // unless a search query explicitly hit the subtask text directly.
    const rows = matchedPool.filter((r) => {
      if (!r.parent) return true
      const parentInMatched = matchedKeys.has(taskKey(r, r.parent))
      if (!parentInMatched) return true
      if (lowerQuery && matchesTaskSearch(r, lowerQuery)) return true
      return false
    })

    const comparator = state.sortBy === 'created' ? newestTaskFirst : recentlyUpdatedTaskFirst
    return [...rows].sort(comparator)
  }, [
    segmentPool,
    state.query,
    state.statusFilter,
    state.tagFilter,
    state.botFilter,
    state.sortBy,
    availableTags,
    availableBots
  ])

  const filteredByKey = useMemo(() => new Map(filteredRows.map((r) => [taskKey(r), r])), [filteredRows])

  // Prune stale selections that are no longer in filteredRows
  useEffect(() => {
    setSelectedKeys((prev) => {
      if (prev.size === 0) return prev
      let changed = false
      const next = new Set<string>()
      for (const k of prev) {
        if (filteredByKey.has(k)) next.add(k)
        else changed = true
      }
      return changed ? next : prev
    })
  }, [filteredByKey])

  const selectedRows = useMemo(
    () => filteredRows.filter((r) => selectedKeys.has(taskKey(r))),
    [filteredRows, selectedKeys]
  )
  const selectedUnarchived = useMemo(
    () => selectedRows.filter((r) => !r.archived && !readOnly?.(r.host ?? '')),
    [selectedRows, readOnly]
  )
  const selectedArchived = useMemo(
    () => selectedRows.filter((r) => r.archived && !readOnly?.(r.host ?? '')),
    [selectedRows, readOnly]
  )
  const batchDeletePlan = useMemo(
    () => planBatchPermanentDelete(allRows, selectedArchived),
    [allRows, selectedArchived]
  )

  const allFilteredSelected = filteredRows.length > 0 && selectedRows.length === filteredRows.length
  const visibleRows = filteredRows.slice(0, visibleLimit)
  const remainingCount = Math.max(0, filteredRows.length - visibleRows.length)

  function toggleSelectAll() {
    if (allFilteredSelected) {
      setSelectedKeys(new Set())
    } else {
      setSelectedKeys(new Set(filteredRows.map((r) => taskKey(r))))
    }
  }

  function toggleSelectOne(key: string) {
    setSelectedKeys((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const statusOptions = useMemo(
    () => [
      { value: 'all', label: l('全部状态', 'All statuses') },
      { value: 'done', label: l('已完成', 'Completed') },
      { value: 'cancelled', label: l('已取消', 'Cancelled') },
      ...(state.segment !== 'unarchived'
        ? [{ value: 'open_archived', label: l('归档前未完成', 'Archived while open') }]
        : [])
    ],
    [state.segment, locale]
  )

  const sortOptions = useMemo(
    () => [
      { value: 'updated', label: l('按最后变更', 'Recently updated') },
      { value: 'created', label: l('按创建时间', 'Newest created') }
    ],
    [locale]
  )

  const tagOptions = useMemo(
    () => [
      { value: '__all__', label: l('全部标签', 'All tags') },
      ...availableTags.map((tag) => ({ value: tag, label: `#${tag}` }))
    ],
    [availableTags, locale]
  )

  const botOptions = useMemo(
    () => [
      { value: '__all__', label: l('全部指派', 'All Bots') },
      ...availableBots.map((b) => ({ value: b.id, label: b.name }))
    ],
    [availableBots, locale]
  )

  return (
    <div
      className="task-archive"
      data-archive-view="true"
      onScroll={(e) => {
        if (remainingCount <= 0) return
        const el = e.currentTarget
        if (el.scrollHeight - el.scrollTop - el.clientHeight < 180) {
          setVisibleLimit((n) => n + ARCHIVE_PAGE_STEP)
        }
      }}
    >
      <div className="task-archive__header">
        <div className="task-archive__top-row">
          <div className="task-archive__segments" role="tablist" aria-label={l('归档视图分段', 'Archive segments')}>
            <button
              type="button"
              role="tab"
              className="task-archive__segment"
              data-segment="unarchived"
              aria-selected={state.segment === 'unarchived'}
              data-active={state.segment === 'unarchived' || undefined}
              onClick={() => onStateChange({ segment: 'unarchived' })}
            >
              <span>{l('未归档', 'Unarchived')}</span>
              <small>{unarchivedCount}</small>
            </button>
            <button
              type="button"
              role="tab"
              className="task-archive__segment"
              data-segment="archived"
              aria-selected={state.segment === 'archived'}
              data-active={state.segment === 'archived' || undefined}
              onClick={() => onStateChange({ segment: 'archived' })}
            >
              <span>{l('已归档', 'Archived')}</span>
              <small>{archivedCount}</small>
            </button>
            <button
              type="button"
              role="tab"
              className="task-archive__segment"
              data-segment="all"
              aria-selected={state.segment === 'all'}
              data-active={state.segment === 'all' || undefined}
              onClick={() => onStateChange({ segment: 'all' })}
            >
              <span>{l('全部', 'All')}</span>
              <small>{totalCount}</small>
            </button>
          </div>

          {state.segment === 'unarchived' && unarchivedCount > 0 && !readOnly?.('') && (
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              data-archive-all="true"
              onClick={onArchiveAllUnarchived}
            >
              <ArchiveIcon size={13} aria-hidden />
              {l(`全部归档 (${unarchivedCount})`, `Archive all (${unarchivedCount})`)}
            </Button>
          )}
        </div>

        <div className="task-archive__filters">
          <div className="task-search task-archive__search">
            <SearchIcon size={14} aria-hidden />
            <input
              type="search"
              aria-label={l('搜索已结束与归档任务', 'Search closed & archived tasks')}
              placeholder={l(
                '搜索 #编号、标题、描述、验收标准、标签…',
                'Search #id, title, description, checklist, tags…'
              )}
              value={state.query}
              onChange={(e) => onStateChange({ query: e.target.value })}
            />
            {state.query && (
              <button
                type="button"
                className="task-search__close"
                aria-label={l('清除搜索', 'Clear search')}
                onClick={() => onStateChange({ query: '' })}
              >
                <CloseIcon size={12} />
              </button>
            )}
          </div>

          <div className="task-archive__filter-pills">
            <Select
              variant="pill"
              ariaLabel={l('状态筛选', 'Filter by status')}
              value={
                state.segment === 'unarchived' && state.statusFilter === 'open_archived'
                  ? 'all'
                  : state.statusFilter
              }
              options={statusOptions}
              onValueChange={(v) => onStateChange({ statusFilter: v as ArchiveStatusFilter })}
            />

            {availableTags.length > 0 && (
              <Select
                variant="pill"
                ariaLabel={l('标签筛选', 'Filter by tag')}
                value={state.tagFilter && availableTags.includes(state.tagFilter) ? state.tagFilter : '__all__'}
                options={tagOptions}
                onValueChange={(v) => onStateChange({ tagFilter: v === '__all__' ? '' : v })}
              />
            )}

            {availableBots.length > 0 && (
              <Select
                variant="pill"
                ariaLabel={l('Bot 筛选', 'Filter by Bot')}
                value={
                  state.botFilter && availableBots.some((b) => b.id === state.botFilter)
                    ? state.botFilter
                    : '__all__'
                }
                options={botOptions}
                onValueChange={(v) => onStateChange({ botFilter: v === '__all__' ? '' : v })}
              />
            )}

            <Select
              variant="pill"
              ariaLabel={l('排序方式', 'Sort order')}
              value={state.sortBy}
              options={sortOptions}
              onValueChange={(v) => onStateChange({ sortBy: v as ArchiveSortMode })}
            />
          </div>
        </div>

        {filteredRows.length > 0 && (
          <div className="task-archive__batch-bar" data-has-selection={selectedRows.length > 0 || undefined}>
            <label className="task-archive__select-all">
              <input
                type="checkbox"
                checked={allFilteredSelected}
                aria-label={l('全选当前筛选任务', 'Select all filtered tasks')}
                onChange={toggleSelectAll}
              />
              <span>
                {selectedRows.length > 0
                  ? l(`已选 ${selectedRows.length} 项`, `${selectedRows.length} selected`)
                  : l(`全选 (${filteredRows.length})`, `Select all (${filteredRows.length})`)}
              </span>
            </label>

            {selectedRows.length > 0 && (
              <div className="task-archive__batch-actions">
                {selectedUnarchived.length > 0 && (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy}
                    data-batch-action="archive"
                    onClick={() => {
                      const roots = deduplicateCascadeTargets(allRows, selectedUnarchived)
                      setSelectedKeys(new Set())
                      onBatchArchive(roots)
                    }}
                  >
                    <ArchiveIcon size={13} aria-hidden />
                    {l(`批量归档 (${selectedUnarchived.length})`, `Archive (${selectedUnarchived.length})`)}
                  </Button>
                )}

                {selectedArchived.length > 0 && (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy}
                    data-batch-action="restore"
                    onClick={() => {
                      const roots = deduplicateCascadeTargets(allRows, selectedArchived)
                      setSelectedKeys(new Set())
                      onBatchRestore(roots)
                    }}
                  >
                    <RotateCcwIcon size={13} aria-hidden />
                    {l(`批量恢复 (${selectedArchived.length})`, `Restore (${selectedArchived.length})`)}
                  </Button>
                )}

                {selectedArchived.length > 0 && (
                  <Tooltip
                    content={
                      batchDeletePlan.orderedRoots.length === 0
                        ? l(
                            '所选已归档任务被外部未删除任务依赖，请先解除引用',
                            'Selected archived tasks are referenced by external tasks'
                          )
                        : undefined
                    }
                  >
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={busy || batchDeletePlan.orderedRoots.length === 0}
                      data-batch-action="delete"
                      onClick={() => setBatchDeleteConfirmOpen(true)}
                    >
                      <TrashIcon size={13} aria-hidden />
                      {l(
                        `批量永久删除 (${batchDeletePlan.totalDeletedCount})`,
                        `Delete permanently (${batchDeletePlan.totalDeletedCount})`
                      )}
                    </Button>
                  </Tooltip>
                )}

                <Button size="sm" variant="ghost" onClick={() => setSelectedKeys(new Set())}>
                  {l('取消选择', 'Clear')}
                </Button>
              </div>
            )}
          </div>
        )}
      </div>

      {filteredRows.length === 0 ? (
        <div className="task-archive__empty">
          <EmptyState
            icon={<ArchiveIcon size={26} />}
            title={
              hasNarrowingCriteria
                ? l('没有匹配的已结束或归档任务', 'No matching closed or archived tasks')
                : state.segment === 'unarchived'
                  ? l('暂无未归档的已结束任务', 'No unarchived closed tasks')
                  : state.segment === 'archived'
                    ? l('暂无已归档任务', 'No archived tasks')
                    : l('暂无已结束或归档任务', 'No closed or archived tasks')
            }
            actions={
              hasNarrowingCriteria ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() =>
                    onStateChange({
                      query: '',
                      statusFilter: 'all',
                      tagFilter: '',
                      botFilter: ''
                    })
                  }
                >
                  {l('重置筛选', 'Reset filters')}
                </Button>
              ) : undefined
            }
          />
        </div>
      ) : (
        <div className="task-archive__list" role="list">
          {visibleRows.map((row) => {
            const key = taskKey(row)
            const host = row.host ?? ''
            const isChecked = selectedKeys.has(key)
            const rowReadOnly = Boolean(readOnly?.(host))
            const count = host ? progressByHost?.get(host)?.get(row.id) : progress.get(row.id)
            const parentTask = row.parent ? byKey.get(taskKey(row, row.parent)) : undefined
            const shortId = row.legacyLocalId ? String(row.legacyLocalId) : row.id.slice(0, 6)
            const assigned = row.assigneeBotId ? (botName?.(row.assigneeBotId) ?? row.assigneeBotId) : undefined
            const badge = host && hostBadge ? hostBadge(host) : undefined
            const timestampMs = state.sortBy === 'created' ? row.created : taskLastUpdatedMs(row)
            const delInfo = row.archived ? canPermanentlyDeleteTask(allRows, row) : { allowed: false, descendantCount: 0 }

            return (
              <div
                key={key}
                role="listitem"
                className="task-archive__row"
                data-archive-row={key}
                data-archived={row.archived || undefined}
                data-selected={isChecked || undefined}
              >
                <input
                  type="checkbox"
                  className="task-archive__checkbox"
                  checked={isChecked}
                  aria-label={l('选择任务 ', 'Select task ') + row.title}
                  onChange={() => toggleSelectOne(key)}
                />

                <span className="task-archive__status">
                  <TaskStatusBadge task={row} />
                  {row.archived && state.segment !== 'archived' && (
                    <span className="task-archive__arch-pill">{l('已归档', 'Archived')}</span>
                  )}
                </span>

                <button
                  type="button"
                  className="task-archive__title-btn"
                  data-archive-task-id={key}
                  onClick={() => onOpenTask(row)}
                >
                  <span className="task-archive__id">#{shortId}</span>
                  {parentTask && (
                    <span className="task-archive__parent-hint" title={parentTask.title}>
                      {parentTask.title} ›
                    </span>
                  )}
                  <span className="task-archive__title" title={row.title}>
                    {row.title}
                  </span>
                  {count && (
                    <small className="task-archive__subcount" title={l('子任务进度', 'Subtask progress')}>
                      {count.done}/{count.total}
                    </small>
                  )}
                </button>

                <span className="task-archive__meta">
                  {badge && <HostLabel name={badge.name} tone={badge.tone} offline={badge.offline} />}
                  {assigned && (
                    <span className="task-archive__bot">
                      <BotIcon size={11} aria-hidden />
                      <span>{assigned}</span>
                    </span>
                  )}
                  {row.tags.slice(0, 2).map((tag) => (
                    <span key={tag} className="task-tag-pill">
                      {tag}
                    </span>
                  ))}
                  {row.tags.length > 2 && <small className="task-archive__more-tags">+{row.tags.length - 2}</small>}
                  <time className="task-archive__time" dateTime={new Date(timestampMs).toISOString()}>
                    {formatTaskDate(timestampMs, locale)}
                  </time>
                </span>

                <span className="task-archive__actions">
                  {!row.archived ? (
                    <>
                      <Tooltip content={l('重新打开', 'Reopen')}>
                        <button
                          type="button"
                          className="task-archive__action-btn"
                          disabled={busy || rowReadOnly}
                          aria-label={l('重新打开 ', 'Reopen ') + row.title}
                          onClick={() => onReopen(row)}
                        >
                          <RotateCcwIcon size={13} aria-hidden />
                          <span>{l('重新打开', 'Reopen')}</span>
                        </button>
                      </Tooltip>
                      <Tooltip content={l('归档', 'Archive')}>
                        <button
                          type="button"
                          className="task-archive__action-btn"
                          disabled={busy || rowReadOnly}
                          aria-label={l('归档 ', 'Archive ') + row.title}
                          onClick={() => onArchive(row)}
                        >
                          <ArchiveIcon size={13} aria-hidden />
                          <span>{l('归档', 'Archive')}</span>
                        </button>
                      </Tooltip>
                    </>
                  ) : (
                    <>
                      <Tooltip content={l('恢复任务', 'Restore')}>
                        <button
                          type="button"
                          className="task-archive__action-btn"
                          disabled={busy || rowReadOnly}
                          aria-label={l('恢复 ', 'Restore ') + row.title}
                          onClick={() => onRestore(row)}
                        >
                          <RotateCcwIcon size={13} aria-hidden />
                          <span>{l('恢复', 'Restore')}</span>
                        </button>
                      </Tooltip>
                      <Tooltip
                        content={
                          delInfo.allowed
                            ? l('永久删除', 'Delete permanently')
                            : l(
                                '存在未归档子任务或外部任务依赖，请先解除引用',
                                'Referenced by external tasks or has unarchived subtasks'
                              )
                        }
                      >
                        <button
                          type="button"
                          className="task-archive__action-btn task-archive__action-btn--danger"
                          disabled={busy || rowReadOnly || !delInfo.allowed}
                          aria-label={l('永久删除 ', 'Delete permanently ') + row.title}
                          onClick={() => onDelete(row)}
                        >
                          <TrashIcon size={13} aria-hidden />
                          <span>{l('删除', 'Delete')}</span>
                        </button>
                      </Tooltip>
                    </>
                  )}
                </span>
              </div>
            )
          })}

          {remainingCount > 0 && (
            <button
              type="button"
              className="task-archive__load-more"
              onClick={() => setVisibleLimit((n) => n + ARCHIVE_PAGE_STEP)}
            >
              {l(`加载更多（剩余 ${remainingCount} 项）`, `Load more (${remainingCount} remaining)`)}
            </button>
          )}
        </div>
      )}

      {batchDeleteConfirmOpen && batchDeletePlan.orderedRoots.length > 0 && (
        <ConfirmDialog
          title={l('批量永久删除任务', 'Delete tasks permanently')}
          confirmLabel={l('确认永久删除', 'Delete permanently')}
          onClose={() => setBatchDeleteConfirmOpen(false)}
          onConfirm={() => {
            const ordered = batchDeletePlan.orderedRoots
            setBatchDeleteConfirmOpen(false)
            setSelectedKeys(new Set())
            onBatchDelete(ordered)
          }}
        >
          {batchDeletePlan.skippedCount > 0
            ? l(
                `永久删除后不可恢复，确认删除 ${batchDeletePlan.totalDeletedCount} 项已归档任务（含其归档子任务）？（另有 ${batchDeletePlan.skippedCount} 项因未归档或存在外部依赖将被跳过）`,
                `Permanently delete ${batchDeletePlan.totalDeletedCount} archived task(s) (including archived subtasks)? (${batchDeletePlan.skippedCount} unarchived or externally referenced item(s) will be skipped.)`
              )
            : l(
                `永久删除后不可恢复，确认删除这 ${batchDeletePlan.totalDeletedCount} 项已归档任务（含其下属已归档子任务）？`,
                `Permanently delete ${batchDeletePlan.totalDeletedCount} archived task(s) (including any archived subtasks)? This cannot be undone.`
              )}
        </ConfirmDialog>
      )}
    </div>
  )
}
