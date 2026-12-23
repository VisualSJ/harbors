import { useEffect, useRef, useState } from 'react'
import {
  isRecurringSchedule,
  type PermissionTier,
  type TaskCommand,
  type TaskRecurrence,
  type TaskRecord,
  type TaskSessionMirror
} from '@harbor/contracts'
import {
  Banner,
  BotIcon,
  Button,
  CalendarIcon,
  CheckIcon,
  ClockIcon,
  CloseIcon,
  DropdownMenu,
  FlagIcon,
  LinkIcon,
  MoreIcon,
  PlayIcon,
  PlusIcon,
  Popover,
  Select,
  ShieldIcon,
  StarIcon,
  TagIcon,
  TaskIcon,
  Tooltip,
  type DropdownMenuItemSpec,
  useI18n
} from '../../design-system/index.js'
import { DueDatePopover, PlannedDatePopover } from './TaskDatePopover.js'
import { TaskLinkedSessionsList, TaskSessionLinkPopover } from './TaskSessionLinks.js'
import {
  canEditTask,
  formatMissedTime,
  formatShortDay,
  formatShortDue,
  parseChecklist,
  resolveLinkedSessions,
  safetyModeShortLabel,
  serializeChecklist,
  taskLaunchSafetyOptions,
  taskSessionIds,
  type ChecklistItem,
  type TaskLinkedSessionOption
} from './task-view.js'

export interface TaskAssigneeChoice {
  readonly id: string
  readonly name: string
  readonly agentKind?: string | null
  readonly supportedSafetyModes?: readonly PermissionTier[]
  readonly nativeLaunchModes?: readonly import('@harbor/contracts').AgentConfigChoice[]
}

export interface InlineCreateInitial {
  readonly title?: string
  readonly description?: string
  readonly acceptance?: string
  readonly planned?: string | null
  readonly due?: number | null
  readonly tags?: readonly string[]
  readonly assigneeBotId?: string | null
  readonly launchSafetyMode?: PermissionTier | null
  readonly nativeLaunchMode?: { readonly agent: string; readonly value: string } | null
  readonly sessionIds?: readonly string[]
  readonly priority?: number
  readonly parent?: string | null
}

