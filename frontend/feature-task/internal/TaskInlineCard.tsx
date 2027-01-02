import type { PeerHost } from '../../plugin-api/index.js'
import { TaskCompletionButton } from './TaskCompletionButton.js'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  isRecurringSchedule,
  resourceHost,
  taskOperation,
  taskExecutionSessionId,
  type DaemonAutostartResult,
  type TaskCommand,
  type TaskRecurrence,
  type TaskRecord,
  type TaskSchedule,
  type TaskSessionMirror
} from '@harbor/contracts'
import {
  ArrowUpRightIcon,
  Banner,
  BotIcon,
  CalendarIcon,
  CheckIcon,
  ArrowUpIcon,
  CircleDotIcon,
  ClockIcon,
  CloseIcon,
  FileTextIcon,
  FlagIcon,
  LayersIcon,
  ListItem,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  ActionSurface,
  RepeatIcon,
  SearchIcon,
  StarIcon,
  StatusDot,
  TagIcon,
  TaskIcon,
  Tooltip,
  useUnloadProtection,
  useI18n
} from '../../design-system/index.js'
import { DueDatePopover, PlannedDatePopover } from './TaskDatePopover.js'
import { TaskSchedulePopover, type ScheduleDraftValue } from './TaskSchedulePopover.js'
import { TaskLinkedSessionsList } from './TaskSessionLinks.js'
import {
  canEditTask,
  formatMissedTime,
  formatScheduleCompactBadge,
  formatScheduleNextRun,
  formatShortDay,
  formatShortDue,
  formatTaskDate,
  formatTaskHistoryAuthor,
  parseChecklist,
  resolveLinkedSessions,
  serializeChecklist,
  statusLabel,
  taskSessionIds,
  type ChecklistItem,
  type TaskLinkedSessionOption
} from './task-view.js'

export interface TaskAssigneeChoice {
  readonly id: string
  readonly name: string
  readonly icon?: string | null
  readonly seed?: string
  readonly agentKind?: string | null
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
  readonly sessionIds?: readonly string[]
  readonly priority?: number
  readonly parent?: string | null
}

export interface CreateScheduleInput {
  readonly at?: number
  readonly recurrence?: TaskRecurrence
}

