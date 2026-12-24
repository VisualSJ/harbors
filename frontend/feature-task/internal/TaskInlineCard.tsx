import { useEffect, useMemo, useRef, useState } from 'react'
import {
  isRecurringSchedule,
  taskOperation,
  type PermissionTier,
  type TaskCommand,
  type TaskRecurrence,
  type TaskRecord,
  type TaskSessionMirror
} from '@harbor/contracts'
import {
  ArrowUpRightIcon,
  Banner,
  BotIcon,
  Button,
  CalendarIcon,
  CheckIcon,
  CloseIcon,
  FileTextIcon,
  FlagIcon,
  LayersIcon,
  PlayIcon,
  PlusIcon,
  Popover,
  SearchIcon,
  Select,
  ShieldIcon,
  StarIcon,
  StatusDot,
  TagIcon,
  TaskIcon,
  Tooltip,
  useI18n
} from '../../design-system/index.js'
import { DueDatePopover, PlannedDatePopover } from './TaskDatePopover.js'
import { TaskLinkedSessionsList, type TaskSessionCreateTarget } from './TaskSessionLinks.js'
import {
  canEditTask,
  formatMissedTime,
  formatShortDay,
  formatShortDue,
  formatTaskDate,
  formatTaskHistoryAuthor,
  parseChecklist,
  resolveLinkedSessions,
  safetyModeShortLabel,
  serializeChecklist,
  statusLabel,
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

export interface TaskBlockerChoice {
  readonly id: string
  readonly title: string
  readonly status: TaskRecord['status']
}

export interface InlineCreateInitial {
  readonly title?: string
  readonly description?: string
  readonly acceptance?: string
  readonly planned?: string | null
  readonly due?: number | null
  readonly tags?: readonly string[]
  readonly depends?: readonly string[]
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
  workspaces = [],
  sessions = [],
  sessionsById,
  candidateBlockers = [],
  knownTags = [],
  hostOptions,
  selectedHost = '',
  onHostChange,
  busy,
  error,
  onTitleChange,
  onCreate,
  onCreateAndStart,
  onCreateAndOpenSession,
  onCancel
}: {
  initial: InlineCreateInitial
  today: string
  assignees?: readonly TaskAssigneeChoice[]
  workspaces?: readonly TaskSessionCreateTarget[]
  sessions?: readonly TaskLinkedSessionOption[]
  sessionsById?: ReadonlyMap<string, TaskLinkedSessionOption>
  candidateBlockers?: readonly TaskBlockerChoice[]
  knownTags?: readonly string[]
  hostOptions?: readonly { value: string; label: string; disabled?: boolean }[]
  selectedHost?: string
  onHostChange?: (host: string) => void
  busy?: boolean
  error?: string
  onTitleChange?: (title: string) => void
  onCreate: (
    fields: NonNullable<TaskCommand['fields']>,
    keepOpen: boolean,
    recurrence?: TaskRecurrence
  ) => Promise<boolean>
  onCreateAndStart?: (
    fields: NonNullable<TaskCommand['fields']>,
    recurrence?: TaskRecurrence
  ) => Promise<boolean>
  onCreateAndOpenSession?: (
    fields: NonNullable<TaskCommand['fields']>,
    newSession: { readonly targetType: 'bot' | 'project' | 'terminal'; readonly targetId: string },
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
  const [checklistFocusReq, setChecklistFocusReq] = useState(0)
  const [planned, setPlanned] = useState<string | null>(initial.planned ?? null)
  const [due, setDue] = useState<number | null>(initial.due ?? null)
  const [tags, setTags] = useState<string[]>(() => [...(initial.tags ?? [])])
  const [depends, setDepends] = useState<string[]>(() => [...(initial.depends ?? [])])
  const [tagDraft, setTagDraft] = useState('')
  const [assigneeBotId, setAssigneeBotId] = useState<string | null>(initial.assigneeBotId ?? null)
  const [launchSafetyMode, setLaunchSafetyMode] = useState<string | null>(
    initial.nativeLaunchMode ? `@native:${initial.nativeLaunchMode.value}` : initial.launchSafetyMode ?? null
  )
  const [sessionIds, setSessionIds] = useState<string[]>(() => [...(initial.sessionIds ?? [])])
  const [pendingNewSession, setPendingNewSession] = useState<{
    readonly targetType: 'bot' | 'project' | 'terminal'
    readonly targetId: string
  } | null>(null)
  const [priority, setPriority] = useState<number>(initial.priority ?? 2)
  const [recurrence, setRecurrence] = useState<TaskRecurrence | undefined>(undefined)
  const [tagOpen, setTagOpen] = useState(false)
  const [botOpen, setBotOpen] = useState(false)
  const [safetyOpen, setSafetyOpen] = useState(false)

  const effectiveSessionsById = useMemo(
    () => sessionsById ?? new Map(sessions.map((s) => [s.id, s])),
    [sessionsById, sessions]
  )

  useEffect(() => {
    titleRef.current?.focus()
  }, [])

  function buildFields(clean: string): NonNullable<TaskCommand['fields']> {
    const nonEmptyItems = items.filter((it) => it.text.trim().length > 0)
    return {
      title: clean,
      description: description.trim(),
      acceptance: serializeChecklist(nonEmptyItems),
      planned,
      due,
      tags,
      ...(depends.length ? { depends } : {}),
      assigneeBotId,
      ...(assigneeBotId && launchSafetyMode?.startsWith('@native:')
        ? {
            nativeLaunchMode: {
              agent: assignees.find((a) => a.id === assigneeBotId)?.agentKind ?? '',
              value: launchSafetyMode.slice(8)
            }
          }
        : assigneeBotId && launchSafetyMode
          ? { launchSafetyMode: launchSafetyMode as PermissionTier }
          : {}),
      ...(sessionIds.length ? { sessionIds } : {}),
      priority,
      parent: initial.parent ?? null
    }
  }

  function buildSchedule(fields: NonNullable<TaskCommand['fields']>): TaskRecurrence | undefined {
    return (
      recurrence && {
        ...recurrence,
        ...(fields.nativeLaunchMode ? { nativeLaunchMode: fields.nativeLaunchMode } : {}),
        ...(fields.launchSafetyMode ? { launchSafetyMode: fields.launchSafetyMode } : {})
      }
    )
  }

  async function submitWithNewSession(target: {
    readonly targetType: 'bot' | 'project' | 'terminal'
    readonly targetId: string
  }) {
    const clean = title.trim()
    if (!clean || busy || !onCreateAndOpenSession) return
    const fields = buildFields(clean)
    await onCreateAndOpenSession(fields, target, buildSchedule(fields))
  }

  async function submit(keepOpen: boolean, startImmediately = false) {
    const clean = title.trim()
    if (!clean || busy) return
    const fields = buildFields(clean)
    const schedule = buildSchedule(fields)
    if (!keepOpen && pendingNewSession && onCreateAndOpenSession && !recurrence) {
      await onCreateAndOpenSession(fields, pendingNewSession, schedule)
      return
    }
    if (startImmediately && onCreateAndStart) {
      await onCreateAndStart(fields, schedule)
      return
    }
    const ok = await onCreate(fields, keepOpen, schedule)
    if (ok && keepOpen) {
      setTitle('')
      onTitleChange?.('')
      setDescription('')
      setItems([])
      setShowChecklist(false)
      setDue(null)
      setTags([])
      setDepends([])
      setSessionIds([])
      setPendingNewSession(null)
      setRecurrence(undefined)
      titleRef.current?.focus()
    }
  }

  const dueInfo = due != null ? formatShortDue(due, today, locale) : undefined
  const assignedBot = assigneeBotId ? assignees.find((a) => a.id === assigneeBotId)?.name ?? assigneeBotId : undefined
  const mergedTags = Array.from(new Set([...knownTags, ...tags]))
  const descriptionLinks = extractDescriptionLinks(description)
  const showBotSelector = Boolean((recurrence || assigneeBotId) && (assignees.length > 0 || assigneeBotId))
  const hasChecklistSection = showChecklist || items.length > 0
  const hasDependsSection = depends.length > 0
  const canPickDepends = candidateBlockers.length > 0
  const showCreateProgressiveBar = !hasChecklistSection || (!hasDependsSection && canPickDepends)
  const candidateMap = useMemo(() => new Map(candidateBlockers.map((c) => [c.id, c])), [candidateBlockers])
  const resolvedDraftSessions = useMemo(
    () =>
      resolveLinkedSessions(
        {
          sessionIds,
          assigneeBotId: null
        },
        {
          sessionsById: effectiveSessionsById,
          locale
        }
      ),
    [sessionIds, effectiveSessionsById, locale]
  )
  const pendingNewSessionView = useMemo(() => {
    if (!pendingNewSession) return null
    const targetName =
      pendingNewSession.targetType === 'bot'
        ? assignees.find((b) => b.id === pendingNewSession.targetId)?.name ?? pendingNewSession.targetId
        : workspaces.find((w) => w.id === pendingNewSession.targetId)?.name ?? pendingNewSession.targetId
    return {
      kind: pendingNewSession.targetType,
      label: targetName,
      onClear: () => setPendingNewSession(null)
    }
  }, [pendingNewSession, assignees, workspaces])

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
          onChange={(e) => {
            setTitle(e.target.value)
            onTitleChange?.(e.target.value)
          }}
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
                data-active={!!planned || !!recurrence || undefined}
                data-today={planned === today || undefined}
                aria-label={l('计划日期', 'Planned day')}
              >
                {planned === today ? (
                  <StarIcon size={13} fill="currentColor" />
                ) : (
                  <CalendarIcon size={13} />
                )}
                <span>{planned ? formatShortDay(planned, today, locale) : l('计划日期', 'Schedule')}</span>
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
                <span>{dueInfo ? dueInfo.label : l('截止日期', 'Deadline')}</span>
              </button>
            }
            onSelect={setDue}
          />

          <button
            type="button"
            className="task-attr-chip"
            data-active={priority <= 1 || undefined}
            aria-label={l('重要', 'Important')}
            onClick={() => setPriority(priority <= 1 ? 2 : 1)}
          >
            <span>{priority <= 1 ? l('! 重要', '! Important') : l('普通优先级', 'Normal')}</span>
          </button>

          {tags.map((tag) => (
            <span key={tag} className="task-tag-pill">
              {tag}
              <button
                type="button"
                aria-label={l('移除标签 ', 'Remove tag ') + tag}
                onClick={() => setTags(tags.filter((t) => t !== tag))}
              >
                <CloseIcon size={10} />
              </button>
            </span>
          ))}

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
                <span>{l('+ 标签', '+ Tag')}</span>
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

          {showBotSelector && (
            <Popover
              open={botOpen}
              onOpenChange={setBotOpen}
              className="task-bot-popover"
              tooltip={l('指派运行 Bot', 'Assign Bot')}
              trigger={
                <button
                  type="button"
                  className="task-attr-chip"
                  data-active={!!assigneeBotId || undefined}
                  aria-label={l('指派 Bot', 'Assign Bot')}
                >
                  <BotIcon size={13} />
                  <span>{assignedBot ?? l('指派 Bot', 'Assign Bot')}</span>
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
                  <span>{l('不自动运行（仅提醒）', 'No auto-run (reminder only)')}</span>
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

          {assigneeBotId && sessionIds.length === 0 && (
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
                  <span>
                    {launchSafetyMode
                      ? launchSafetyMode.startsWith('@native:')
                        ? taskLaunchSafetyOptions(assignees.find((a) => a.id === assigneeBotId)).find(
                            (option) => option.value === launchSafetyMode
                          )?.en ?? launchSafetyMode.slice(8)
                        : safetyModeShortLabel(launchSafetyMode as PermissionTier, locale)
                      : l('权限档位', 'Permission')}
                  </span>
                </button>
              }
            >
              <div className="task-popover-presets">
                {taskLaunchSafetyOptions(assignees.find((a) => a.id === assigneeBotId)).map((opt) => {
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
        </div>

        <textarea
          rows={Math.max(2, description.split('\n').length)}
          className="task-inline-card__notes"
          aria-label={l('备注', 'Notes')}
          placeholder={l('添加任务描述、背景或参考链接…', 'Add task description, context, or links…')}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />

        {descriptionLinks.length > 0 && (
          <div className="task-notes-links">
            {descriptionLinks.map((link) => (
              <a
                key={link.url}
                href={link.url}
                target="_blank"
                rel="noopener noreferrer"
                className="task-notes-link-chip"
                title={link.url}
              >
                <ArrowUpRightIcon size={11} aria-hidden />
                <span>{link.label}</span>
              </a>
            ))}
          </div>
        )}

        {showCreateProgressiveBar && (
          <div className="task-progressive-bar">
            {!hasChecklistSection && (
              <button
                type="button"
                className="task-progressive-btn"
                disabled={busy}
                aria-label={l('检查清单', 'Checklist')}
                onClick={() => {
                  setShowChecklist(true)
                  if (!items.length) setItems([{ checked: false, text: '' }])
                  setChecklistFocusReq((n) => n + 1)
                }}
              >
                <TaskIcon size={12} aria-hidden />
                <span>{l('+ 检查清单', '+ Checklist')}</span>
              </button>
            )}
            {!hasDependsSection && canPickDepends && (
              <TaskDependencyPopover
                candidates={candidateBlockers}
                depends={depends}
                disabled={busy}
                triggerClassName="task-progressive-btn"
                triggerLabel={l('+ 前置依赖', '+ Dependency')}
                onChange={setDepends}
              />
            )}
          </div>
        )}

        {!recurrence && (
          <TaskLinkedSessionsList
            items={resolvedDraftSessions}
            sessions={sessions}
            linkedIds={sessionIds}
            bots={assignees}
            workspaces={workspaces}
            pendingNewSession={pendingNewSessionView}
            editable={!busy}
            busy={busy}
            onCreateSession={
              onCreateAndOpenSession
                ? (targetType, targetId) => {
                    if (title.trim()) {
                      void submitWithNewSession({ targetType, targetId })
                    } else {
                      setPendingNewSession({ targetType, targetId })
                      titleRef.current?.focus()
                    }
                  }
                : undefined
            }
            onLink={(sid) => setSessionIds((prev) => (prev.includes(sid) ? prev : [...prev, sid]))}
            onUnlink={(sid) => setSessionIds((prev) => prev.filter((id) => id !== sid))}
          />
        )}

        {hasDependsSection && (
          <TaskDependenciesSection
            depends={depends}
            candidateMap={candidateMap}
            candidates={candidateBlockers}
            editable={!busy}
            busy={busy}
            onChange={setDepends}
          />
        )}

        {hasChecklistSection && (
          <ChecklistEditor
            items={items}
            focusRequest={checklistFocusReq}
            onChange={(next) => {
              setItems(next)
              if (next.length === 0) setShowChecklist(false)
            }}
            onCollapseEmpty={() => {
              setItems([])
              setShowChecklist(false)
            }}
          />
        )}

        <div className="task-create-footer">
          <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
            {l('取消', 'Cancel')}
          </Button>
          {assigneeBotId && !recurrence && !pendingNewSession && sessionIds.length === 0 && onCreateAndStart && (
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
          <Button size="sm" variant="primary" disabled={busy || !title.trim()} onClick={() => void submit(false)}>
            {pendingNewSession && !recurrence
              ? l('添加并打开会话', 'Add & Open Session')
              : l('添加', 'Add')}
          </Button>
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

function extractDescriptionLinks(text: string): { readonly url: string; readonly label: string }[] {
  if (!text) return []
  const matches = text.match(/https?:\/\/[^\s<>)"'`]+/g)
  if (!matches) return []
  const seen = new Set<string>()
  const out: { readonly url: string; readonly label: string }[] = []
  for (const raw of matches) {
    const clean = raw.replace(/[.,;:!?，。；：！？]+$/, '')
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    let label = clean
    try {
      const u = new URL(clean)
      const path = u.pathname && u.pathname !== '/' ? u.pathname : ''
      const combined = u.host + path
      label = combined.length > 48 ? combined.slice(0, 47) + '…' : combined
    } catch {
      label = clean.length > 48 ? clean.slice(0, 47) + '…' : clean
    }
    out.push({ url: clean, label })
  }
  return out
}

export function TaskInlineEditCard({
  task,
  drafts,
  today,
  assignees = [],
  workspaces = [],
  sessions = [],
  sessionsById,
  candidateBlockers = [],
  resolvedDependencies,
  hasSubtasksSection,
  hasNotesSection,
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
  onCreateSession,
  onSendToSession,
  onOpenDependency,
  onStartAddSubtask,
  onStartAddNote,
  onOpenActivity,
  onAddSubtask: _onAddSubtask,
  onDuplicate: _onDuplicate,
  onCollapse
}: {
  task: TaskRecord & { host?: string }
  drafts?: Map<string, EditDraft>
  today: string
  assignees?: readonly TaskAssigneeChoice[]
  workspaces?: readonly TaskSessionCreateTarget[]
  sessions?: readonly TaskLinkedSessionOption[]
  sessionsById?: ReadonlyMap<string, TaskLinkedSessionOption>
  candidateBlockers?: readonly TaskBlockerChoice[]
  resolvedDependencies?: ReadonlyMap<string, TaskBlockerChoice & { readonly archived?: boolean }>
  hasSubtasksSection?: boolean
  hasNotesSection?: boolean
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
  onCreateSession?: (targetType: 'bot' | 'project' | 'terminal', targetId: string) => Promise<void> | void
  onSendToSession?: (sessionId: string) => Promise<void> | void
  onOpenDependency?: (depId: string) => void
  onStartAddSubtask?: () => void
  onStartAddNote?: () => void
  onOpenActivity?: () => void
  onAddSubtask?: () => void
  onDuplicate?: () => void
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
  const notesRef = useRef<HTMLTextAreaElement>(null)
  const [showChecklist, setShowChecklist] = useState(() => items.length > 0)
  const [checklistFocusReq, setChecklistFocusReq] = useState(0)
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
    const acceptance = draft.items
      ? serializeChecklist(items.filter((it) => it.text.trim().length > 0))
      : task.acceptance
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

  async function createSessionWithFlush(targetType: 'bot' | 'project' | 'terminal', targetId: string) {
    if (!onCreateSession) return
    const ok = await flushTextIfChanged()
    if (!ok) return
    await onCreateSession(targetType, targetId)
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
  const willLaunchBot = Boolean(task.assigneeBotId && linkedIds.length === 0)
  const descriptionLinks = extractDescriptionLinks(description)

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
              void flushTextIfChanged()
              notesRef.current?.focus()
            }
          }}
        />
      </div>

      <div className="task-inline-card__body">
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
                <span>{task.planned ? formatShortDay(task.planned, today, locale) : l('计划日期', 'Schedule')}</span>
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
                <span>{dueInfo ? dueInfo.label : l('截止日期', 'Deadline')}</span>
              </button>
            }
            onSelect={(due) => void saveFieldsWithFlush({ due })}
          />

          {editable ? (
            <button
              type="button"
              className="task-attr-chip"
              disabled={busy}
              aria-label={l('优先级', 'Priority')}
              data-active={task.priority <= 1 || undefined}
              onClick={() => void saveFieldsWithFlush({ priority: task.priority <= 1 ? 2 : 1 })}
            >
              <span>{task.priority <= 1 ? l('! 重要', '! Important') : l('普通优先级', 'Normal')}</span>
            </button>
          ) : task.priority <= 1 ? (
            <span className="task-attr-chip" data-active="true">
              <span>{l('! 重要', '! Important')}</span>
            </span>
          ) : null}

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

          {editable && (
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
                  <span>{l('+ 标签', '+ Tag')}</span>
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
          )}

          {linkedIds.length === 0 && Boolean(task.assigneeBotId || task.schedule) && (assignees.length > 0 || !!task.assigneeBotId) &&
            (!editable ? (
              assignedLabel ? (
                <span className="task-attr-chip" data-active="true">
                  <BotIcon size={13} />
                  <span>{assignedLabel}</span>
                </span>
              ) : null
            ) : (
              <Popover
                open={botOpen}
                onOpenChange={setBotOpen}
                className="task-bot-popover"
                tooltip={l('指派默认启动 Bot', 'Assign Bot')}
                trigger={
                  <button
                    type="button"
                    className="task-attr-chip"
                    data-active={!!task.assigneeBotId || undefined}
                    aria-label={l('指派 Bot', 'Assign Bot')}
                  >
                    <BotIcon size={13} />
                    <span>{assignedLabel ?? l('指派 Bot', 'Assign Bot')}</span>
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

          {!isRule && !!task.assigneeBotId && linkedIds.length === 0 && editable && (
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
                  <span>
                    {task.nativeLaunchMode
                      ? taskLaunchSafetyOptions(assignees.find((a) => a.id === task.assigneeBotId)).find(
                          (option) => option.value === `@native:${task.nativeLaunchMode!.value}`
                        )?.en ?? task.nativeLaunchMode.value
                      : task.launchSafetyMode
                        ? safetyModeShortLabel(task.launchSafetyMode, locale)
                        : l('权限档位', 'Permission')}
                  </span>
                </button>
              }
            >
              <div className="task-popover-presets">
                {taskLaunchSafetyOptions(assignees.find((a) => a.id === task.assigneeBotId)).map((opt) => {
                  const val = opt.value === 'inherit' ? null : opt.value
                  const activeOpt =
                    (task.nativeLaunchMode ? `@native:${task.nativeLaunchMode.value}` : task.launchSafetyMode ?? null) ===
                    val
                  return (
                    <button
                      type="button"
                      key={opt.value}
                      className="task-popover-preset"
                      data-active={activeOpt || undefined}
                      onClick={() => {
                        const agent = assignees.find((a) => a.id === task.assigneeBotId)?.agentKind
                        void saveFieldsWithFlush(
                          val?.startsWith('@native:') && agent
                            ? { launchSafetyMode: null, nativeLaunchMode: { agent, value: val.slice(8) } }
                            : { launchSafetyMode: val as PermissionTier | null, nativeLaunchMode: null }
                        )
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
                    : l('标记进入进行中', 'Move task to in progress')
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

        <textarea
          ref={notesRef}
          rows={Math.max(2, description.split('\n').length)}
          className="task-inline-card__notes"
          aria-label={l('备注', 'Notes')}
          readOnly={!editable}
          placeholder={l('添加任务描述、背景或参考链接…', 'Add task description, context, or links…')}
          value={description}
          onChange={(e) => update({ description: e.target.value })}
          onBlur={() => void flushTextIfChanged()}
        />

        {descriptionLinks.length > 0 && (
          <div className="task-notes-links">
            {descriptionLinks.map((link) => (
              <a
                key={link.url}
                href={link.url}
                target="_blank"
                rel="noopener noreferrer"
                className="task-notes-link-chip"
                title={link.url}
              >
                <ArrowUpRightIcon size={11} aria-hidden />
                <span>{link.label}</span>
              </a>
            ))}
          </div>
        )}

        {editable &&
          (!showChecklist && items.length === 0 ||
            (!isRule && !hasSubtasksSection && Boolean(onStartAddSubtask)) ||
            (!isRule && task.depends.length === 0 && candidateBlockers.length > 0) ||
            (!hasNotesSection && Boolean(onStartAddNote))) && (
            <div className="task-progressive-bar">
              {!showChecklist && items.length === 0 && (
                <button
                  type="button"
                  className="task-progressive-btn"
                  disabled={busy}
                  aria-label={l('检查清单', 'Checklist')}
                  onClick={() => {
                    setShowChecklist(true)
                    setItems([{ checked: false, text: '' }])
                    setChecklistFocusReq((n) => n + 1)
                  }}
                >
                  <TaskIcon size={12} aria-hidden />
                  <span>{l('+ 检查清单', '+ Checklist')}</span>
                </button>
              )}
              {!isRule && !hasSubtasksSection && onStartAddSubtask && (
                <button
                  type="button"
                  className="task-progressive-btn"
                  disabled={busy}
                  aria-label={l('添加子任务', 'Add subtask')}
                  onClick={onStartAddSubtask}
                >
                  <PlusIcon size={12} aria-hidden />
                  <span>{l('+ 子任务', '+ Subtask')}</span>
                </button>
              )}
              {!isRule && task.depends.length === 0 && candidateBlockers.length > 0 && (
                <TaskDependencyPopover
                  candidates={candidateBlockers}
                  depends={task.depends}
                  disabled={busy}
                  triggerClassName="task-progressive-btn"
                  triggerLabel={l('+ 前置依赖', '+ Dependency')}
                  onChange={(nextDepends) => void saveFieldsWithFlush({ depends: nextDepends })}
                />
              )}
              {!hasNotesSection && onStartAddNote && (
                <button
                  type="button"
                  className="task-progressive-btn"
                  disabled={busy}
                  aria-label={l('添加备注', 'Add note')}
                  onClick={onStartAddNote}
                >
                  <FileTextIcon size={12} aria-hidden />
                  <span>{l('+ 备注', '+ Note')}</span>
                </button>
              )}
            </div>
          )}

        <TaskLinkedSessionsList
          items={resolvedSessions}
          sessions={sessions}
          linkedIds={linkedIds}
          bots={assignees}
          workspaces={workspaces}
          editable={editable}
          busy={busy}
          onOpenSession={onOpenSession}
          onCreateSession={onCreateSession ? (kind, id) => void createSessionWithFlush(kind, id) : undefined}
          onSendToSession={onSendToSession ? (sid) => void sendToSessionWithFlush(sid) : undefined}
          onLink={(sessionId) => void commandWithFlush('link', { sessionId })}
          onUnlink={(sessionId) => void commandWithFlush('unlink', { sessionId })}
        />

        {!isRule && task.depends.length > 0 && (
          <TaskDependenciesSection
            depends={task.depends}
            candidateMap={
              resolvedDependencies ?? new Map(candidateBlockers.map((c) => [c.id, c]))
            }
            candidates={candidateBlockers}
            editable={editable}
            busy={busy}
            onOpenDependency={onOpenDependency}
            onChange={(nextDepends) => void saveFieldsWithFlush({ depends: nextDepends })}
          />
        )}

        {(showChecklist || items.length > 0) && (
          <ChecklistEditor
            items={items}
            readOnly={!editable}
            focusRequest={checklistFocusReq}
            onChange={(next, immediateSave) => {
              setItems(next)
              if (next.length === 0) setShowChecklist(false)
              if (immediateSave && editable) {
                void onSaveFields({
                  acceptance: serializeChecklist(next.filter((it) => it.text.trim().length > 0))
                })
              }
            }}
            onCollapseEmpty={() => {
              setItems([])
              setShowChecklist(false)
              if (editable && task.acceptance) {
                void onSaveFields({ acceptance: '' })
              }
            }}
            onBlurSave={() => void flushTextIfChanged()}
          />
        )}

        {hasNotesSection === undefined && !onStartAddNote && (() => {
          const inlineNotes = task.history
            .flatMap((event, index) => {
              const entry = taskOperation(event)
              return entry && entry.action === 'comment' && entry.note.trim() ? [{ entry, index }] : []
            })
            .reverse()
          if (inlineNotes.length === 0) return null
          return (
            <section className="task-inline-notes-preview" aria-label={l('最近备注', 'Recent notes')}>
              <div className="task-session-list__head">
                <span className="task-session-list__title">
                  <span>{l('备注', 'Notes')}</span>
                  <b>{inlineNotes.length}</b>
                </span>
                {onOpenActivity && (
                  <button
                    type="button"
                    className="task-session-list__add"
                    onClick={onOpenActivity}
                  >
                    <span>{l('查看全部动态…', 'All activity…')}</span>
                  </button>
                )}
              </div>
              <div className="task-comments-list">
                {inlineNotes.slice(0, 3).map(({ entry, index }) => {
                  const authorInfo = formatTaskHistoryAuthor(entry.author, task, { sessionsById, botName, locale })
                  return (
                    <div key={index} className="task-comment-card">
                      <div className="task-comment-card__meta">
                        <strong
                          className={authorInfo.isSession ? 'task-author-pill' : undefined}
                          data-author-kind={authorInfo.isSession ? 'session' : undefined}
                        >
                          {authorInfo.label}
                        </strong>
                        <small>{formatTaskDate(entry.time, locale)}</small>
                      </div>
                      <p className="task-inline-notes-preview__text">{entry.note}</p>
                    </div>
                  )
                })}
              </div>
            </section>
          )
        })()}
      </div>
    </div>
  )
}

function TaskDependenciesSection({
  depends,
  candidateMap,
  candidates,
  editable,
  busy,
  onOpenDependency,
  onChange
}: {
  depends: readonly string[]
  candidateMap: ReadonlyMap<string, TaskBlockerChoice & { readonly archived?: boolean }>
  candidates: readonly TaskBlockerChoice[]
  editable?: boolean
  busy?: boolean
  onOpenDependency?: (depId: string) => void
  onChange: (next: string[]) => void
}) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)

  return (
    <section className="task-session-list task-deps-section" aria-label={l('前置依赖', 'Prerequisites')}>
      <div className="task-session-list__head">
        <span className="task-session-list__title">
          <span>{l('前置依赖', 'Prerequisites')}</span>
          <b>{depends.length}</b>
        </span>
        {editable && (
          <div className="task-session-list__actions">
            <TaskDependencyPopover
              candidates={candidates}
              depends={depends}
              disabled={busy}
              triggerClassName="task-session-list__add"
              triggerLabel={l('+ 选择依赖', '+ Select')}
              onChange={onChange}
            />
          </div>
        )}
      </div>
      <div className="task-session-list__rows">
        {depends.map((depId) => {
          const info = candidateMap.get(depId)
          const depTitle = info?.title ?? `#${depId}`
          const isDone = info?.status === 'done'
          const isCancelled = info?.status === 'cancelled'
          const isWaiting = !isDone
          const tone = isDone || isCancelled ? 'muted' : info?.status === 'in_progress' ? 'running' : 'warning'
          const stateText = info?.archived
            ? l('已归档', 'Archived')
            : isDone
              ? l('已完成', 'Done')
              : info
                ? `${l('等待完成', 'Waiting')} · ${statusLabel({ status: info.status }, locale)}`
                : l('等待完成', 'Waiting')
          return (
            <div
              key={depId}
              className="task-session-item"
              data-heat={isWaiting ? 'warning' : undefined}
            >
              <button
                type="button"
                className="task-session-item__main"
                disabled={!onOpenDependency || !info}
                onClick={() => {
                  if (info && onOpenDependency) onOpenDependency(depId)
                }}
              >
                <span className="task-session-item__top">
                  <StatusDot tone={tone} pulse={tone === 'running'} />
                  <span
                    className="task-session-item__name"
                    data-done={isDone || undefined}
                    title={depTitle}
                  >
                    {depTitle}
                  </span>
                  <span
                    className="task-session-item__state"
                    data-heat={isWaiting ? 'warning' : undefined}
                  >
                    {stateText}
                  </span>
                </span>
              </button>
              {editable && (
                <Tooltip content={l('移除前置依赖', 'Remove prerequisite')}>
                  <button
                    type="button"
                    className="task-dep-item__remove"
                    disabled={busy}
                    aria-label={l('移除前置依赖 ', 'Remove prerequisite ') + depTitle}
                    onClick={() => onChange(depends.filter((id) => id !== depId))}
                  >
                    <CloseIcon size={12} />
                  </button>
                </Tooltip>
              )}
            </div>
          )
        })}
      </div>
    </section>
  )
}

function ChecklistEditor({
  items,
  readOnly,
  focusRequest = 0,
  onChange,
  onCollapseEmpty,
  onBlurSave
}: {
  items: ChecklistItem[]
  readOnly?: boolean
  focusRequest?: number
  onChange: (next: ChecklistItem[], immediateSave?: boolean) => void
  onCollapseEmpty?: () => void
  onBlurSave?: () => void
}) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const inputsRef = useRef<(HTMLInputElement | null)[]>([])
  const openedAtRef = useRef(0)

  function focusIndex(idx: number) {
    queueMicrotask(() => {
      inputsRef.current[idx]?.focus()
    })
  }

  useEffect(() => {
    if (focusRequest > 0 && items.length > 0) {
      openedAtRef.current = performance.now()
      focusIndex(items.length - 1)
    }
  }, [focusRequest])

  const filledCount = items.filter((it) => it.text.trim().length > 0).length
  const doneCount = items.filter((it) => it.checked && it.text.trim().length > 0).length

  function appendOrFocusLast() {
    if (items.length > 0 && !items[items.length - 1]!.text.trim()) {
      focusIndex(items.length - 1)
      return
    }
    const next = [...items, { checked: false, text: '' }]
    onChange(next, false)
    focusIndex(next.length - 1)
  }

  return (
    <section className="task-session-list task-checklist" role="group" aria-label={l('检查清单', 'Checklist')}>
      <div className="task-session-list__head">
        <span className="task-session-list__title">
          <span>{l('检查清单', 'Checklist')}</span>
          {filledCount > 0 && (
            <b>
              {doneCount}/{filledCount}
            </b>
          )}
        </span>
        {!readOnly && (
          <div className="task-session-list__actions">
            <button
              type="button"
              className="task-session-list__add"
              onMouseDown={(e) => e.preventDefault()}
              onClick={appendOrFocusLast}
            >
              <PlusIcon size={12} aria-hidden />
              <span>{l('添加', 'Add')}</span>
            </button>
          </div>
        )}
      </div>
      <div className="task-session-list__rows">
        {items.map((item, index) => (
          <div className="task-session-item task-checklist__row" key={index} data-checked={item.checked || undefined}>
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
              placeholder={l('输入检查项，回车连建…', 'Checklist item, Enter for next…')}
              value={item.text}
              onChange={(e) => {
                const next = items.map((it, i) => (i === index ? { ...it, text: e.target.value } : it))
                onChange(next, false)
              }}
              onBlur={() => {
                if (!readOnly && !item.text.trim()) {
                  if (performance.now() - openedAtRef.current < 150) {
                    focusIndex(index)
                    return
                  }
                  const remaining = items.filter((_, i) => i !== index)
                  if (remaining.length === 0) {
                    onCollapseEmpty?.()
                    return
                  }
                  onChange(remaining, true)
                  return
                }
                onBlurSave?.()
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || readOnly) return
                if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  if (!item.text.trim()) {
                    const remaining = items.filter((_, i) => i !== index)
                    if (remaining.length === 0) onCollapseEmpty?.()
                    else onChange(remaining, true)
                  } else {
                    e.currentTarget.blur()
                  }
                } else if (e.key === 'Enter') {
                  e.preventDefault()
                  e.stopPropagation()
                  if (!item.text.trim()) {
                    const remaining = items.filter((_, i) => i !== index)
                    if (remaining.length === 0) onCollapseEmpty?.()
                    else onChange(remaining, true)
                    return
                  }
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
                  if (next.length === 0) onCollapseEmpty?.()
                  else {
                    onChange(next, true)
                    if (index > 0) focusIndex(index - 1)
                  }
                }
              }}
            />
            {!readOnly && (
              <Tooltip content={l('删除检查项', 'Remove item')}>
                <button
                  type="button"
                  className="task-checklist__remove"
                  aria-label={l('删除检查项 ', 'Remove item ') + item.text}
                  onClick={() => {
                    const next = items.filter((_, i) => i !== index)
                    if (next.length === 0) onCollapseEmpty?.()
                    else onChange(next, true)
                  }}
                >
                  <CloseIcon size={12} />
                </button>
              </Tooltip>
            )}
          </div>
        ))}
      </div>
    </section>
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

function TaskDependencyPopover({
  candidates,
  depends,
  disabled,
  triggerClassName = 'task-attr-chip',
  triggerLabel,
  onChange
}: {
  candidates: readonly TaskBlockerChoice[]
  depends: readonly string[]
  disabled?: boolean
  triggerClassName?: string
  triggerLabel?: string
  onChange: (next: string[]) => void
}) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const depSet = useMemo(() => new Set(depends), [depends])

  const allOptions = useMemo(() => {
    const knownIds = new Set(candidates.map((c) => c.id))
    const missingSelected: TaskBlockerChoice[] = depends
      .filter((id) => !knownIds.has(id))
      .map((id) => ({ id, title: `#${id}`, status: 'todo' }))
    return [...missingSelected, ...candidates]
  }, [candidates, depends])

  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase()
    if (!term) return allOptions
    return allOptions.filter((c) => c.title.toLowerCase().includes(term) || c.id.toLowerCase().includes(term))
  }, [allOptions, query])

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) setQuery('')
      }}
      className="task-session-popover"
      tooltip={l('前置依赖任务（完成后才能推进）', 'Prerequisite tasks')}
      trigger={
        <button
          type="button"
          className={triggerClassName}
          disabled={disabled}
          data-active={depends.length > 0 || undefined}
          aria-label={l('前置依赖', 'Dependencies')}
        >
          <LayersIcon size={12} aria-hidden />
          <span>
            {triggerLabel ??
              (depends.length > 0
                ? l(`前置依赖 · ${depends.length}`, `Deps · ${depends.length}`)
                : l('+ 前置依赖', '+ Dependency'))}
          </span>
        </button>
      }
    >
      <div className="task-session-picker">
        {allOptions.length > 5 && (
          <div className="task-session-picker__search">
            <SearchIcon size={13} aria-hidden />
            <input
              type="search"
              aria-label={l('搜索前置任务', 'Search tasks')}
              placeholder={l('搜索前置任务…', 'Search tasks…')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
        )}
        <div
          className="task-session-picker__list"
          role="listbox"
          aria-multiselectable="true"
          aria-label={l('可选前置任务', 'Available prerequisites')}
        >
          {filtered.length === 0 ? (
            <div className="task-session-picker__empty">
              {l('没有匹配的任务', 'No matching tasks')}
            </div>
          ) : (
            filtered.map((item) => {
              const checked = depSet.has(item.id)
              const tone =
                item.status === 'in_progress'
                  ? 'running'
                  : item.status === 'done' || item.status === 'cancelled'
                    ? 'muted'
                    : 'idle'
              return (
                <button
                  type="button"
                  role="option"
                  aria-selected={checked}
                  key={item.id}
                  className="task-session-picker__item"
                  data-checked={checked || undefined}
                  onClick={() => {
                    onChange(checked ? depends.filter((id) => id !== item.id) : [...depends, item.id])
                  }}
                >
                  <span className="task-session-picker__check" data-checked={checked || undefined} aria-hidden>
                    {checked && <CheckIcon size={10} strokeWidth={3} />}
                  </span>
                  <span className="task-session-picker__main">
                    <span className="task-session-picker__row1">
                      <StatusDot tone={tone} pulse={tone === 'running'} />
                      <span className="task-session-picker__title">{item.title}</span>
                    </span>
                    <span className="task-session-picker__meta">
                      <span>{statusLabel({ status: item.status }, locale)}</span>
                    </span>
                  </span>
                </button>
              )
            })
          )}
        </div>
      </div>
    </Popover>
  )
}