export function TaskInlineCreateCard({
  initial,
  today,
  assignees = [],
  sessions = [],
  knownTags = [],
  hostOptions,
  selectedHost = '',
  onHostChange,
  busy,
  error,
  onCreate,
  onCreateAndStart,
  onCancel
}: {
  initial: InlineCreateInitial
  today: string
  assignees?: readonly TaskAssigneeChoice[]
  sessions?: readonly TaskLinkedSessionOption[]
  knownTags?: readonly string[]
  hostOptions?: readonly { value: string; label: string; disabled?: boolean }[]
  selectedHost?: string
  onHostChange?: (host: string) => void
  busy?: boolean
  error?: string
  onCreate: (
    fields: NonNullable<TaskCommand['fields']>,
    keepOpen: boolean,
    recurrence?: TaskRecurrence
  ) => Promise<boolean>
  onCreateAndStart?: (
    fields: NonNullable<TaskCommand['fields']>,
    recurrence?: TaskRecurrence
  ) => Promise<boolean>
  onCancel: () => void
}) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const titleRef = useRef<HTMLInputElement>(null)
  const [title, setTitle] = useState(initial.title ?? '')
  const [description, setDescription] = useState(initial.description ?? '')
  const [items, setItems] = useState<ChecklistItem[]>(() => parseChecklist(initial.acceptance ?? ''))
  const [showChecklist, setShowChecklist] = useState(() => items.length > 0)
  const [planned, setPlanned] = useState<string | null>(initial.planned ?? null)
  const [due, setDue] = useState<number | null>(initial.due ?? null)
  const [tags, setTags] = useState<string[]>(() => [...(initial.tags ?? [])])
  const [tagDraft, setTagDraft] = useState('')
  const [assigneeBotId, setAssigneeBotId] = useState<string | null>(initial.assigneeBotId ?? null)
  const [launchSafetyMode, setLaunchSafetyMode] = useState<string | null>(initial.nativeLaunchMode ? `@native:${initial.nativeLaunchMode.value}` : initial.launchSafetyMode ?? null)
  const [sessionIds, setSessionIds] = useState<string[]>(() => [...(initial.sessionIds ?? [])])
  const [priority, setPriority] = useState<number>(initial.priority ?? 2)
  const [recurrence, setRecurrence] = useState<TaskRecurrence | undefined>(undefined)
  const [tagOpen, setTagOpen] = useState(false)
  const [botOpen, setBotOpen] = useState(false)
  const [safetyOpen, setSafetyOpen] = useState(false)

  useEffect(() => {
    titleRef.current?.focus()
  }, [])

  function buildFields(clean: string): NonNullable<TaskCommand['fields']> {
    return {
      title: clean,
      description: description.trim(),
      acceptance: serializeChecklist(items),
      planned,
      due,
      tags,
      assigneeBotId,
      ...(assigneeBotId && launchSafetyMode?.startsWith('@native:')
        ? { nativeLaunchMode: { agent: assignees.find(a => a.id === assigneeBotId)?.agentKind ?? '', value: launchSafetyMode.slice(8) } }
        : assigneeBotId && launchSafetyMode ? { launchSafetyMode: launchSafetyMode as PermissionTier } : {}),
      ...(sessionIds.length ? { sessionIds } : {}),
      priority,
      parent: initial.parent ?? null
    }
  }

  async function submit(keepOpen: boolean, startImmediately = false) {
    const clean = title.trim()
    if (!clean || busy) return
    const fields = buildFields(clean)
    const schedule = recurrence && {
      ...recurrence,
      ...(fields.nativeLaunchMode ? { nativeLaunchMode: fields.nativeLaunchMode } : {}),
      ...(fields.launchSafetyMode ? { launchSafetyMode: fields.launchSafetyMode } : {})
    }
    if (startImmediately && onCreateAndStart) {
      await onCreateAndStart(fields, schedule)
      return
    }
    const ok = await onCreate(fields, keepOpen, schedule)
    if (ok && keepOpen) {
      setTitle('')
      setDescription('')
      setItems([])
      setShowChecklist(false)
      setDue(null)
      setTags([])
      setSessionIds([])
      setRecurrence(undefined)
      titleRef.current?.focus()
    }
  }

  const dueInfo = due != null ? formatShortDue(due, today, locale) : undefined
  const assignedBot = assigneeBotId ? assignees.find((a) => a.id === assigneeBotId)?.name ?? assigneeBotId : undefined
  const mergedTags = Array.from(new Set([...knownTags, ...tags]))

  return (
    <div
      className="task-inline-card task-inline-card--create"
      data-creating="true"
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return
        if (!e.currentTarget.contains(e.target as Node)) return
        if (e.key === 'Escape') {
          e.stopPropagation()
          onCancel()
        } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          e.preventDefault()
          void submit(true)
        }
      }}
    >
      {error && <Banner variant="danger">{error}</Banner>}
      <div className="task-inline-card__head">
        <span className="task-checkbox task-checkbox--draft" aria-hidden />
        <input
          ref={titleRef}
          className="task-inline-card__title"
          aria-label={l('任务标题', 'Task title')}
          placeholder={initial.parent ? l('添加子任务…', 'New subtask…') : l('新建待办…', 'New To-Do')}
          maxLength={160}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
              e.preventDefault()
              void submit(false)
            }
          }}
        />
      </div>

      <div className="task-inline-card__body">
        <textarea
          rows={1}
          className="task-inline-card__notes"
          aria-label={l('备注', 'Notes')}
          placeholder={l('备注', 'Notes')}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />

        {showChecklist && (
          <ChecklistEditor
            items={items}
            onChange={setItems}
          />
        )}

        {tags.length > 0 && (
          <div className="task-inline-card__tags">
            {tags.map((tag) => (
              <button
                type="button"
                key={tag}
                className="task-tag-pill task-tag-pill--removable"
                onClick={() => setTags(tags.filter((t) => t !== tag))}
              >
                {tag} <CloseIcon size={10} />
              </button>
            ))}
          </div>
        )}

        {sessionIds.length > 0 && (
          <div className="task-inline-card__tags">
            {sessionIds.map((sid) => {
              const info = sessions.find((s) => s.id === sid)
              const label = info ? [info.scopeName, info.title].filter(Boolean).join(' · ') : sid
              return (
                <button
                  type="button"
                  key={sid}
                  className="task-tag-pill task-tag-pill--removable"
                  onClick={() => setSessionIds(sessionIds.filter((id) => id !== sid))}
                >
                  <LinkIcon size={10} />
                  <span>{label}</span>
                  <CloseIcon size={10} />
                </button>
              )
            })}
          </div>
        )}

        <div className="task-inline-card__bar">
          <PlannedDatePopover
            value={planned}
            today={today}
            tooltip={l('计划日期', 'Planned day')}
            recurrence={recurrence}
            hasBot={Boolean(assigneeBotId)}
            onSelectRecurrence={setRecurrence}
            trigger={
              <button
                type="button"
                className="task-attr-chip"
                data-active={!!planned || undefined}
                data-today={planned === today || undefined}
                aria-label={l('计划日期', 'Planned day')}
              >
                {planned === today ? (
                  <StarIcon size={13} fill="currentColor" />
                ) : (
                  <CalendarIcon size={13} />
                )}
                {planned && <span>{formatShortDay(planned, today, locale)}</span>}
              </button>
            }
            onSelect={setPlanned}
          />

          <DueDatePopover
            value={due}
            today={today}
            tooltip={l('截止日期', 'Deadline')}
            trigger={
              <button
                type="button"
                className="task-attr-chip"
                data-active={due != null || undefined}
                data-urgent={dueInfo?.urgent || undefined}
                aria-label={l('截止日期', 'Deadline')}
              >
                <FlagIcon size={13} />
                {dueInfo && <span>{dueInfo.label}</span>}
              </button>
            }
            onSelect={setDue}
          />

          <Popover
            open={tagOpen}
            onOpenChange={setTagOpen}
            className="task-tag-popover"
            tooltip={l('标签', 'Tags')}
            trigger={
              <button
                type="button"
                className="task-attr-chip"
                data-active={tags.length > 0 || undefined}
                aria-label={l('标签', 'Tags')}
              >
                <TagIcon size={13} />
                {tags.length > 0 && <span>{tags.length}</span>}
              </button>
            }
          >
            <TagPickerBody
              tags={tags}
              knownTags={mergedTags}
              draft={tagDraft}
              setDraft={setTagDraft}
              onChange={setTags}
            />
          </Popover>

          <TaskSessionLinkPopover
            sessions={sessions}
            linkedIds={sessionIds}
            tooltip={l('关联会话', 'Link session')}
            onToggle={(sid, next) =>
              setSessionIds((prev) => (next ? (prev.includes(sid) ? prev : [...prev, sid]) : prev.filter((id) => id !== sid)))
            }
            trigger={
              <button
                type="button"
                className="task-attr-chip"
                data-active={sessionIds.length > 0 || undefined}
                aria-label={l('关联会话', 'Link session')}
              >
                <LinkIcon size={13} />
                {sessionIds.length > 0 && <span>{sessionIds.length}</span>}
              </button>
            }
          />

          {assignees.length > 0 && (
            <Popover
              open={botOpen}
              onOpenChange={setBotOpen}
              className="task-bot-popover"
              tooltip={l('指派 Bot', 'Assign Bot')}
              trigger={
                <button
                  type="button"
                  className="task-attr-chip"
                  data-active={!!assigneeBotId || undefined}
                  aria-label={l('指派 Bot', 'Assign Bot')}
                >
                  <BotIcon size={13} />
                  {assignedBot && <span>{assignedBot}</span>}
                </button>
              }
            >
              <div className="task-popover-presets">
                <button
                  type="button"
                  className="task-popover-preset"
                  data-active={!assigneeBotId || undefined}
                  onClick={() => {
                    setAssigneeBotId(null)
                    setLaunchSafetyMode(null)
                    setBotOpen(false)
                  }}
                >
                  <span>{l('我自己（个人待办）', 'Myself (Personal)')}</span>
                </button>
                {assignees.map((a) => (
                  <button
                    type="button"
                    key={a.id}
                    className="task-popover-preset"
                    data-active={assigneeBotId === a.id || undefined}
                    onClick={() => {
                      if (a.id !== assigneeBotId) setLaunchSafetyMode(null)
                      setAssigneeBotId(a.id)
                      setBotOpen(false)
                    }}
                  >
                    <BotIcon size={13} />
                    <span>{a.name}</span>
                  </button>
                ))}
              </div>
            </Popover>
          )}

          {assigneeBotId && !recurrence && sessionIds.length === 0 && (
            <Popover
              open={safetyOpen}
              onOpenChange={setSafetyOpen}
              className="task-bot-popover"
              tooltip={l('启动权限档位', 'Launch permission')}
              trigger={
                <button
                  type="button"
                  className="task-attr-chip"
                  data-active={!!launchSafetyMode || undefined}
                  aria-label={l('启动权限档位', 'Launch permission')}
                >
                  <ShieldIcon size={13} />
                  {launchSafetyMode && <span>{launchSafetyMode.startsWith('@native:')
                    ? taskLaunchSafetyOptions(assignees.find(a => a.id === assigneeBotId)).find(option => option.value === launchSafetyMode)?.en ?? launchSafetyMode.slice(8)
                    : safetyModeShortLabel(launchSafetyMode as PermissionTier, locale)}</span>}
                </button>
              }
            >
              <div className="task-popover-presets">
                {taskLaunchSafetyOptions(assignees.find(a => a.id === assigneeBotId)).map((opt) => {
                  const val = opt.value === 'inherit' ? null : opt.value
                  return (
                    <button
                      type="button"
                      key={opt.value}
                      className="task-popover-preset"
                      data-active={launchSafetyMode === val || undefined}
                      onClick={() => {
                        setLaunchSafetyMode(val)
                        setSafetyOpen(false)
                      }}
                    >
                      <span>{l(opt.zh, opt.en)}</span>
                    </button>
                  )
                })}
              </div>
            </Popover>
          )}

          <Tooltip content={l('检查清单', 'Checklist')}>
            <button
              type="button"
              className="task-attr-chip"
              data-active={showChecklist || undefined}
              aria-label={l('检查清单', 'Checklist')}
              onClick={() => {
                setShowChecklist(true)
                if (!items.length) setItems([{ checked: false, text: '' }])
              }}
            >
              <TaskIcon size={13} />
            </button>
          </Tooltip>

          <Tooltip content={priority <= 1 ? l('已标为重要 (P1)', 'Important (P1)') : l('标为重要 (P1)', 'Mark important (P1)')}>
            <button
              type="button"
              className="task-attr-chip"
              data-active={priority <= 1 || undefined}
              aria-label={l('重要', 'Important')}
              onClick={() => setPriority(priority <= 1 ? 2 : 1)}
            >
              <span>!</span>
            </button>
          </Tooltip>

          {hostOptions && hostOptions.length > 1 && onHostChange && (
            <div className="task-inline-host">
              <Select
                ariaLabel={l('所属主机', 'Host')}
                value={selectedHost || 'local'}
                options={[...hostOptions]}
                onValueChange={(v) => onHostChange(v === 'local' ? '' : v)}
              />
            </div>
          )}

          <div className="task-inline-card__submit">
            <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
              {l('取消', 'Cancel')}
            </Button>
            {assigneeBotId && !recurrence && sessionIds.length === 0 && onCreateAndStart && (
              <Tooltip content={l('保存并立即启动 Bot 发送完整任务信息', 'Save and launch Bot immediately')}>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy || !title.trim()}
                  onClick={() => void submit(false, true)}
                >
                  <PlayIcon size={11} aria-hidden />
                  {l('添加并启动', 'Add & Launch')}
                </Button>
              </Tooltip>
            )}
            <Tooltip
              content={
                assigneeBotId && !recurrence && sessionIds.length === 0
                  ? l('先存为待开始草稿，完善后手动启动 Bot', 'Save as to-do draft; launch Bot when ready')
                  : undefined
              }
            >
              <Button size="sm" variant="primary" disabled={busy || !title.trim()} onClick={() => void submit(false)}>
                {l('添加', 'Add')}
              </Button>
            </Tooltip>
          </div>
        </div>
      </div>
    </div>
  )
}