export function TaskInlineCreateCard({
  initial,
  today,
  assignees = [],
  sessions = [],
  hosts,
  sessionsById,
  candidateBlockers = [],
  knownTags = [],
  hostOptions,
  selectedHost = '',
  onHostChange,
  autostartState,
  onOpenSettings,
  busy,
  error,
  onTitleChange,
  onCreate,
  onCreateAndStart,
  onCreateWithNewSession,
  onCancel
}: {
  initial: InlineCreateInitial
  today: string
  assignees?: readonly TaskAssigneeChoice[]
  sessions?: readonly TaskLinkedSessionOption[]
  hosts?: readonly PeerHost[]
  sessionsById?: ReadonlyMap<string, TaskLinkedSessionOption>
  candidateBlockers?: readonly TaskBlockerChoice[]
  knownTags?: readonly string[]
  hostOptions?: readonly { value: string; label: string; disabled?: boolean }[]
  selectedHost?: string
  onHostChange?: (host: string) => void
  autostartState?: DaemonAutostartResult | null
  onOpenSettings?: (section: string) => void
  busy?: boolean
  error?: string
  onTitleChange?: (title: string) => void
  onCreate: (
    fields: NonNullable<TaskCommand['fields']>,
    keepOpen: boolean,
    schedule?: CreateScheduleInput
  ) => Promise<boolean>
  onCreateAndStart?: (
    fields: NonNullable<TaskCommand['fields']>,
    schedule?: CreateScheduleInput
  ) => Promise<boolean>
  onCreateWithNewSession?: (
    fields: NonNullable<TaskCommand['fields']>,
    newSession: { readonly targetType: 'bot'; readonly targetId: string },
    keepOpen: boolean,
    schedule?: CreateScheduleInput
  ) => Promise<boolean>
  onCancel: () => void
}) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const titleRef = useRef<HTMLElementTagNameMap['v-input']>(null)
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
  const [sessionIds, setSessionIds] = useState<string[]>(() => [...(initial.sessionIds ?? [])])
  const [pendingNewSession, setPendingNewSession] = useState<{
    readonly targetType: 'bot'
    readonly targetId: string
  } | null>(null)
  const [priority, setPriority] = useState<number>(initial.priority ?? 2)
  const [scheduleDraft, setScheduleDraft] = useState<ScheduleDraftValue>({ tier: 'none' })
  const [tagOpen, setTagOpen] = useState(false)
  const [botOpen, setBotOpen] = useState(false)

  useUnloadProtection(Boolean(
    title || description || tagDraft || items.length || tags.length || depends.length || due ||
    sessionIds.length || pendingNewSession || scheduleDraft.tier !== 'none' || busy ||
    planned !== (initial.planned ?? null) || priority !== (initial.priority ?? 2) ||
    assigneeBotId !== (initial.assigneeBotId ?? null)
  ))
  const isRecurringDraft = scheduleDraft.tier === 'recurring'
  const draftTaskSchedule: TaskSchedule | undefined =
    scheduleDraft.tier === 'once'
      ? { at: scheduleDraft.at }
      : scheduleDraft.tier === 'recurring'
        ? { at: Date.now() + 60_000, recurrence: scheduleDraft.recurrence }
        : undefined

  const effectiveSessionsById = useMemo(
    () => sessionsById ?? new Map(sessions.map((s) => [s.id, s])),
    [sessionsById, sessions]
  )

  useEffect(() => {
    titleRef.current?.focus()
  }, [])

  function handleScheduleChange(next: ScheduleDraftValue) {
    setScheduleDraft(next)
    if (next.tier === 'recurring') {
      setDue(null)
      setDepends([])
    }
  }

  function buildFields(clean: string): NonNullable<TaskCommand['fields']> {
    const nonEmptyItems = items.filter((it) => it.text.trim().length > 0)
    return {
      title: clean,
      description: description.trim(),
      acceptance: serializeChecklist(nonEmptyItems),
      planned,
      due: isRecurringDraft ? null : due,
      tags,
      ...(!isRecurringDraft && depends.length ? { depends } : {}),
      assigneeBotId,
      ...(sessionIds.length ? { sessionIds } : {}),
      priority,
      parent: isRecurringDraft ? null : (initial.parent ?? null)
    }
  }

  function buildSchedule(): CreateScheduleInput | undefined {
    if (scheduleDraft.tier === 'none') return undefined
    if (scheduleDraft.tier === 'once') return { at: scheduleDraft.at }
    return { recurrence: scheduleDraft.recurrence }
  }

  const submitting = useRef(false)
  async function submit(keepOpen: boolean, startImmediately = false) {
    // The native key listener can run before React commits the preceding input.
    const clean = (titleRef.current?.value ?? title).trim()
    if (!clean || busy || submitting.current) return
    submitting.current = true
    try {
      await create(clean, keepOpen, startImmediately)
    } finally {
      submitting.current = false
    }
  }

  async function create(clean: string, keepOpen: boolean, startImmediately: boolean) {
    const fields = buildFields(clean)
    const schedule = buildSchedule()
    if (startImmediately && onCreateAndStart) {
      await onCreateAndStart({ ...fields, assigneeBotId: pendingNewSession?.targetId ?? assigneeBotId }, schedule)
      return
    }
    const ok =
      pendingNewSession && onCreateWithNewSession
        ? await onCreateWithNewSession(fields, pendingNewSession, keepOpen, schedule)
        : await onCreate(fields, keepOpen, schedule)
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
      setScheduleDraft({ tier: 'none' })
      titleRef.current?.focus()
    }
  }

  const dueInfo = !isRecurringDraft && due != null ? formatShortDue(due, today, locale) : undefined
  const scheduleBadge = draftTaskSchedule ? formatScheduleCompactBadge(draftTaskSchedule, today, locale) : undefined
  const assignedBot = assigneeBotId ? assignees.find((a) => a.id === assigneeBotId)?.name ?? assigneeBotId : undefined
  const isRemoteAssignee = Boolean(assigneeBotId && resourceHost(assigneeBotId))
  const mergedTags = Array.from(new Set([...knownTags, ...tags]))
  const descriptionLinks = extractDescriptionLinks(description)
  const showBotSelector = Boolean((assignees.length || assigneeBotId) &&
    (scheduleDraft.tier !== 'none' || (!pendingNewSession && !sessionIds.length)))
  const draftBlocked = depends.some((id) => candidateBlockers.some((d) => d.id === id && d.status !== 'done'))
  const canRunDraft = (pendingNewSession || assigneeBotId) && scheduleDraft.tier === 'none' && sessionIds.length === 0 && onCreateAndStart
  const hasChecklistSection = showChecklist || items.length > 0
  const hasDependsSection = !isRecurringDraft && depends.length > 0
  const canPickDepends = !isRecurringDraft && !initial.parent && candidateBlockers.length > 0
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
          hosts,
          sessionsById: effectiveSessionsById,
          locale
        }
      ),
    [sessionIds, hosts, effectiveSessionsById, locale]
  )
  const pendingNewSessionView = useMemo(() => {
    if (!pendingNewSession) return null
    const targetName = assignees.find((b) => b.id === pendingNewSession.targetId)?.name ?? pendingNewSession.targetId
    return {
      kind: pendingNewSession.targetType,
      label: targetName,
      onClear: () => setPendingNewSession(null)
    }
  }, [pendingNewSession, assignees])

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
        <v-input
          ref={titleRef}
          className="task-inline-card__title"
          aria-label={l('任务标题', 'Task title')}
          placeholder={initial.parent ? l('添加子任务…', 'New subtask…') : l('新建待办…', 'New To-Do')}
          maxlength={160}
          value={title}
          oninput={(e) => {
            setTitle(e.detail.value)
            onTitleChange?.(e.detail.value)
          }}
          onkeydown={(e) => {
            if (e.isComposing || e.keyCode === 229 || e.repeat) return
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
            trigger={
              <v-button
                type="button"
                className="task-attr-chip"
                data-active={!!planned ? 'true' : undefined}
                data-today={planned === today ? 'true' : undefined}
                aria-label={l('计划日期', 'Planned day')}
              >
                {planned === today ? (
                  <StarIcon size={13} fill="currentColor" />
                ) : (
                  <CalendarIcon size={13} />
                )}
                <span>{planned ? formatShortDay(planned, today, locale) : l('计划日期', 'Planned')}</span>
              </v-button>
            }
            onSelect={setPlanned}
          />

          {!isRecurringDraft && (
            <DueDatePopover
              value={due}
              today={today}
              tooltip={l('截止日期', 'Deadline')}
              trigger={
                <v-button
                  type="button"
                  className="task-attr-chip"
                  data-active={due != null ? 'true' : undefined}
                  data-urgent={dueInfo?.urgent ? 'true' : undefined}
                  aria-label={l('截止日期', 'Deadline')}
                >
                  <FlagIcon size={13} />
                  <span>{dueInfo ? dueInfo.label : l('截止日期', 'Deadline')}</span>
                </v-button>
              }
              onSelect={setDue}
            />
          )}

          {!initial.parent && (
            <TaskSchedulePopover
              schedule={draftTaskSchedule}
              today={today}
              hasBot={Boolean(assigneeBotId)}
              isRemoteBot={isRemoteAssignee}
              busy={busy}
              autostartState={autostartState}
              onOpenSettings={onOpenSettings}
              tooltip={l('定时触发（不定时 / 单次 / 循环）', 'Schedule trigger (None / One-time / Recurring)')}
              trigger={
                <v-button
                  type="button"
                  className="task-attr-chip"
                  data-active={scheduleDraft.tier !== 'none' ? 'true' : undefined}
                  aria-label={l('定时触发', 'Schedule trigger')}
                >
                  {isRecurringDraft ? <RepeatIcon size={13} /> : <ClockIcon size={13} />}
                  <span>{scheduleBadge ?? l('定时触发', 'Trigger')}</span>
                </v-button>
              }
              onChange={handleScheduleChange}
            />
          )}

          <v-button
            type="button"
            className="task-attr-chip"
            data-active={priority <= 1 ? 'true' : undefined}
            aria-label={l('重要', 'Important')}
            onClick={() => setPriority(priority <= 1 ? 2 : 1)}
          >
            <span>{priority <= 1 ? l('! 重要', '! Important') : l('普通优先级', 'Normal')}</span>
          </v-button>

          {tags.map((tag) => (
            <span key={tag} className="task-tag-pill">
              {tag}
              <v-button
                type="button"
                aria-label={l('移除标签 ', 'Remove tag ') + tag}
                onClick={() => setTags(tags.filter((t) => t !== tag))}
              >
                <CloseIcon size={10} />
              </v-button>
            </span>
          ))}

          <ActionSurface
            open={tagOpen}
            onOpenChange={setTagOpen}
            className="task-tag-popover"
            tooltip={l('标签', 'Tags')}
            trigger={
              <v-button
                type="button"
                className="task-attr-chip"
                data-active={tags.length > 0 ? 'true' : undefined}
                aria-label={l('标签', 'Tags')}
              >
                <TagIcon size={13} />
                <span>{l('+ 标签', '+ Tag')}</span>
              </v-button>
            }
          >
            <TagPickerBody
              tags={tags}
              knownTags={mergedTags}
              draft={tagDraft}
              setDraft={setTagDraft}
              onChange={setTags}
            />
          </ActionSurface>

          {showBotSelector && (
            <ActionSurface
              open={botOpen}
              onOpenChange={setBotOpen}
              className="task-bot-popover"
              tooltip={l('指派运行 Bot', 'Assign Bot')}
              trigger={
                <v-button
                  type="button"
                  className="task-attr-chip"
                  data-active={!!assigneeBotId ? 'true' : undefined}
                  aria-label={l('指派 Bot', 'Assign Bot')}
                >
                  <BotIcon size={13} />
                  <span>{assignedBot ?? l('指派 Bot', 'Assign Bot')}</span>
                </v-button>
              }
            >
              <div className="task-popover-presets">
                <v-button
                  type="button"
                  className="task-popover-preset"
                  data-active={!assigneeBotId ? 'true' : undefined}
                  onClick={() => {
                    setAssigneeBotId(null)
                    setBotOpen(false)
                  }}
                >
                  <span>{l('不自动运行（仅提醒）', 'No auto-run (reminder only)')}</span>
                </v-button>
                {assignees.map((a) => (
                  <v-button
                    type="button"
                    key={a.id}
                    className="task-popover-preset"
                    data-active={assigneeBotId === a.id ? 'true' : undefined}
                    onClick={() => {
                      setAssigneeBotId(a.id)
                      setBotOpen(false)
                    }}
                  >
                    <BotIcon size={13} />
                    <span>{a.name}</span>
                  </v-button>
                ))}
              </div>
            </ActionSurface>
          )}

          {hostOptions && hostOptions.length > 1 && onHostChange && (
            <div className="task-inline-host">
              <v-select className="hb-select hb-select--default"
                aria-label={l('所属主机', 'Host')}
                value={selectedHost || 'local'}
                options={[...hostOptions]}
                onchange={({ detail: { value: v } }) => onHostChange(v === 'local' ? '' : v)}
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
              <v-button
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
              </v-button>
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

        {isRecurringDraft && (
          <p className="task-recurring-guidance">
            {l(
              '循环任务不支持固定截止日、独立子任务与前置依赖，可使用内置检查清单（每期自动重置勾选）。',
              'Recurring tasks do not use fixed deadlines, subtasks, or dependencies. Use the built-in Checklist instead (resets each cycle).'
            )}
          </p>
        )}

        <TaskLinkedSessionsList
          items={resolvedDraftSessions}
          sessions={sessions}
          linkedIds={sessionIds}
          bots={assignees}
          pendingNewSession={pendingNewSessionView}
          editable={!busy}
          busy={busy}
            onCreateSession={
              onCreateWithNewSession
                ? (targetType, targetId) => {
                    setPendingNewSession({ targetType, targetId })
                    if (!title.trim()) titleRef.current?.focus()
                  }
                : undefined
            }
            onLink={(sid) => setSessionIds((prev) => (prev.includes(sid) ? prev : [...prev, sid]))}
            onUnlink={(sid) => setSessionIds((prev) => prev.filter((id) => id !== sid))}
          />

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
          <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" disabled={busy} onClick={onCancel}>
            {l('取消', 'Cancel')}
          </v-button>
          {canRunDraft && (
            <Tooltip content={draftBlocked ? l('请先完成前置任务', 'Complete prerequisites first') : l('保存并立即启动 Bot 发送完整任务信息', 'Save and launch Bot immediately')}>
              <v-button className="hb-btn hb-btn--primary hb-btn--sm"
                size="sm"
                disabled={busy || draftBlocked || !title.trim()}
                onClick={() => void submit(false, true)}
              >
                <PlayIcon size={11} aria-hidden />
                {l('创建并执行', 'Create & run')}
              </v-button>
            </Tooltip>
          )}
          <v-button className={`hb-btn hb-btn--${canRunDraft ? 'secondary' : 'primary'} hb-btn--sm`} size="sm" disabled={busy || !title.trim()} onClick={() => void submit(false)}>
            {l('添加', 'Add')}
          </v-button>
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
  onDraftChange,
  today,
  assignees = [],
  sessions = [],
  hosts,
  sessionsById,
  candidateBlockers = [],
  resolvedDependencies,
  hasSubtasksSection,
  hasNotesSection,
  knownTags = [],
  autostartState,
  onOpenSettings,
  botName,
  mirror,
  resolveSessionMirror,
  canInline,
  startBlockers = [],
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
  onDraftChange?: () => void
  today: string
  assignees?: readonly TaskAssigneeChoice[]
  sessions?: readonly TaskLinkedSessionOption[]
  hosts?: readonly PeerHost[]
  sessionsById?: ReadonlyMap<string, TaskLinkedSessionOption>
  candidateBlockers?: readonly TaskBlockerChoice[]
  resolvedDependencies?: ReadonlyMap<string, TaskBlockerChoice & { readonly archived?: boolean }>
  hasSubtasksSection?: boolean
  hasNotesSection?: boolean
  knownTags?: readonly string[]
  autostartState?: DaemonAutostartResult | null
  onOpenSettings?: (section: string) => void
  botName?: (botId: string) => string | undefined
  mirror?: TaskSessionMirror
  resolveSessionMirror?: (sessionId: string) => TaskSessionMirror | undefined
  canInline?: boolean
  startBlockers?: string[]
  blocked?: boolean
  readOnly?: boolean
  busy?: boolean
  error?: string
  onToggleComplete: () => void
  onSaveFields: (fields: NonNullable<TaskCommand['fields']>) => Promise<boolean>
  onCommand: (action: TaskCommand['action'], extra?: Partial<TaskCommand>) => void
  onOpenSession?: (sessionId: string) => void
  onCreateSession?: (targetType: 'bot', targetId: string) => Promise<void> | void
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
  useEffect(() => { onDraftChange?.() }, [draft, onDraftChange])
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
  const [review, setReview] = useState({ key: '', text: '' })
  const reviewKey = key + ':' + task.status
  const reviewText = review.key === reviewKey ? review.text : ''
  const [botOpen, setBotOpen] = useState(false)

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

  async function createSessionWithFlush(targetType: 'bot', targetId: string) {
    if (!onCreateSession) return
    const ok = await flushTextIfChanged()
    if (!ok) return
    await onCreateSession(targetType, targetId)
  }

  const isRule = isRecurringSchedule(task.schedule)
  const held = task.status === 'paused' || task.status === 'pending_review'
  const canRunNow = !held && task.status !== 'in_progress' && !task.activeCycleRunId && task.missedScheduleAtMs === undefined
  const dueInfo = !isRule && task.due != null ? formatShortDue(task.due, today, locale) : undefined
  const scheduleBadge = task.schedule ? formatScheduleCompactBadge(task.schedule, today, locale) : undefined
  const nextRun = task.schedule ? formatScheduleNextRun(task.schedule, locale) : undefined
  const assignedLabel = task.assigneeBotId ? (botName?.(task.assigneeBotId) ?? task.assigneeBotId) : undefined
  const isRemoteAssignee = Boolean(task.assigneeBotId && resourceHost(task.assigneeBotId))
  const mergedTags = Array.from(new Set([...knownTags, ...task.tags]))
  const pending = task.pendingLaunchOverride
  const once = pending && ('safetyMode' in pending ? pending.safetyMode
    : 'nativeLaunchMode' in pending ? pending.nativeLaunchMode?.value : l('Bot 默认', 'Bot defaults'))
  const rule = task.nativeLaunchMode?.value ?? task.launchSafetyMode ??
    task.schedule?.recurrence?.nativeLaunchMode?.value ?? task.schedule?.recurrence?.launchSafetyMode
  const legacyPermission = [rule, once && l('本次 ' + once, 'This run ' + once)].filter(Boolean).join(' · ')
  const linkedIds = taskSessionIds(task)
  const dispatching = !!task.activeLaunchId || (task.status === 'in_progress' && !!task.assigneeBotId &&
    !task.launchError && !task.schedule && task.dispatchRequestedAtMs !== undefined)
  const owner = taskExecutionSessionId(task)
  const canChangeBot = !task.inlineParent && !held && !owner && !dispatching && !task.pendingDelivery && !task.launchError
  const resolvedSessions = resolveLinkedSessions(task, {
    hosts,
    sessionsById,
    resolveMirror: resolveSessionMirror ?? (mirror ? () => mirror : undefined),
    botName,
    locale
  })
  const willLaunchBot = Boolean(task.assigneeBotId && (linkedIds.length === 0 || isRule))
  const startBlocked = startBlockers.length > 0
  const blockedReason = l('请先完成前置任务「', 'Complete first: “') + startBlockers.join('、') + l('」', '”')
  const botChats = resolvedSessions.filter((item) => sessionsById?.get(item.id)?.kind === 'bot' &&
    sessionsById.get(item.id)?.acceptsTaskDelivery !== false &&
    !item.isClosed && !item.isRemoteOffline && item.mirror.state === 'idle')
  const ownerRow = resolvedSessions.find(item => item.id === owner)
  const canTransfer = !owner || !!(ownerRow && !ownerRow.isRemoteOffline &&
    (ownerRow.isClosed || ownerRow.mirror.state === 'exited' || botChats.includes(ownerRow)))
  const verify = task.manualHold || task.wakeUncertain
  const canExecute = !verify && !task.stopPending && !resourceHost(owner) && editable && !busy && !task.pendingDelivery && !dispatching && !startBlocked &&
    !task.schedule && !task.launchError && canTransfer && (task.status === 'todo' || task.status === 'in_progress')
  const matching = botChats.filter(item => !task.assigneeBotId ||
    sessionsById?.get(item.id)?.bot?.id === task.assigneeBotId)
  const preferred = owner ? botChats.find(item => item.id === owner)
    : !task.inlineParent && matching.length === 1 && (task.assigneeBotId || linkedIds.length === 1) ? matching[0] : undefined
  const singleChat = onSendToSession ? preferred : undefined
  const newBotId = (owner && sessionsById?.get(owner)?.bot?.id) || task.assigneeBotId
  const startHint = singleChat
    ? l('发送任务给 ', 'Send task to ') + (singleChat.scopeName || singleChat.title)
    : willLaunchBot
      ? l('启动并发送完整任务信息给 Bot', 'Launch Bot with full task details')
      : l('仅标记进行中，不发送任务', 'Mark in progress without sending')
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
      {legacyPermission && (
        <Banner variant="warning">
          {l('旧版任务权限', 'Legacy task permissions')} · {legacyPermission}
          {dispatching
            ? l('。正在派发，请等待派发结束或退回待办后再调整。', '. Dispatch in progress. Wait or move the task back to To Do.')
            : editable && (
              <v-button size="sm" disabled={busy} onClick={() => void saveFieldsWithFlush({ launchSafetyMode: null, nativeLaunchMode: null })}>
                {l('改用 Bot 默认权限', 'Use Bot defaults')}
              </v-button>
            )}
        </Banner>
      )}
      {task.missedScheduleAtMs !== undefined && task.status === 'todo' && (
        <Banner variant="warning">
          {formatMissedTime(task.missedScheduleAtMs, locale)}{' '}
          {editable && (
            <Tooltip
              content={
                startBlocked
                  ? l('等待前置依赖完成后可运行', 'Waiting on prerequisites')
                  : l('立即补跑该期定时任务', 'Run missed schedule now')
              }
            >
              <v-button className="hb-btn hb-btn--primary hb-btn--sm" size="sm" disabled={busy || startBlocked} onClick={() => void commandWithFlush('confirmMissedRun')}>
                {l('立即补跑', 'Run missed task')}
              </v-button>
            </Tooltip>
          )}
        </Banner>
      )}
      {task.launchError && task.status === 'todo' && (
        <Banner variant="danger">
          {task.launchError}{' '}
          {editable && (
            <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" disabled={busy || startBlocked} onClick={() => void commandWithFlush('reopen')}>
              {l('已核对，重新派发', 'Verified, dispatch again')}
            </v-button>
          )}
        </Banner>
      )}

      <div className="task-inline-card__head">
        <TaskCompletionButton task={task} blocked={!!blocked} disabled={!editable || !!busy}
          onToggle={() => void flushTextIfChanged().then(saved => { if (saved) onToggleComplete() })} />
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
            trigger={
              <v-button
                type="button"
                className="task-attr-chip"
                disabled={!editable}
                data-active={!!task.planned ? 'true' : undefined}
                data-today={task.planned === today ? 'true' : undefined}
                aria-label={l('计划日期', 'Planned day')}
              >
                {task.planned === today ? (
                  <StarIcon size={13} fill="currentColor" />
                ) : (
                  <CalendarIcon size={13} />
                )}
                <span>{task.planned ? formatShortDay(task.planned, today, locale) : l('计划日期', 'Planned')}</span>
              </v-button>
            }
            onSelect={(planned) => void saveFieldsWithFlush({ planned })}
          />

          {!isRule && (
            <DueDatePopover
              value={task.due}
              today={today}
              disabled={!editable}
              tooltip={l('截止日期', 'Deadline')}
              trigger={
                <v-button
                  type="button"
                  className="task-attr-chip"
                  disabled={!editable}
                  data-active={task.due != null ? 'true' : undefined}
                  data-urgent={dueInfo?.urgent ? 'true' : undefined}
                  aria-label={l('截止日期', 'Deadline')}
                >
                  <FlagIcon size={13} />
                  <span>{dueInfo ? dueInfo.label : l('截止日期', 'Deadline')}</span>
                </v-button>
              }
              onSelect={(due) => void saveFieldsWithFlush({ due })}
            />
          )}

          {!task.parent && (
            <TaskSchedulePopover
              schedule={task.schedule}
              today={today}
              hasBot={Boolean(task.assigneeBotId)}
              isRemoteBot={isRemoteAssignee}
              disabled={!editable}
              busy={busy}
              autostartState={autostartState}
              onOpenSettings={onOpenSettings}
              tooltip={l('定时触发（不定时 / 单次 / 循环）', 'Schedule trigger (None / One-time / Recurring)')}
              trigger={
                <v-button
                  type="button"
                  className="task-attr-chip"
                  disabled={!editable}
                  data-active={!!task.schedule ? 'true' : undefined}
                  data-paused={task.schedule?.paused ? 'true' : undefined}
                  aria-label={l('定时触发', 'Schedule trigger')}
                >
                  {task.schedule?.paused ? (
                    <PauseIcon size={12} />
                  ) : isRule ? (
                    <RepeatIcon size={13} />
                  ) : (
                    <ClockIcon size={13} />
                  )}
                  <span>
                    {task.schedule?.paused
                      ? `${l('已暂停', 'Paused')} · ${scheduleBadge}`
                      : scheduleBadge ?? l('定时触发', 'Trigger')}
                  </span>
                </v-button>
              }
              onChange={(next) => {
                if (next.tier === 'none') {
                  void commandWithFlush('unschedule')
                } else if (next.tier === 'once') {
                  void commandWithFlush('schedule', { at: next.at })
                } else {
                  void commandWithFlush('schedule', { recurrence: next.recurrence })
                }
              }}
            />
          )}

          {editable ? (
            <v-button
              type="button"
              className="task-attr-chip"
              disabled={busy}
              aria-label={l('优先级', 'Priority')}
              data-active={task.priority <= 1 ? 'true' : undefined}
              onClick={() => void saveFieldsWithFlush({ priority: task.priority <= 1 ? 2 : 1 })}
            >
              <span>{task.priority <= 1 ? l('! 重要', '! Important') : l('普通优先级', 'Normal')}</span>
            </v-button>
          ) : task.priority <= 1 ? (
            <span className="task-attr-chip" data-active="true">
              <span>{l('! 重要', '! Important')}</span>
            </span>
          ) : null}

          {task.tags.map((tag) => (
            <span key={tag} className="task-tag-pill">
              {tag}
              {editable && (
                <v-button
                  type="button"
                  aria-label={l('移除标签 ', 'Remove tag ') + tag}
                  onClick={() => void saveFieldsWithFlush({ tags: task.tags.filter((t) => t !== tag) })}
                >
                  <CloseIcon size={10} />
                </v-button>
              )}
            </span>
          ))}

          {editable && (
            <ActionSurface
              open={tagOpen}
              onOpenChange={setTagOpen}
              className="task-tag-popover"
              tooltip={l('标签', 'Tags')}
              trigger={
                <v-button
                  type="button"
                  className="task-attr-chip"
                  disabled={!editable}
                  data-active={task.tags.length > 0 ? 'true' : undefined}
                  aria-label={l('标签', 'Tags')}
                >
                  <TagIcon size={13} />
                  <span>{l('+ 标签', '+ Tag')}</span>
                </v-button>
              }
            >
              <TagPickerBody
                tags={[...task.tags]}
                knownTags={mergedTags}
                draft={tagDraft}
                setDraft={setTagDraft}
                onChange={(nextTags) => void saveFieldsWithFlush({ tags: nextTags })}
              />
            </ActionSurface>
          )}

          {held && assignedLabel && (
            <span className="task-attr-chip" data-active="true">
              <BotIcon size={13} /><span>{assignedLabel}</span>
            </span>
          )}
          {canChangeBot && (task.status === 'todo' || task.status === 'in_progress') && (assignees.length > 0 || !!task.assigneeBotId) &&
            (!editable ? (
              assignedLabel ? (
                <span className="task-attr-chip" data-active="true">
                  <BotIcon size={13} />
                  <span>{assignedLabel}</span>
                </span>
              ) : null
            ) : (
              <ActionSurface
                open={botOpen}
                onOpenChange={setBotOpen}
                className="task-bot-popover"
                tooltip={l('指派默认启动 Bot', 'Assign Bot')}
                trigger={
                  <v-button
                    type="button"
                    className="task-attr-chip"
                    data-active={!!task.assigneeBotId ? 'true' : undefined}
                    aria-label={l('指派 Bot', 'Assign Bot')}
                  >
                    <BotIcon size={13} />
                    <span>{assignedLabel ?? l('指派 Bot', 'Assign Bot')}</span>
                  </v-button>
                }
              >
                <div className="task-popover-presets">
                  <v-button
                    type="button"
                    className="task-popover-preset"
                    data-active={!task.assigneeBotId ? 'true' : undefined}
                    onClick={() => {
                      void saveFieldsWithFlush({ assigneeBotId: null })
                      setBotOpen(false)
                    }}
                  >
                    <span>{l('我自己（个人待办）', 'Myself (Personal)')}</span>
                  </v-button>
                  {assignees.map((a) => (
                    <v-button
                      type="button"
                      key={a.id}
                      className="task-popover-preset"
                      data-active={task.assigneeBotId === a.id ? 'true' : undefined}
                      onClick={() => {
                        void saveFieldsWithFlush({ assigneeBotId: a.id })
                        setBotOpen(false)
                      }}
                    >
                      <BotIcon size={13} />
                      <span>{a.name}</span>
                    </v-button>
                  ))}
                </div>
              </ActionSurface>
            ))}

          {task.stopPending && (
            <small role="status">{l('停止待确认，核实前不能恢复或移交', 'Stop pending. Verify before resuming or transferring.')}</small>
          )}
          {task.executionOffline && (
            <small role="status">{l('执行主机离线，进度待核实', 'Execution host offline. Progress unverified.')}</small>
          )}
          {owner && resourceHost(owner) && task.status === 'in_progress' && (
            <small role="status">{l('请在原负责会话所在主机核实并移交', 'Verify and transfer on the original execution host.')}</small>
          )}
          {verify && (
            <>
              <small role="status">{task.manualHold
                ? l('人工中断，等待用户指示', 'Interrupted by user. Awaiting instructions.')
                : l('唤醒回执待核实，请检查原会话', 'Wake receipt unknown. Check the original chat.')}</small>
              {editable && !task.stopPending && !resourceHost(owner) && (
                <v-button size="sm" disabled={busy}
                  onClick={() => void commandWithFlush('comment', {
                    verifyExecution: true, note: l('已核实原会话，允许后续通知', 'Verified original chat. Future updates allowed.')
                  })}>{l('已核实，允许后续通知', 'Verified, allow future updates')}</v-button>
              )}
            </>
          )}
          {owner && !canTransfer && !task.schedule && !task.archived && (
            <small role="status">{l('请先核实原负责会话已空闲或结束，再移交', 'Check that the previous chat is idle or closed before transferring')}</small>
          )}
          {canExecute && newBotId && (linkedIds.length > 0 || task.status === 'in_progress') && (
            <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm"
              onClick={() => void commandWithFlush('start', { newSession: true, fields: { assigneeBotId: newBotId } })}>
              {l('新开会话执行', 'Run in a new chat')}
            </v-button>
          )}
          {ownerRow && task.status !== 'done' && task.status !== 'cancelled' && <small>{l('负责会话 · ', 'Execution · ')}{ownerRow.scopeName} · {ownerRow.title}</small>}
          {!owner && !task.inlineParent && !dispatching && !task.pendingDelivery && !task.schedule && !task.launchError && (
            <>
              {task.status === 'in_progress' && <small role="status">{l('尚无负责会话', 'No execution chat yet.')}</small>}
              {['todo', 'in_progress'].includes(task.status) && linkedIds.length > 0 && !singleChat &&
                <small>{botChats.length ? l('请在下方选择一个 Bot 会话发送任务', 'Send to one Bot chat below')
                  : l('没有空闲的 Bot 会话，请等待或新开会话', 'No idle Bot chat. Wait or start a new chat.')}</small>}
            </>
          )}
          {task.inlineParent && <small role="status">{l('由上级 Bot 直接推进', 'Handled in the parent Bot chat')}</small>}
          {canInline && editable && !task.schedule && !task.launchError && (
            <v-button size="sm" disabled={!canExecute} onClick={() => void commandWithFlush('start', { inlineParent: true })}>
              {l('由上级 Bot 直接推进', 'Work in parent Bot chat')}
            </v-button>
          )}
          {startBlocked && task.status === 'todo' && <small role="status">{blockedReason}</small>}
          {!isRule && (owner || task.inlineParent) && editable && (task.status === 'in_progress' || task.status === 'pending_review') && (
            <textarea
              className="task-inline-card__notes"
              aria-label={task.status === 'in_progress' ? l('交付与证据', 'Delivery and evidence') : l('退回原因', 'Reason for return')}
              placeholder={task.status === 'in_progress' ? l('提交前填写交付与证据', 'Delivery and evidence before submitting') : l('退回时填写原因', 'Reason if returning')}
              rows={2} value={reviewText} onChange={e => setReview({ key: reviewKey, text: e.target.value })} />
          )}
          {!isRule && task.status === 'in_progress' && editable && (
            <>
              <v-button size="sm" disabled={busy} onClick={() => void commandWithFlush('pauseTask')}>
                <PauseIcon size={11} aria-hidden />{l('暂停任务', 'Pause task')}
              </v-button>
              <v-button size="sm" disabled={busy || verify || task.stopPending || blocked || ((!!owner || task.inlineParent) && !reviewText.trim())}
                onClick={() => void commandWithFlush('submitReview', (owner || task.inlineParent) ? { note: reviewText } : undefined)}>
                {l('提交验收', 'Submit for review')}
              </v-button>
            </>
          )}
          {held && (
            <>
              <small role="status">{statusLabel(task, locale)}</small>
              {startBlocked && <small>{blockedReason}</small>}
              {editable && (
                <v-button size="sm" disabled={busy || verify || task.stopPending || startBlocked || (task.status === 'pending_review' && (!!owner || task.inlineParent) && !reviewText.trim())}
                  onClick={() => void commandWithFlush(task.status === 'paused' ? 'resumeTask' : 'returnReview',
                    task.status === 'pending_review' && (owner || task.inlineParent) ? { note: reviewText } : undefined)}>
                  {task.status === 'paused' ? l('恢复任务', 'Resume task') : l('退回进行中', 'Return to work')}
                </v-button>
              )}
              {editable && !task.parent && owner && task.status === 'pending_review' && (
                task.finalReviewDelegated ? (
                  <v-button size="sm" disabled={busy}
                    onClick={() => void commandWithFlush('comment', { finalReview: 'revoke', note: l('撤销本次验收授权', 'Revoked final review') })}>
                    {l('撤销验收授权', 'Revoke delegation')}
                  </v-button>
                ) : (
                  <v-button size="sm" disabled={busy || blocked}
                    onClick={() => void commandWithFlush('comment', { finalReview: 'delegate', note: l('授权负责 Bot 验收本次交付', 'Delegated final review of this delivery') })}>
                    {l('授权负责 Bot 验收本次交付', 'Delegate this review to the Bot')}
                  </v-button>
                )
              )}
              {editable && task.status === 'pending_review' && (
                <v-button size="sm" disabled={busy || blocked}
                  onClick={() => void flushTextIfChanged().then(saved => { if (saved) onToggleComplete() })}>
                  {l('验收通过并完成', 'Approve and complete')}
                </v-button>
              )}
            </>
          )}
          {busy && <small role="status">{l('正在保存…', 'Saving…')}</small>}
          {!busy && getDirtyTextFields() && (
            <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" onClick={() => void flushTextIfChanged()}>
              {l('保存修改', 'Save changes')}
            </v-button>
          )}
          {editable && !task.pendingDelivery && (!owner || singleChat) && !task.schedule && (task.status === 'todo' || (task.status === 'in_progress' && !owner && singleChat)) && !task.launchError && task.missedScheduleAtMs === undefined && (
            <div className="task-inline-card__start">
              <Tooltip
                content={startBlocked ? blockedReason : startHint}
              >
                <v-button className={`hb-btn hb-btn--${willLaunchBot || singleChat ? 'primary' : 'secondary'} hb-btn--sm`}
                  size="sm"
                  disabled={singleChat || willLaunchBot ? !canExecute : busy || startBlocked}
                  onClick={() => singleChat ? void sendToSessionWithFlush(singleChat.id) : void commandWithFlush(task.assigneeBotId && linkedIds.length ? 'take' : 'start')}
                >
                  {singleChat ? <ArrowUpIcon size={11} aria-hidden /> : willLaunchBot
                    ? <PlayIcon size={11} aria-hidden />
                    : <CircleDotIcon size={11} aria-hidden />}
                  {singleChat && owner ? l('继续原会话执行', 'Resume in original chat') : singleChat ? l('发送任务详情', 'Send task details') + ' · ' + (singleChat.title || singleChat.scopeName) : willLaunchBot ? l('启动执行', 'Run task') : l('标记为进行中', 'Mark in progress')}
                </v-button>
              </Tooltip>
            </div>
          )}
        </div>

        {task.schedule && nextRun && (
          <div className="task-schedule-strip" data-paused={task.schedule.paused || undefined}>
            <span className="task-schedule-strip__info">
              {task.schedule.paused ? (
                <PauseIcon size={12} aria-hidden />
              ) : isRule ? (
                <RepeatIcon size={12} aria-hidden />
              ) : (
                <ClockIcon size={12} aria-hidden />
              )}
              <span>
                {task.schedule.paused
                  ? l('定时已暂停', 'Schedule paused')
                  : l(`下次触发：${nextRun.label}`, `Next run: ${nextRun.label}`)}
                {nextRun.timeZoneHint ? ` (${nextRun.timeZoneHint})` : ''}
              </span>
            </span>
            {editable && (
              <span className="task-schedule-strip__actions">
                <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                  size="sm"
                  disabled={busy || startBlocked || !canRunNow}
                  onClick={() => void commandWithFlush('runNow')}
                >
                  <PlayIcon size={11} aria-hidden />
                  {l('立即执行一次', 'Run once now')}
                </v-button>
                <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                  size="sm"
                  disabled={busy}
                  onClick={() => void commandWithFlush(task.schedule?.paused ? 'resume' : 'pause')}
                >
                  {task.schedule.paused ? <PlayIcon size={11} aria-hidden /> : <PauseIcon size={11} aria-hidden />}
                  {task.schedule.paused ? l('恢复', 'Resume') : l('暂停', 'Pause')}
                </v-button>
              </span>
            )}
          </div>
        )}

        {task.schedule && !task.schedule.paused && autostartState && !autostartState.enabled && (
          <div className="task-autostart-tip" role="note">
            <span>
              {autostartState.state === 'error'
                ? l('本机开机自启异常，关机后可能错过后台定时。', 'Autostart error — scheduled runs may miss after reboot.')
                : l('本机未开启开机自启，后台停止期间的定时将在下次启动时按错过策略处理。', 'Login autostart is off; due runs follow missed policy on next launch.')}
            </span>
            {onOpenSettings && autostartState.supported && (
              <v-button
                type="button"
                className="task-schedule-popover__link"
                onClick={() => onOpenSettings('autostart')}
              >
                {l('前往设置开启', 'Enable in settings')}
              </v-button>
            )}
          </div>
        )}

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
                <v-button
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
                </v-button>
              )}
              {!isRule && !hasSubtasksSection && onStartAddSubtask && (
                <v-button
                  type="button"
                  className="task-progressive-btn"
                  disabled={busy}
                  aria-label={l('添加子任务', 'Add subtask')}
                  onClick={onStartAddSubtask}
                >
                  <PlusIcon size={12} aria-hidden />
                  <span>{l('+ 子任务', '+ Subtask')}</span>
                </v-button>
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
                <v-button
                  type="button"
                  className="task-progressive-btn"
                  disabled={busy}
                  aria-label={l('添加备注', 'Add note')}
                  onClick={onStartAddNote}
                >
                  <FileTextIcon size={12} aria-hidden />
                  <span>{l('+ 备注', '+ Note')}</span>
                </v-button>
              )}
            </div>
          )}

        <TaskLinkedSessionsList
          items={resolvedSessions}
          sessions={sessions}
          linkedIds={linkedIds}
          bots={assignees}
          editable={editable}
          busy={busy}
          onOpenSession={onOpenSession}
          owner={owner}
          onExecute={canExecute
            ? (botId) => void commandWithFlush('start', { newSession: true, fields: { assigneeBotId: botId } })
            : undefined}
          onCreateSession={onCreateSession ? (kind, id) => void createSessionWithFlush(kind, id) : undefined}
          sendTargets={botChats.filter(item => item !== singleChat || (owner && task.status !== 'todo'))}
          onSendToSession={canExecute && onSendToSession ? (sid) => void sendToSessionWithFlush(sid) : undefined}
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
                  <v-button
                    type="button"
                    className="task-session-list__add"
                    onClick={onOpenActivity}
                  >
                    <span>{l('查看全部动态…', 'All activity…')}</span>
                  </v-button>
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
      <ul className="task-session-list__rows">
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
            <ListItem
              key={depId}
              className="task-session-item"
              data-done={isDone || undefined}
              data-heat={isWaiting ? 'warning' : undefined}
              disabled={!onOpenDependency || !info}
              onOpen={() => onOpenDependency?.(depId)}
              icon={<StatusDot tone={tone} pulse={tone === 'running'} />}
              title={depTitle}
              status={<span className="task-session-item__state" data-heat={isWaiting ? 'warning' : undefined}>
                {stateText}
              </span>}
              actions={editable && (
                <Tooltip content={l('移除前置依赖', 'Remove prerequisite')}>
                  <v-button
                    type="button"
                    className="task-dep-item__remove"
                    disabled={busy}
                    aria-label={l('移除前置依赖 ', 'Remove prerequisite ') + depTitle}
                    onClick={() => onChange(depends.filter((id) => id !== depId))}
                  >
                    <CloseIcon size={12} />
                  </v-button>
                </Tooltip>
              )}
            />
          )
        })}
      </ul>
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
  const inputsRef = useRef<(HTMLElementTagNameMap['v-input'] | null)[]>([])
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
            <v-button
              type="button"
              className="task-session-list__add"
              onPointerDown={(e) => e.preventDefault()}
              onClick={appendOrFocusLast}
            >
              <PlusIcon size={12} aria-hidden />
              <span>{l('添加', 'Add')}</span>
            </v-button>
          </div>
        )}
      </div>
      <div className="task-session-list__rows">
        {items.map((item, index) => (
          <div className="task-session-item task-checklist__row" key={index} data-checked={item.checked || undefined}>
            <v-button
              type="button"
              className="task-checklist__box"
              data-checked={item.checked ? 'true' : undefined}
              disabled={readOnly}
              aria-label={(item.checked ? l('取消勾选 ', 'Uncheck ') : l('勾选 ', 'Check ')) + item.text}
              onClick={() => {
                const next = items.map((it, i) => (i === index ? { ...it, checked: !it.checked } : it))
                onChange(next, true)
              }}
            >
              {item.checked && <CheckIcon size={10} strokeWidth={3} />}
            </v-button>
            <v-input
              ref={(el) => {
                inputsRef.current[index] = el
              }}
              className="task-checklist__input"
              readonly={readOnly}
              placeholder={l('输入检查项，回车连建…', 'Checklist item, Enter for next…')}
              value={item.text}
              oninput={(e) => {
                const next = items.map((it, i) => (i === index ? { ...it, text: e.detail.value } : it))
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
              onkeydown={(e) => {
                if (e.isComposing || e.keyCode === 229 || readOnly) return
                if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  if (!item.text.trim()) {
                    const remaining = items.filter((_, i) => i !== index)
                    if (remaining.length === 0) onCollapseEmpty?.()
                    else onChange(remaining, true)
                  } else {
                    inputsRef.current[index]?.blur()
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
                <v-button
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
                </v-button>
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
      <v-input
        className="task-tag-picker__input"
        aria-label={l('输入新标签', 'New tag')}
        placeholder={l('输入标签按回车…', 'Type tag and press Enter…')}
        value={draft}
        oninput={(e) => setDraft(e.detail.value)}
        onkeydown={(e) => {
          if (e.isComposing || e.keyCode === 229) return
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
              <v-button
                type="button"
                key={tag}
                className="task-tag-pill"
                data-active={active ? 'true' : undefined}
                onClick={() =>
                  onChange(active ? tags.filter((t) => t !== tag) : [...tags, tag])
                }
              >
                {active && <CheckIcon size={10} />}
                <span>{tag}</span>
              </v-button>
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
    <ActionSurface
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) setQuery('')
      }}
      className="task-session-popover"
      tooltip={l('前置依赖任务（完成后才能推进）', 'Prerequisite tasks')}
      trigger={
        <v-button
          type="button"
          className={triggerClassName}
          disabled={disabled}
          data-active={depends.length > 0 ? 'true' : undefined}
          aria-label={l('前置依赖', 'Dependencies')}
        >
          <LayersIcon size={12} aria-hidden />
          <span>
            {triggerLabel ??
              (depends.length > 0
                ? l(`前置依赖 · ${depends.length}`, `Deps · ${depends.length}`)
                : l('+ 前置依赖', '+ Dependency'))}
          </span>
        </v-button>
      }
    >
      <div className="task-session-picker">
        {allOptions.length > 5 && (
          <div className="task-session-picker__search">
            <SearchIcon size={13} aria-hidden />
            <v-input
              type="search"
              aria-label={l('搜索前置任务', 'Search tasks')}
              placeholder={l('搜索前置任务…', 'Search tasks…')}
              value={query}
              oninput={(e) => setQuery(e.detail.value)}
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
                <v-button
                  type="button"
                  role="option"
                  aria-selected={String(checked)}
                  key={item.id}
                  className="task-session-picker__item"
                  data-checked={checked ? 'true' : undefined}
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
                </v-button>
              )
            })
          )}
        </div>
      </div>
    </ActionSurface>
  )
}
