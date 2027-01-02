import { useEffect, useId, useMemo, useState } from 'react'
import {
  ArchiveIcon,
  BotIcon,
  CloseIcon,
  ConfirmDialog,
  EmptyState,
  HostLabel,
  RotateCcwIcon,
  SearchIcon,
  Tooltip,
  TrashIcon,
  useI18n,
  type HostBadgeMeta
} from '../../design-system/index.js'
import { tasks, type HostedTask } from '../../state-tasks/index.js'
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

export type ArchiveSegment = 'in_progress' | 'paused' | 'pending_review' | 'todo' | 'unarchived' | 'archived' | 'all'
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
  segment: 'all',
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
    if (!p.archived && p.status !== 'done' && p.status !== 'cancelled') {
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
  readonly onOpenSyncLog: () => void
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
  onOpenSyncLog,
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

  const selectAllId = useId()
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
  const unarchivedCount = unarchivedRoots.length
  const writableCount = unarchivedRoots.filter(row => !readOnly?.(row.host ?? '')).length
  const pools = useMemo(() => ({
    all: allRows,
    in_progress: allRows.filter(r => !r.archived && r.status === 'in_progress'),
    paused: allRows.filter(r => !r.archived && r.status === 'paused'),
    pending_review: allRows.filter(r => !r.archived && r.status === 'pending_review'),
    todo: allRows.filter(r => !r.archived && r.status === 'todo'),
    unarchived: unarchivedPool,
    archived: archivedPool
  }), [allRows, unarchivedPool, archivedPool])
  const segmentPool = pools[state.segment]
  function countRoots(rows: readonly HostedTask[]) {
    const keys = new Set(rows.map(row => taskKey(row)))
    return rows.filter(row => !row.parent || !keys.has(taskKey(row, row.parent))).length
  }
  const tabs = [
    ['all', l('全部', 'All'), countRoots(allRows)],
    ['in_progress', l('进行中', 'In progress'), countRoots(pools.in_progress)],
    ['pending_review', l('待验收', 'Pending review'), countRoots(pools.pending_review)],
    ['paused', l('已暂停', 'Paused'), countRoots(pools.paused)],
    ['todo', l('待办', 'To do'), countRoots(pools.todo)],
    ['unarchived', l('已结束', 'Closed'), unarchivedCount],
    ['archived', l('已归档', 'Archived'), countRoots(archivedPool)]
  ] as const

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

  // Compact rows omit history. Keep local results immediate and add ledger note matches.
  const query = state.query.trim()
  const [search, setSearch] = useState<{ query: string; ids?: Set<string>; failed?: boolean }>()
  useEffect(() => {
    if (!query) return
    let current = true
    const timer = window.setTimeout(() => {
      void tasks.search(query).then(result => {
        if (!current) return
        setSearch(result.ok ? { query, ids: new Set(result.value.map(t => t.id)) } : { query, failed: true })
      }).catch(() => {
        if (current) setSearch({ query, failed: true })
      })
    }, 200)
    return () => {
      current = false
      window.clearTimeout(timer)
    }
  }, [query, allRows])
  const matches = search?.query === query ? search : undefined
  const filteredRows = useMemo(() => {
    const lowerQuery = state.query.trim().toLowerCase()
    const effectiveTag = state.tagFilter && availableTags.includes(state.tagFilter) ? state.tagFilter : ''
    const effectiveBot =
      state.botFilter && availableBots.some((b) => b.id === state.botFilter) ? state.botFilter : ''

    const matchesItem = (r: HostedTask) => {
      if (!matchesTaskSearch(r, lowerQuery) && !matches?.ids?.has(r.id)) return false
      if (state.statusFilter === 'done' && r.status !== 'done') return false
      if (state.statusFilter === 'cancelled' && r.status !== 'cancelled') return false
      if (
        state.statusFilter === 'open_archived' &&
        !(r.archived && r.status !== 'done' && r.status !== 'cancelled')
      ) {
        return false
      }
      if (effectiveTag && !r.tags.includes(effectiveTag)) return false
      if (effectiveBot && r.assigneeBotId !== effectiveBot) return false
      return true
    }

    const matchedPool = segmentPool.filter(matchesItem)
    const matchedKeys = new Set(matchedPool.map((r) => taskKey(r)))

    // Aggregate subtasks under their parent when the parent itself is in the matched list
    // unless a search query explicitly hit the subtask text directly.
    const rows = matchedPool.filter((r) => {
      if (!r.parent) return true
      const parentInMatched = matchedKeys.has(taskKey(r, r.parent))
      if (!parentInMatched) return true
      return Boolean(lowerQuery)
    })

    const comparator = state.sortBy === 'created' ? newestTaskFirst : recentlyUpdatedTaskFirst
    return [...rows].sort(comparator)
  }, [
    segmentPool,
    matches,
    state.query,
    state.statusFilter,
    state.tagFilter,
    state.botFilter,
    state.sortBy,
    availableTags,
    availableBots
  ])

  const selectable = useMemo(() => filteredRows.filter(row =>
    !readOnly?.(row.host ?? '') && (row.archived || unarchivedPoolKeys.has(taskKey(row)))
  ), [filteredRows, readOnly, unarchivedPoolKeys])
  const selectableKeys = useMemo(() => new Set(selectable.map(row => taskKey(row))), [selectable])

  // Prune stale selections that are no longer in filteredRows
  useEffect(() => {
    setSelectedKeys((prev) => {
      if (prev.size === 0) return prev
      let changed = false
      const next = new Set<string>()
      for (const k of prev) {
        if (selectableKeys.has(k)) next.add(k)
        else changed = true
      }
      return changed ? next : prev
    })
  }, [selectableKeys])

  const selectedRows = useMemo(
    () => selectable.filter((r) => selectedKeys.has(taskKey(r))),
    [selectable, selectedKeys]
  )
  const selectedUnarchived = useMemo(
    () => selectedRows.filter((r) => unarchivedPoolKeys.has(taskKey(r)) && !readOnly?.(r.host ?? '')),
    [selectedRows, readOnly, unarchivedPoolKeys]
  )
  const selectedArchived = useMemo(
    () => selectedRows.filter((r) => r.archived && !readOnly?.(r.host ?? '')),
    [selectedRows, readOnly]
  )
  const batchDeletePlan = useMemo(
    () => planBatchPermanentDelete(allRows, selectedArchived),
    [allRows, selectedArchived]
  )

  const allFilteredSelected = selectable.length > 0 && selectable.every(row => selectedKeys.has(taskKey(row)))
  const visibleRows = filteredRows.slice(0, visibleLimit)
  const remainingCount = Math.max(0, filteredRows.length - visibleRows.length)

  function toggleSelectAll() {
    if (allFilteredSelected) {
      setSelectedKeys(new Set())
    } else {
      setSelectedKeys(new Set(selectable.map((r) => taskKey(r))))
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
          <div className="task-archive__segments" role="tablist" aria-label={l('任务筛选', 'Task filters')}>
            {tabs.map(([segment, label, count]) => (
              <v-button key={segment} type="button" role="tab" className="task-archive__segment"
                data-segment={segment} aria-selected={String(state.segment === segment)}
                data-active={state.segment === segment ? 'true' : undefined}
                onClick={() => onStateChange({ segment, statusFilter: 'all', botFilter: '', tagFilter: '' })}>
                <span>{label}</span> <small>{count}</small>
              </v-button>
            ))}
          </div>

          <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" onClick={onOpenSyncLog}>
            {l('同步与合并记录', 'Sync & merge log')}
          </v-button>
          {state.segment === 'unarchived' && writableCount > 0 && (
            <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
              size="sm"
              disabled={busy}
              data-archive-all="true"
              onClick={onArchiveAllUnarchived}
            >
              <ArchiveIcon size={13} aria-hidden />
              {l(`全部归档 (${writableCount})`, `Archive all (${writableCount})`)}
            </v-button>
          )}
        </div>

        {matches?.failed && <span role="status">{l('暂时无法检索备注与交付，显示本地匹配项', 'Note search unavailable. Showing local matches.')}</span>}
        <div className="task-archive__filters">
          <div className="task-search task-archive__search">
            <SearchIcon size={14} aria-hidden />
            <v-input
              type="search"
              aria-label={l('搜索全部任务', 'Search all tasks')}
              placeholder={l(
                '搜索 #编号、标题、描述、验收标准、标签、备注与交付…',
                'Search #id, title, description, checklist, tags, notes and deliveries…'
              )}
              value={state.query}
              oninput={(e) => onStateChange({ query: e.detail.value })}
            />
            {state.query && (
              <v-button
                type="button"
                className="task-search__close"
                aria-label={l('清除搜索', 'Clear search')}
                onClick={() => onStateChange({ query: '' })}
              >
                <CloseIcon size={12} />
              </v-button>
            )}
          </div>

          <div className="task-archive__filter-pills">
            {['all', 'archived', 'unarchived'].includes(state.segment) && <v-select className="hb-select hb-select--pill"
              aria-label={l('状态筛选', 'Filter by status')}
              value={
                state.segment === 'unarchived' && state.statusFilter === 'open_archived'
                  ? 'all'
                  : state.statusFilter
              }
              options={statusOptions}
              onchange={({ detail: { value: v } }) => onStateChange({ statusFilter: v as ArchiveStatusFilter })}
            />}

            {availableTags.length > 0 && (
              <v-select className="hb-select hb-select--pill"
                aria-label={l('标签筛选', 'Filter by tag')}
                value={state.tagFilter && availableTags.includes(state.tagFilter) ? state.tagFilter : '__all__'}
                options={tagOptions}
                onchange={({ detail: { value: v } }) => onStateChange({ tagFilter: v === '__all__' ? '' : v })}
              />
            )}

            {availableBots.length > 0 && (
              <v-select className="hb-select hb-select--pill"
                aria-label={l('Bot 筛选', 'Filter by Bot')}
                value={
                  state.botFilter && availableBots.some((b) => b.id === state.botFilter)
                    ? state.botFilter
                    : '__all__'
                }
                options={botOptions}
                onchange={({ detail: { value: v } }) => onStateChange({ botFilter: v === '__all__' ? '' : v })}
              />
            )}

            <v-select className="hb-select hb-select--pill"
              aria-label={l('排序方式', 'Sort order')}
              value={state.sortBy}
              options={sortOptions}
              onchange={({ detail: { value: v } }) => onStateChange({ sortBy: v as ArchiveSortMode })}
            />
          </div>
        </div>

        {selectable.length > 0 && (
          <div className="task-archive__batch-bar" data-has-selection={selectedRows.length > 0 || undefined}>
            <div className="task-archive__select-all">
              <v-checkbox id={selectAllId}
                checked={allFilteredSelected}
                aria-label={l('全选当前筛选任务', 'Select all filtered tasks')}
                onchange={toggleSelectAll}
              />
              <label htmlFor={selectAllId}>
                {selectedRows.length > 0
                  ? l(`已选 ${selectedRows.length} 项`, `${selectedRows.length} selected`)
                  : l(`全选 (${selectable.length})`, `Select all (${selectable.length})`)}
              </label>
            </div>

            {selectedRows.length > 0 && (
              <div className="task-archive__batch-actions">
                {selectedUnarchived.length > 0 && (
                  <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
                    size="sm"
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
                  </v-button>
                )}

                {selectedArchived.length > 0 && (
                  <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
                    size="sm"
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
                  </v-button>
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
                    <v-button className="hb-btn hb-btn--danger hb-btn--sm"
                      size="sm"
                      disabled={busy || batchDeletePlan.orderedRoots.length === 0}
                      data-batch-action="delete"
                      onClick={() => setBatchDeleteConfirmOpen(true)}
                    >
                      <TrashIcon size={13} aria-hidden />
                      {l(
                        `批量永久删除 (${batchDeletePlan.totalDeletedCount})`,
                        `Delete permanently (${batchDeletePlan.totalDeletedCount})`
                      )}
                    </v-button>
                  </Tooltip>
                )}

                <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" onClick={() => setSelectedKeys(new Set())}>
                  {l('取消选择', 'Clear')}
                </v-button>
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
                ? l('没有匹配的任务', 'No matching tasks')
                : state.segment === 'unarchived'
                  ? l('暂无未归档的已结束任务', 'No unarchived closed tasks')
                  : state.segment === 'archived'
                    ? l('暂无已归档任务', 'No archived tasks')
                    : l('暂无任务', 'No tasks')
            }
            actions={
              hasNarrowingCriteria ? (
                <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
                  size="sm"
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
                </v-button>
              ) : undefined
            }
          />
        </div>
      ) : (
        <div className="task-archive__list" role="list">
          {visibleRows.map((row) => {
            const key = taskKey(row)
            const host = row.host ?? ''
            const isChecked = selectableKeys.has(key) && selectedKeys.has(key)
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
                <v-checkbox
                  className="task-archive__checkbox"
                  disabled={!selectableKeys.has(key)}
                  checked={isChecked}
                  aria-label={l('选择任务 ', 'Select task ') + row.title}
                  onchange={() => toggleSelectOne(key)}
                />

                <span className="task-archive__status">
                  <TaskStatusBadge task={row} />
                  {row.archived && state.segment !== 'archived' && (
                    <span className="task-archive__arch-pill">{l('已归档', 'Archived')}</span>
                  )}
                </span>

                <v-button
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
                </v-button>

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
                  {!row.archived && !unarchivedPoolKeys.has(key) ? null : !row.archived ? (
                    <>
                      <Tooltip content={l('重新打开', 'Reopen')}>
                        <v-button
                          type="button"
                          className="task-archive__action-btn"
                          disabled={busy || rowReadOnly}
                          aria-label={l('重新打开 ', 'Reopen ') + row.title}
                          onClick={() => onReopen(row)}
                        >
                          <RotateCcwIcon size={13} aria-hidden />
                          <span>{l('重新打开', 'Reopen')}</span>
                        </v-button>
                      </Tooltip>
                      <Tooltip content={l('归档', 'Archive')}>
                        <v-button
                          type="button"
                          className="task-archive__action-btn"
                          disabled={busy || rowReadOnly}
                          aria-label={l('归档 ', 'Archive ') + row.title}
                          onClick={() => onArchive(row)}
                        >
                          <ArchiveIcon size={13} aria-hidden />
                          <span>{l('归档', 'Archive')}</span>
                        </v-button>
                      </Tooltip>
                    </>
                  ) : (
                    <>
                      <Tooltip content={l('恢复任务', 'Restore')}>
                        <v-button
                          type="button"
                          className="task-archive__action-btn"
                          disabled={busy || rowReadOnly}
                          aria-label={l('恢复 ', 'Restore ') + row.title}
                          onClick={() => onRestore(row)}
                        >
                          <RotateCcwIcon size={13} aria-hidden />
                          <span>{l('恢复', 'Restore')}</span>
                        </v-button>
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
                        <v-button
                          type="button"
                          className="task-archive__action-btn task-archive__action-btn--danger"
                          disabled={busy || rowReadOnly || !delInfo.allowed}
                          aria-label={l('永久删除 ', 'Delete permanently ') + row.title}
                          onClick={() => onDelete(row)}
                        >
                          <TrashIcon size={13} aria-hidden />
                          <span>{l('删除', 'Delete')}</span>
                        </v-button>
                      </Tooltip>
                    </>
                  )}
                </span>
              </div>
            )
          })}

          {remainingCount > 0 && (
            <v-button
              type="button"
              className="task-archive__load-more"
              onClick={() => setVisibleLimit((n) => n + ARCHIVE_PAGE_STEP)}
            >
              {l(`加载更多（剩余 ${remainingCount} 项）`, `Load more (${remainingCount} remaining)`)}
            </v-button>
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