export interface EditDraft {
  title?: string
  description?: string
  items?: ChecklistItem[]
  tagDraft?: string
}

export function TaskInlineEditCard({
  task,
  drafts,
  today,
  assignees = [],
  sessions = [],
  sessionsById,
  knownTags = [],
  sourceRuleRecurrence,
  botName,
  mirror,
  resolveSessionMirror,
  blocked,
  readOnly,
  busy,
  error,
  onToggleComplete,
  onSaveFields,
  onCommand,
  onOpenSession,
  onSendToSession,
  onOpenActivity,
  onAddSubtask,
  onDuplicate,
  onCollapse
}: {
  task: TaskRecord & { host?: string }
  drafts?: Map<string, EditDraft>
  today: string
  assignees?: readonly TaskAssigneeChoice[]
  sessions?: readonly TaskLinkedSessionOption[]
  sessionsById?: ReadonlyMap<string, TaskLinkedSessionOption>
  knownTags?: readonly string[]
  sourceRuleRecurrence?: TaskRecurrence
  botName?: (botId: string) => string | undefined
  mirror?: TaskSessionMirror
  resolveSessionMirror?: (sessionId: string) => TaskSessionMirror | undefined
  blocked?: boolean
  readOnly?: boolean
  busy?: boolean
  error?: string
  onToggleComplete: () => void
  onSaveFields: (fields: NonNullable<TaskCommand['fields']>) => Promise<boolean>
  onCommand: (action: TaskCommand['action'], extra?: Partial<TaskCommand>) => void
  onOpenSession?: (sessionId: string) => void
  onSendToSession?: (sessionId: string) => Promise<void> | void
  onOpenActivity: () => void
  onAddSubtask: () => void
  onDuplicate: () => void
  onCollapse: () => void
}) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const editable = !readOnly && canEditTask(task)
  const key = (task.host ?? '') + ':' + task.id
  const [draft, setDraft] = useState<EditDraft>(() => drafts?.get(key) ?? {})
  function update(fields: EditDraft) {
    const next = { ...draft, ...fields }
    drafts?.set(key, next)
    setDraft(next)
  }
  const title = draft.title ?? task.title
  const description = draft.description ?? task.description
  const items = draft.items ?? parseChecklist(task.acceptance)
  const tagDraft = draft.tagDraft ?? ''
  const setTagDraft = (value: string) => update({ tagDraft: value })
  const setItems = (value: ChecklistItem[]) => update({ items: value })
  const [showChecklist, setShowChecklist] = useState(() => items.length > 0)
  const [tagOpen, setTagOpen] = useState(false)
  const [botOpen, setBotOpen] = useState(false)
  const [safetyOpen, setSafetyOpen] = useState(false)

  // A refresh can acknowledge one field while the next one is already being typed.
  useEffect(() => {
    const next = { ...draft }
    if (draft.title === task.title) delete next.title
    if (draft.description === task.description) delete next.description
    if (draft.items && draft.items.every(item => item.text.trim()) &&
      serializeChecklist(draft.items) === task.acceptance) delete next.items
    if (Object.keys(next).length !== Object.keys(draft).length) {
      drafts?.set(key, next)
      setDraft(next)
    }
  }, [task, draft, drafts, key])

  function getDirtyTextFields(): NonNullable<TaskCommand['fields']> | undefined {
    if (!editable) return undefined
    const acceptance = draft.items ? serializeChecklist(items) : task.acceptance
    const fields = {
      ...(draft.title !== undefined && title.trim() && title.trim() !== task.title ? { title: title.trim() } : {}),
      ...(description !== task.description ? { description } : {}),
      ...(acceptance !== task.acceptance ? { acceptance } : {})
    }
    return Object.keys(fields).length ? fields : undefined
  }

  // Blur and the ensuing button click can request the same save before React
  // receives the updated record. Share that result before running the action.
  const saving = useRef<Promise<boolean> | null>(null)
  function flushTextIfChanged(): Promise<boolean> {
    if (saving.current) return saving.current
    const dirty = getDirtyTextFields()
    if (!dirty) return Promise.resolve(true)
    saving.current = onSaveFields(dirty).finally(() => { saving.current = null })
    return saving.current
  }

  async function saveFieldsWithFlush(extra: NonNullable<TaskCommand['fields']>): Promise<boolean> {
    const dirty = getDirtyTextFields()
    return onSaveFields(dirty ? { ...dirty, ...extra } : extra)
  }

  async function commandWithFlush(action: TaskCommand['action'], extra?: Partial<TaskCommand>) {
    const saved = await flushTextIfChanged()
    if (!saved) return
    onCommand(action, extra)
  }

  async function sendToSessionWithFlush(sessionId: string) {
    if (!onSendToSession) return
    const saved = await flushTextIfChanged()
    if (!saved) return
    await onSendToSession(sessionId)
  }

  const isDone = task.status === 'done' || task.status === 'cancelled'
  const isRule = isRecurringSchedule(task.schedule)
  const dueInfo = task.due != null ? formatShortDue(task.due, today, locale) : undefined
  const assignedLabel = task.assigneeBotId ? (botName?.(task.assigneeBotId) ?? task.assigneeBotId) : undefined
  const mergedTags = Array.from(new Set([...knownTags, ...task.tags]))
  const linkedIds = taskSessionIds(task)
  const resolvedSessions = resolveLinkedSessions(task, {
    sessionsById,
    resolveMirror: resolveSessionMirror ?? (mirror ? () => mirror : undefined),
    botName,
    locale
  })

  const moreItems: DropdownMenuItemSpec[] = []
  const sendableSessions = resolvedSessions.filter((s) => s.kind !== 'terminal' && !s.isRemoteOffline)
  const willLaunchBot = Boolean(task.assigneeBotId && linkedIds.length === 0)
  if (editable && !isRule) {
    if (task.status === 'todo' && !blocked && !task.launchError && task.missedScheduleAtMs === undefined) {
      moreItems.push({
        id: 'start',
        label: willLaunchBot ? l('启动 Bot', 'Launch Bot') : l('开始推进', 'Start working'),
        onSelect: () => void commandWithFlush('start')
      })
    }
    if (onSendToSession && sendableSessions.length === 1) {
      moreItems.push({
        id: 'send-session',
        label: l('发送任务内容到会话', 'Send task to session'),
        onSelect: () => void sendToSessionWithFlush(sendableSessions[0]!.id)
      })
    }
    if (task.status === 'in_progress') {
      moreItems.push({
        id: 'backlog',
        label: l('退回待开始', 'Return to to-do'),
        onSelect: () => void commandWithFlush('backlog')
      })
    }
    if (isDone) {
      moreItems.push({
        id: 'reopen',
        label: l('重新打开', 'Reopen'),
        onSelect: () => void commandWithFlush('reopen')
      })
    }
    moreItems.push({
      id: 'priority',
      label: task.priority <= 1 ? l('设为普通优先级', 'Normal priority') : l('标为重要 (P1)', 'Mark important (P1)'),
      onSelect: () => void saveFieldsWithFlush({ priority: task.priority <= 1 ? 2 : 1 })
    })
    moreItems.push({
      id: 'subtask',
      label: l('添加子任务', 'Add subtask'),
      onSelect: onAddSubtask
    })
  }
  moreItems.push({
    id: 'activity',
    label: l('动态与依赖…', 'Activity & dependencies…'),
    onSelect: onOpenActivity
  })
  if (!readOnly) {
    moreItems.push({
      id: 'duplicate',
      label: l('复制为新任务', 'Duplicate'),
      onSelect: onDuplicate
    })
    if (task.archived) {
      moreItems.push({
        id: 'restore',
        label: l('恢复归档', 'Restore'),
        onSelect: () => onCommand('restore')
      })
    } else {
      moreItems.push({
        id: 'archive',
        label: l('归档', 'Archive'),
        onSelect: () => onCommand('archive')
      })
      if (!isDone) {
        moreItems.push({
          id: 'cancel',
          danger: true,
          label: l('取消任务', 'Cancel task'),
          onSelect: () => onCommand('cancel')
        })
      }
    }
  }

  return (
    <div
      className="task-inline-card task-inline-card--expanded"
      data-task-expanded={(task.host ?? '') + ':' + task.id}
      inert={readOnly}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return
        if (!e.currentTarget.contains(e.target as Node)) return
        if (e.key === 'Escape') {
          e.stopPropagation()
          void flushTextIfChanged().then(ok => { if (ok) onCollapse() })
        }
      }}
    >
      {error && <Banner variant="danger">{error}</Banner>}
      {task.missedScheduleAtMs !== undefined && task.status === 'todo' && (
        <Banner variant="warning">
          {formatMissedTime(task.missedScheduleAtMs, locale)}{' '}
          {editable && (
            <Button size="sm" variant="primary" disabled={busy || blocked} onClick={() => void commandWithFlush('confirmMissedRun')}>
              {l('立即运行', 'Run now')}
            </Button>
          )}
        </Banner>
      )}
      {task.launchError && task.status === 'todo' && (
        <Banner variant="danger">
          {task.launchError}{' '}
          {editable && (
            <Button size="sm" disabled={busy || blocked} onClick={() => void commandWithFlush('reopen')}>
              {l('已核对，重新派发', 'Verified, dispatch again')}
            </Button>
          )}
        </Banner>
      )}

      <div className="task-inline-card__head">
        {!isRule && (
          <Tooltip
            content={
              isDone
                ? l('重新打开', 'Reopen')
                : blocked
                  ? l('等待前置任务完成', 'Waiting on prerequisites')
                  : l('标记完成', 'Mark done')
            }
          >
            <button
              type="button"
              className="task-checkbox"
              data-checked={isDone || undefined}
              data-blocked={(!isDone && blocked) || undefined}
              disabled={!editable || (!isDone && blocked)}
              aria-label={(isDone ? l('重新打开', 'Reopen') : l('标记完成', 'Mark done')) + ' ' + task.title}
              onClick={() => void flushTextIfChanged().then(saved => { if (saved) onToggleComplete() })}
            >
              {isDone && <CheckIcon size={11} strokeWidth={3} />}
            </button>
          </Tooltip>
        )}
        <textarea rows={1}
          className="task-inline-card__title"
          aria-label={l('任务标题', 'Task title')}
          readOnly={!editable}
          maxLength={160}
          value={title}
          onChange={(e) => update({ title: e.target.value.replace(/[\r\n]+/g, ' ') })}
          onBlur={() => void flushTextIfChanged()}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter') {
              e.preventDefault()
              void flushTextIfChanged().then(ok => { if (ok) onCollapse() })
            }
          }}
        />
      </div>

      <div className="task-inline-card__body">
        <textarea
          rows={Math.min(6, Math.max(1, description.split('\n').length))}
          className="task-inline-card__notes"
          aria-label={l('备注', 'Notes')}
          readOnly={!editable}
          placeholder={l('添加备注…', 'Notes')}
          value={description}
          onChange={(e) => update({ description: e.target.value })}
          onBlur={() => void flushTextIfChanged()}
        />

        {(showChecklist || items.length > 0) && (
          <ChecklistEditor
            items={items}
            readOnly={!editable}
            onChange={(next, immediateSave) => {
              setItems(next)
              if (immediateSave && editable) {
                void onSaveFields({ acceptance: serializeChecklist(next) })
              }
            }}
            onBlurSave={() => void flushTextIfChanged()}
          />
        )}

        <TaskLinkedSessionsList
          items={resolvedSessions}
          sessions={sessions}
          linkedIds={linkedIds}
          editable={editable}
          busy={busy}
          onOpenSession={onOpenSession}
          onSendToSession={onSendToSession ? (sid) => void sendToSessionWithFlush(sid) : undefined}
          onLink={(sessionId) => void commandWithFlush('link', { sessionId })}
          onUnlink={(sessionId) => void commandWithFlush('unlink', { sessionId })}
        />

        {task.tags.length > 0 && (
          <div className="task-inline-card__tags">
            {task.tags.map((tag) => (
              <span key={tag} className="task-tag-pill">
                {tag}
                {editable && (
                  <button
                    type="button"
                    aria-label={l('移除标签 ', 'Remove tag ') + tag}
                    onClick={() => void saveFieldsWithFlush({ tags: task.tags.filter((t) => t !== tag) })}
                  >
                    <CloseIcon size={10} />
                  </button>
                )}
              </span>
            ))}
          </div>
        )}

        <div className="task-inline-card__bar">
          <PlannedDatePopover
            value={task.planned}
            today={today}
            disabled={!editable}
            tooltip={l('计划日期', 'Planned day')}
            recurrence={task.schedule?.recurrence ?? sourceRuleRecurrence}
            hasBot={Boolean(task.assigneeBotId)}
            onSelectRecurrence={(nextRec) => {
              if (nextRec) {
                void commandWithFlush('schedule', { recurrence: nextRec, keepCurrentInstance: !isRule })
              } else if (task.schedule || task.sourceRuleId) {
                void commandWithFlush('unschedule', { keepCurrentInstance: !isRule })
              }
            }}
            trigger={
              <button
                type="button"
                className="task-attr-chip"
                disabled={!editable}
                data-active={!!task.planned || undefined}
                data-today={task.planned === today || undefined}
                aria-label={l('计划日期', 'Planned day')}
              >
                {task.planned === today ? (
                  <StarIcon size={13} fill="currentColor" />
                ) : (
                  <CalendarIcon size={13} />
                )}
                {task.planned && <span>{formatShortDay(task.planned, today, locale)}</span>}
              </button>
            }
            onSelect={(planned) => void saveFieldsWithFlush({ planned })}
          />

          <DueDatePopover
            value={task.due}
            today={today}
            disabled={!editable}
            tooltip={l('截止日期', 'Deadline')}
            trigger={
              <button
                type="button"
                className="task-attr-chip"
                disabled={!editable}
                data-active={task.due != null || undefined}
                data-urgent={dueInfo?.urgent || undefined}
                aria-label={l('截止日期', 'Deadline')}
              >
                <FlagIcon size={13} />
                {dueInfo && <span>{dueInfo.label}</span>}
              </button>
            }
            onSelect={(due) => void saveFieldsWithFlush({ due })}
          />

          <Popover
            open={tagOpen}
            onOpenChange={setTagOpen}
            className="task-tag-popover"
            tooltip={l('标签', 'Tags')}
            trigger={
              <button
                type="button"
                className="task-attr-chip"
                disabled={!editable}
                data-active={task.tags.length > 0 || undefined}
                aria-label={l('标签', 'Tags')}
              >
                <TagIcon size={13} />
              </button>
            }
          >
            <TagPickerBody
              tags={[...task.tags]}
              knownTags={mergedTags}
              draft={tagDraft}
              setDraft={setTagDraft}
              onChange={(nextTags) => void saveFieldsWithFlush({ tags: nextTags })}
            />
          </Popover>

          {editable && (
            <TaskSessionLinkPopover
              sessions={sessions}
              linkedIds={linkedIds}
              disabled={busy}
              tooltip={l('关联会话', 'Link session')}
              onToggle={(sessionId, next) => void commandWithFlush(next ? 'link' : 'unlink', { sessionId })}
              trigger={
                <button
                  type="button"
                  className="task-attr-chip"
                  disabled={busy}
                  data-active={linkedIds.length > 0 || undefined}
                  aria-label={l('关联会话', 'Link session')}
                >
                  <LinkIcon size={13} />
                  {linkedIds.length > 0 && <span>{linkedIds.length}</span>}
                </button>
              }
            />
          )}

          {(assignees.length > 0 || !!task.assigneeBotId) &&
            (linkedIds.length > 0 || !editable ? (
              <Tooltip content={l('已关联对话，负责人只读', 'Linked to conversation (read-only)')}>
                <span
                  className="task-attr-chip"
                  data-active={!!task.assigneeBotId || undefined}
                >
                  <BotIcon size={13} />
                  {assignedLabel && <span>{assignedLabel}</span>}
                </span>
              </Tooltip>
            ) : (
              <Popover
                open={botOpen}
                onOpenChange={setBotOpen}
                className="task-bot-popover"
                tooltip={l('指派 Bot', 'Assign Bot')}
                trigger={
                  <button
                    type="button"
                    className="task-attr-chip"
                    data-active={!!task.assigneeBotId || undefined}
                    aria-label={l('指派 Bot', 'Assign Bot')}
                  >
                    <BotIcon size={13} />
                    {assignedLabel && <span>{assignedLabel}</span>}
                  </button>
                }
              >
                <div className="task-popover-presets">
                  <button
                    type="button"
                    className="task-popover-preset"
                    data-active={!task.assigneeBotId || undefined}
                    onClick={() => {
                      void saveFieldsWithFlush({ assigneeBotId: null })
                      setBotOpen(false)
                    }}
                  >
                    <span>{l('我自己（个人待办）', 'Myself (Personal)')}</span>
                  </button>
                  {assignees.map((a) => (
                    <button
                      type="button"
                      key={a.id}
                      className="task-popover-preset"
                      data-active={task.assigneeBotId === a.id || undefined}
                      onClick={() => {
                        void saveFieldsWithFlush({ assigneeBotId: a.id })
                        setBotOpen(false)
                      }}
                    >
                      <BotIcon size={13} />
                      <span>{a.name}</span>
                    </button>
                  ))}
                </div>
              </Popover>
            ))}

          {!isRule && !!task.assigneeBotId &&
            (editable && linkedIds.length === 0 ? (
              <Popover
                open={safetyOpen}
                onOpenChange={setSafetyOpen}
                className="task-bot-popover"
                tooltip={l('启动权限档位', 'Launch permission')}
                trigger={
                  <button
                    type="button"
                    className="task-attr-chip"
                    data-active={!!task.launchSafetyMode || !!task.nativeLaunchMode || undefined}
                    aria-label={l('启动权限档位', 'Launch permission')}
                  >
                    <ShieldIcon size={13} />
                    {(task.launchSafetyMode || task.nativeLaunchMode) && (
                      <span>{task.nativeLaunchMode ? taskLaunchSafetyOptions(assignees.find(a => a.id === task.assigneeBotId)).find(option => option.value === `@native:${task.nativeLaunchMode!.value}`)?.en ?? task.nativeLaunchMode.value : safetyModeShortLabel(task.launchSafetyMode, locale)}</span>
                    )}
                  </button>
                }
              >
                <div className="task-popover-presets">
                  {taskLaunchSafetyOptions(assignees.find(a => a.id === task.assigneeBotId)).map((opt) => {
                    const val = opt.value === 'inherit' ? null : opt.value
                    const activeOpt = (task.nativeLaunchMode ? `@native:${task.nativeLaunchMode.value}` : task.launchSafetyMode ?? null) === val
                    return (
                      <button
                        type="button"
                        key={opt.value}
                        className="task-popover-preset"
                        data-active={activeOpt || undefined}
                        onClick={() => {
                          const agent = assignees.find(a => a.id === task.assigneeBotId)?.agentKind
                          void saveFieldsWithFlush(val?.startsWith('@native:') && agent
                            ? { launchSafetyMode: null, nativeLaunchMode: { agent, value: val.slice(8) } }
                            : { launchSafetyMode: val as PermissionTier | null, nativeLaunchMode: null })
                          setSafetyOpen(false)
                        }}
                      >
                        <span>{l(opt.zh, opt.en)}</span>
                      </button>
                    )
                  })}
                </div>
              </Popover>
            ) : task.launchSafetyMode || task.nativeLaunchMode ? (
              <Tooltip content={l('启动权限档位（已锁定）', 'Launch permission (locked)')}>
                <span className="task-attr-chip" data-active="true">
                  <ShieldIcon size={13} />
                  <span>{task.nativeLaunchMode ? taskLaunchSafetyOptions(assignees.find(a => a.id === task.assigneeBotId)).find(option => option.value === `@native:${task.nativeLaunchMode!.value}`)?.en ?? task.nativeLaunchMode.value : safetyModeShortLabel(task.launchSafetyMode, locale)}</span>
                </span>
              </Tooltip>
            ) : null)}

          {editable && (
            <Tooltip content={l('检查清单', 'Checklist')}>
              <button
                type="button"
                className="task-attr-chip"
                data-active={showChecklist || undefined}
                aria-label={l('检查清单', 'Checklist')}
                onClick={() => {
                  setShowChecklist(true)
                  if (!items.length) setItems([{ checked: false, text: '' }])
                }}
              >
                <TaskIcon size={13} />
              </button>
            </Tooltip>
          )}

          {editable && (
            <button type="button" className="task-attr-chip" disabled={busy}
              aria-label={l('优先级', 'Priority')} data-active={task.priority <= 1 || undefined}
              onClick={() => void saveFieldsWithFlush({ priority: task.priority <= 1 ? 2 : 1 })}>
              P{task.priority}
            </button>
          )}
          <Tooltip content={l('动态与依赖', 'Activity & dependencies')}>
            <button
              type="button"
              className="task-attr-chip"
              aria-label={l('动态与依赖', 'Activity & dependencies')}
              onClick={() => {
                void flushTextIfChanged().then(saved => { if (saved) onOpenActivity() })
              }}
            >
              <ClockIcon size={13} />
            </button>
          </Tooltip>

          <DropdownMenu
            align="start"
            items={moreItems}
            tooltip={l('更多操作', 'More actions')}
            trigger={
              <button
                type="button"
                className="task-attr-chip"
                aria-label={l('更多操作', 'More actions')}
              >
                <MoreIcon size={14} />
              </button>
            }
          />

          {busy && <small role="status">{l('正在保存…', 'Saving…')}</small>}
          {!busy && getDirtyTextFields() && (
            <Button size="sm" variant="secondary" onClick={() => void flushTextIfChanged()}>
              {l('保存修改', 'Save changes')}
            </Button>
          )}
          {editable && !isRule && task.status === 'todo' && !task.launchError && task.missedScheduleAtMs === undefined && (
            <div className="task-inline-card__start">
              <Tooltip
                content={
                  willLaunchBot
                    ? l('启动并发送完整任务信息给 Bot', 'Launch Bot with full task details')
                    : l('开始推进任务', 'Start working on this task')
                }
              >
                <Button
                  size="sm"
                  variant={willLaunchBot ? 'primary' : 'secondary'}
                  disabled={busy || blocked}
                  onClick={() => void commandWithFlush('start')}
                >
                  <PlayIcon size={11} aria-hidden />
                  {willLaunchBot ? l('启动 Bot', 'Launch Bot') : l('开始推进', 'Start')}
                </Button>
              </Tooltip>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function ChecklistEditor({
  items,
  readOnly,
  onChange,
  onBlurSave
}: {
  items: ChecklistItem[]
  readOnly?: boolean
  onChange: (next: ChecklistItem[], immediateSave?: boolean) => void
  onBlurSave?: () => void
}) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const inputsRef = useRef<(HTMLInputElement | null)[]>([])

  function focusIndex(idx: number) {
    queueMicrotask(() => {
      inputsRef.current[idx]?.focus()
    })
  }

  return (
    <div className="task-checklist" role="group" aria-label={l('检查清单', 'Checklist')}>
      {items.map((item, index) => (
        <div className="task-checklist__row" key={index} data-checked={item.checked || undefined}>
          <button
            type="button"
            className="task-checklist__box"
            data-checked={item.checked || undefined}
            disabled={readOnly}
            aria-label={(item.checked ? l('取消勾选 ', 'Uncheck ') : l('勾选 ', 'Check ')) + item.text}
            onClick={() => {
              const next = items.map((it, i) => (i === index ? { ...it, checked: !it.checked } : it))
              onChange(next, true)
            }}
          >
            {item.checked && <CheckIcon size={10} strokeWidth={3} />}
          </button>
          <input
            ref={(el) => {
              inputsRef.current[index] = el
            }}
            className="task-checklist__input"
            readOnly={readOnly}
            placeholder={l('添加检查项…', 'Checklist item…')}
            value={item.text}
            onChange={(e) => {
              const next = items.map((it, i) => (i === index ? { ...it, text: e.target.value } : it))
              onChange(next, false)
            }}
            onBlur={onBlurSave}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || readOnly) return
              if (e.key === 'Enter') {
                e.preventDefault()
                e.stopPropagation()
                const next = [
                  ...items.slice(0, index + 1),
                  { checked: false, text: '' },
                  ...items.slice(index + 1)
                ]
                onChange(next, false)
                focusIndex(index + 1)
              } else if (e.key === 'Backspace' && !item.text) {
                e.preventDefault()
                const next = items.filter((_, i) => i !== index)
                onChange(next, true)
                if (index > 0) focusIndex(index - 1)
              }
            }}
          />
        </div>
      ))}
      {!readOnly && (
        <button
          type="button"
          className="task-checklist__add"
          onClick={() => {
            const next = [...items, { checked: false, text: '' }]
            onChange(next, false)
            focusIndex(next.length - 1)
          }}
        >
          <PlusIcon size={12} />
          <span>{l('添加检查项', 'Add item')}</span>
        </button>
      )}
    </div>
  )
}

function TagPickerBody({
  tags,
  knownTags,
  draft,
  setDraft,
  onChange
}: {
  tags: string[]
  knownTags: string[]
  draft: string
  setDraft: (value: string) => void
  onChange: (next: string[]) => void
}) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)

  function addTag(raw: string) {
    const clean = raw.trim().replace(/^#/, '')
    if (!clean) return
    if (!tags.includes(clean)) onChange([...tags, clean])
    setDraft('')
  }

  return (
    <div className="task-tag-picker">
      <input
        className="task-tag-picker__input"
        aria-label={l('输入新标签', 'New tag')}
        placeholder={l('输入标签按回车…', 'Type tag and press Enter…')}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Enter') {
            e.preventDefault()
            e.stopPropagation()
            addTag(draft)
          }
        }}
      />
      {knownTags.length > 0 && (
        <div className="task-tag-picker__list">
          {knownTags.map((tag) => {
            const active = tags.includes(tag)
            return (
              <button
                type="button"
                key={tag}
                className="task-tag-pill"
                data-active={active || undefined}
                onClick={() =>
                  onChange(active ? tags.filter((t) => t !== tag) : [...tags, tag])
                }
              >
                {active && <CheckIcon size={10} />}
                <span>{tag}</span>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
