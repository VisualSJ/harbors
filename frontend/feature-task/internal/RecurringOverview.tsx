import { useEffect, useRef, useState } from 'react'
import {
  isRecurringSchedule,
  resourceHost,
  type DaemonAutostartResult,
  type PermissionTier,
  type TaskCommand,
  type TaskRecurrence,
  type TaskRecurrenceFrequency,
  type TaskRecurrenceMissedPolicy
} from '@harbor/contracts'
import type { PeerHost } from '../../plugin-api/index.js'
import type { HostedTask } from '../../state-tasks/index.js'
import {
  Badge,
  Banner,
  BotIcon,
  Button,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  CloseIcon,
  ConfirmDialog,
  EmptyState,
  HostLabel,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  Popover,
  RepeatIcon,
  Select,
  TagIcon,
  TaskIcon,
  TaskListIcon,
  Tooltip,
  useI18n
} from '../../design-system/index.js'
import { tasks } from '../../state-tasks/index.js'
import { TaskRow } from './TaskBoard.js'
import {
  formatRecurrenceSummary,
  formatTaskDate,
  hasActiveRuleInstance,
  newestTaskFirst,
  parseChecklist,
  recurringRuleId,
  serializeChecklist,
  taskNeedsReauthorization,
  taskReauthMessage,
  taskLaunchSafetyOptions,
  type ChecklistItem
} from './task-view.js'

interface AssigneeOption {
  readonly id: string
  readonly name: string
  readonly agentKind?: string | null
  readonly supportedSafetyModes?: readonly PermissionTier[]
  readonly nativeLaunchModes?: readonly import('@harbor/contracts').AgentConfigChoice[]
}

interface Props {
  rows: HostedTask[]
  rules: HostedTask[]
  archivedRules?: HostedTask[]
  hosts: readonly PeerHost[]
  localName?: string
  assignees?: readonly AssigneeOption[]
  knownTags?: readonly string[]
  botName?: (botId: string) => string | undefined
  filter: string
  setFilter: (value: string) => void
  limit: number
  setLimit: (value: number) => void
  draft?: Partial<HostedTask>
  setDraft: (value?: Partial<HostedTask>) => void
  stale: (host: string) => boolean
  filtered: boolean
  reset: () => void
  active: boolean
  loaded: boolean
  refresh: (host?: string) => Promise<void>
  view: (id: string, host: string) => void
  onOpenSettings?: (section: string) => void
}

function defaultTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

function initialRecurrence(rule?: Partial<HostedTask>): TaskRecurrence {
  if (rule?.schedule?.recurrence) return rule.schedule.recurrence
  if (rule?.schedule?.minutes) {
    return {
      mode: 'calendar',
      frequency: 'custom_minutes',
      minutes: rule.schedule.minutes,
      timeZone: defaultTimeZone(),
      missedPolicy: rule.assigneeBotId ? 'remind_only' : 'catch_up_once',
    }
  }
  return {
    mode: 'calendar',
    frequency: 'weekdays',
    timeOfDay: '09:00',
    timeZone: defaultTimeZone(),
    missedPolicy: rule?.assigneeBotId ? 'remind_only' : 'catch_up_once',
  }
}

const WEEKDAYS: readonly { readonly value: number; readonly zh: string; readonly en: string }[] = [
  { value: 1, zh: '一', en: 'Mo' },
  { value: 2, zh: '二', en: 'Tu' },
  { value: 3, zh: '三', en: 'We' },
  { value: 4, zh: '四', en: 'Th' },
  { value: 5, zh: '五', en: 'Fr' },
  { value: 6, zh: '六', en: 'Sa' },
  { value: 7, zh: '日', en: 'Su' }
]

function RuleInlineEditor({
  rule,
  assignees,
  knownTags = [],
  busy,
  error,
  onSave,
  onCancel,
  onRunNow,
  onTogglePause,
  onArchive
}: {
  rule: Partial<HostedTask>
  assignees: readonly AssigneeOption[]
  knownTags?: readonly string[]
  busy: boolean
  error: string
  onSave: (command: TaskCommand) => Promise<void>
  onCancel: () => void
  onRunNow?: (mode?: string | null, agent?: string | null) => Promise<void>
  onTogglePause?: () => Promise<void>
  onArchive?: () => Promise<void>
}) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const titleRef = useRef<HTMLInputElement>(null)
  const initial = initialRecurrence(rule)

  const [title, setTitle] = useState(rule.title ?? '')
  const [description, setDescription] = useState(rule.description ?? '')
  const [items, setItems] = useState<ChecklistItem[]>(() => parseChecklist(rule.acceptance ?? ''))
  const [showChecklist, setShowChecklist] = useState(() => items.length > 0)
  const [tags, setTags] = useState<string[]>(() => [...(rule.tags ?? [])])
  const [tagDraft, setTagDraft] = useState('')
  const [tagOpen, setTagOpen] = useState(false)
  const [mode, setMode] = useState<TaskRecurrence['mode']>(initial.mode)
  const [frequency, setFrequency] = useState<TaskRecurrenceFrequency>(initial.frequency ?? 'weekdays')
  const [interval, setInterval] = useState(initial.interval ?? 1)
  const [daysOfWeek, setDaysOfWeek] = useState<number[]>(() => initial.daysOfWeek?.length ? [...initial.daysOfWeek] : [1])
  const [dayOfMonth, setDayOfMonth] = useState<string>(
    initial.dayOfMonth === 'last' ? 'last' : String(initial.dayOfMonth ?? 1)
  )
  const [afterDays, setAfterDays] = useState(initial.afterDays ?? 7)
  const [minutes, setMinutes] = useState(initial.minutes ?? rule.schedule?.minutes ?? 60)
  const [timeOfDay, setTimeOfDay] = useState(initial.timeOfDay ?? '09:00')
  const [assigneeBotId, setAssigneeBotId] = useState<string>(rule.assigneeBotId ?? '')
  const [missedPolicy, setMissedPolicy] = useState<TaskRecurrenceMissedPolicy>(
    initial.missedPolicy ?? (rule.assigneeBotId ? 'remind_only' : 'catch_up_once')
  )
  const [launchSafetyMode, setLaunchSafetyMode] = useState<string>(
    initial.nativeLaunchMode ? `@native:${initial.nativeLaunchMode.value}` : initial.launchSafetyMode ?? 'inherit'
  )

  useEffect(() => {
    titleRef.current?.focus()
  }, [])

  function toggleWeekday(day: number) {
    setDaysOfWeek((prev) => {
      if (prev.includes(day)) {
        return prev.length > 1 ? prev.filter((d) => d !== day) : prev
      }
      return [...prev, day].sort((a, b) => a - b)
    })
  }

  function buildRecurrence(): TaskRecurrence {
    const base: TaskRecurrence = {
      mode,
      timeZone: initial.timeZone || defaultTimeZone(),
      missedPolicy,
      ...(assigneeBotId && launchSafetyMode.startsWith('@native:')
        ? { nativeLaunchMode: { agent: assignees.find(a => a.id === assigneeBotId)?.agentKind ?? '', value: launchSafetyMode.slice(8) } }
        : assigneeBotId && launchSafetyMode !== 'inherit' ? { launchSafetyMode: launchSafetyMode as PermissionTier } : {})
    }
    if (mode === 'after_completion') {
      return { ...base, afterDays: Math.max(1, Math.min(365, Number(afterDays) || 1)), timeOfDay }
    }
    if (frequency === 'custom_minutes') {
      return { ...base, frequency, minutes: Math.max(1, Math.min(525600, Number(minutes) || 60)) }
    }
    if (frequency === 'daily') {
      return { ...base, frequency, interval: Math.max(1, Math.min(365, Number(interval) || 1)), timeOfDay }
    }
    if (frequency === 'weekly') {
      return { ...base, frequency, daysOfWeek: daysOfWeek.length ? daysOfWeek : [1], timeOfDay }
    }
    if (frequency === 'monthly') {
      return {
        ...base,
        frequency,
        dayOfMonth: dayOfMonth === 'last' ? 'last' : Math.max(1, Math.min(31, Number(dayOfMonth) || 1)),
        timeOfDay
      }
    }
    return { ...base, frequency: 'weekdays', timeOfDay }
  }

  async function submit() {
    const cleanTitle = title.trim()
    if (!cleanTitle || busy) return
    const recurrence = buildRecurrence()
    await onSave({
      action: rule.id ? 'edit' : 'create',
      ...(rule.id ? { id: rule.id, version: rule.version } : {}),
      fields: {
        title: cleanTitle,
        description,
        acceptance: serializeChecklist(items.filter((it) => it.text.trim().length > 0)),
        tags,
        assigneeBotId: assigneeBotId || null
      },
      recurrence,
      ...(recurrence.frequency === 'custom_minutes' ? { minutes: recurrence.minutes } : {})
    })
  }

  const presetValue = mode === 'after_completion' ? 'after_completion' : frequency
  const mergedTags = Array.from(new Set([...knownTags, ...tags]))
  const isRemoteAssignee = Boolean(assigneeBotId && resourceHost(assigneeBotId))

  function addTag(raw: string) {
    const clean = raw.trim().replace(/^#/, '')
    if (!clean) return
    if (!tags.includes(clean)) setTags([...tags, clean])
    setTagDraft('')
  }

  return (
    <div
      className="task-inline-card task-inline-card--expanded recurring-inline-card"
      data-recurring-editor={rule.id || 'new'}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return
        if (e.key === 'Escape') {
          e.stopPropagation()
          onCancel()
        }
      }}
    >
      {error && <Banner variant="danger">{error}</Banner>}
      <div className="task-inline-card__head">
        <RepeatIcon size={15} className="recurring-inline-card__icon" aria-hidden />
        <input
          ref={titleRef}
          className="task-inline-card__title"
          aria-label={l('循环规则名称', 'Rule title')}
          placeholder={l('新建循环规则…', 'New recurring rule…')}
          maxLength={160}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              void submit()
            }
          }}
        />
      </div>

      <div className="task-inline-card__body">
        <div className="task-inline-card__bar">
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
            <div className="task-tag-picker">
              <input
                className="task-tag-picker__input"
                aria-label={l('输入新标签', 'New tag')}
                placeholder={l('输入标签按回车…', 'Type tag and press Enter…')}
                value={tagDraft}
                onChange={(e) => setTagDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    e.stopPropagation()
                    addTag(tagDraft)
                  }
                }}
              />
              {mergedTags.length > 0 && (
                <div className="task-tag-picker__list">
                  {mergedTags.map((tag) => {
                    const activeTag = tags.includes(tag)
                    return (
                      <button
                        type="button"
                        key={tag}
                        className="task-tag-pill"
                        data-active={activeTag || undefined}
                        onClick={() =>
                          setTags(activeTag ? tags.filter((t) => t !== tag) : [...tags, tag])
                        }
                      >
                        {activeTag && <CheckIcon size={10} />}
                        <span>{tag}</span>
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          </Popover>
        </div>

        <textarea
          rows={Math.max(2, description.split('\n').length)}
          className="task-inline-card__notes"
          aria-label={l('事项说明', 'Description')}
          placeholder={l('事项说明（每期生成时复用）…', 'Description reused on every run…')}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />

        {!showChecklist && items.length === 0 && (
          <div className="task-progressive-bar">
            <button
              type="button"
              className="task-progressive-btn"
              onClick={() => {
                setShowChecklist(true)
                setItems([{ checked: false, text: '' }])
              }}
            >
              <TaskIcon size={12} aria-hidden />
              <span>{l('+ 检查清单母版', '+ Checklist template')}</span>
            </button>
          </div>
        )}

        {(showChecklist || items.length > 0) && (
          <section className="task-session-list recurring-checklist-template" aria-label={l('检查清单母版', 'Checklist template')}>
            <div className="task-session-list__head">
              <span className="task-session-list__title">
                <span>{l('检查清单母版', 'Checklist template')}</span>
                {items.filter((it) => it.text.trim()).length > 0 && (
                  <b>{items.filter((it) => it.text.trim()).length}</b>
                )}
              </span>
              <div className="task-session-list__actions">
                <button
                  type="button"
                  className="task-session-list__add"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setItems((prev) => [...prev, { checked: false, text: '' }])}
                >
                  <PlusIcon size={12} aria-hidden />
                  <span>{l('添加', 'Add')}</span>
                </button>
              </div>
            </div>
            <div className="task-session-list__rows">
              {items.map((item, idx) => (
                <div className="task-session-item task-checklist__row" key={idx}>
                  <span className="task-checklist__box" aria-hidden />
                  <input
                    className="task-checklist__input"
                    placeholder={l('输入检查项（每期生成时自动重置为未勾选）…', 'Checklist item (reset unchecked each run)…')}
                    value={item.text}
                    onChange={(e) =>
                      setItems((prev) => prev.map((it, i) => (i === idx ? { ...it, text: e.target.value } : it)))
                    }
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        e.stopPropagation()
                        if (!item.text.trim()) {
                          const next = items.filter((_, i) => i !== idx)
                          setItems(next)
                          if (next.length === 0) setShowChecklist(false)
                        } else {
                          setItems((prev) => [
                            ...prev.slice(0, idx + 1),
                            { checked: false, text: '' },
                            ...prev.slice(idx + 1)
                          ])
                        }
                      }
                    }}
                  />
                  <Tooltip content={l('移除检查项', 'Remove item')}>
                    <button
                      type="button"
                      className="task-checklist__remove"
                      aria-label={l('移除检查项', 'Remove item')}
                      onClick={() => {
                        const next = items.filter((_, i) => i !== idx)
                        setItems(next)
                        if (next.length === 0) setShowChecklist(false)
                      }}
                    >
                      <CloseIcon size={12} />
                    </button>
                  </Tooltip>
                </div>
              ))}
            </div>
          </section>
        )}

        <div className="recurring-controls-grid">
          <div className="recurring-control">
            <span className="recurring-control__label">{l('重复周期', 'Repeat')}</span>
            <Select
              ariaLabel={l('重复周期', 'Repeat')}
              value={presetValue}
              options={[
                { value: 'daily', label: l('每天 / 每 N 天', 'Daily / Every N days') },
                { value: 'weekdays', label: l('每个工作日（周一至周五）', 'Weekdays (Mon–Fri)') },
                { value: 'weekly', label: l('每周指定星期', 'Weekly') },
                { value: 'monthly', label: l('每月指定日期或月末', 'Monthly') },
                { value: 'after_completion', label: l('完成后隔 N 天', 'After completion') },
                ...(frequency === 'custom_minutes' || rule.schedule?.minutes
                  ? [{ value: 'custom_minutes', label: l('自定义分钟间隔（兼容）', 'Custom minutes (legacy)') }]
                  : [])
              ]}
              onValueChange={(next) => {
                if (next === 'after_completion') {
                  setMode('after_completion')
                } else {
                  setMode('calendar')
                  setFrequency(next as TaskRecurrenceFrequency)
                }
              }}
            />
          </div>

          {presetValue === 'daily' && (
            <label className="recurring-control">
              <span className="recurring-control__label">{l('每隔天数', 'Every N days')}</span>
              <input
                type="number"
                min={1}
                max={365}
                className="recurring-input"
                value={interval}
                onChange={(e) => setInterval(Number(e.target.value))}
              />
            </label>
          )}

          {presetValue === 'after_completion' && (
            <label className="recurring-control">
              <span className="recurring-control__label">{l('完成后隔天数', 'Days after done')}</span>
              <input
                type="number"
                min={1}
                max={365}
                className="recurring-input"
                value={afterDays}
                onChange={(e) => setAfterDays(Number(e.target.value))}
              />
            </label>
          )}

          {presetValue === 'custom_minutes' && (
            <label className="recurring-control">
              <span className="recurring-control__label">{l('间隔分钟', 'Minutes')}</span>
              <input
                type="number"
                min={1}
                max={525600}
                className="recurring-input"
                value={minutes}
                onChange={(e) => setMinutes(Number(e.target.value))}
              />
            </label>
          )}

          {presetValue !== 'custom_minutes' && (
            <label className="recurring-control">
              <span className="recurring-control__label">{l('触发时刻', 'Time')}</span>
              <input
                type="time"
                className="recurring-input"
                value={timeOfDay}
                onChange={(e) => setTimeOfDay(e.target.value)}
              />
            </label>
          )}

          {presetValue === 'monthly' && (
            <div className="recurring-control">
              <span className="recurring-control__label">{l('日期', 'Day of month')}</span>
              <Select
                ariaLabel={l('每月日期', 'Day of month')}
                value={dayOfMonth}
                options={[
                  { value: 'last', label: l('月末（最后一天）', 'Last day of month') },
                  ...Array.from({ length: 31 }, (_, i) => ({
                    value: String(i + 1),
                    label: locale === 'zh' ? `${i + 1} 号` : `Day ${i + 1}`
                  }))
                ]}
                onValueChange={setDayOfMonth}
              />
            </div>
          )}

          <div className="recurring-control">
            <span className="recurring-control__label">{l('错过预定时间后', 'If missed')}</span>
            <Select
              ariaLabel={l('错过预定时间后', 'If missed')}
              value={missedPolicy}
              options={[
                { value: 'catch_up_once', label: l('启动后自动补齐最新一次', 'Catch up latest once') },
                { value: 'remind_only', label: l('仅补建待办提醒，暂不自动跑 Bot', 'Remind only (wait to run Bot)') },
                { value: 'skip', label: l('直接跳过，等下一周期', 'Skip until next cycle') }
              ]}
              onValueChange={(v) => setMissedPolicy(v as TaskRecurrenceMissedPolicy)}
            />
          </div>

          {assignees.length > 0 && (
            <div className="recurring-control">
              <span className="recurring-control__label">{l('指派执行', 'Assign to')}</span>
              <Select
                ariaLabel={l('指派执行', 'Assign to')}
                value={assigneeBotId || 'personal'}
                options={[
                  { value: 'personal', label: l('我自己（个人待办）', 'Myself (Personal)') },
                  ...assignees.map((a) => ({ value: a.id, label: a.name }))
                ]}
                onValueChange={(v) => {
                  const nextBot = v === 'personal' ? '' : v
                  setAssigneeBotId(nextBot)
                  if (nextBot && !assigneeBotId) {
                    setMissedPolicy('remind_only')
                    setLaunchSafetyMode('inherit')
                  } else if (!nextBot && assigneeBotId) {
                    setMissedPolicy('catch_up_once')
                  }
                }}
              />
            </div>
          )}

          {assigneeBotId && (
            <div className="recurring-control">
              <span className="recurring-control__label">{l('启动权限档位', 'Launch permission')}</span>
              <Select
                ariaLabel={l('启动权限档位', 'Launch permission')}
                value={launchSafetyMode}
                options={taskLaunchSafetyOptions(assignees.find(a => a.id === assigneeBotId)).map((opt) => ({
                  value: opt.value,
                  label: l(opt.zh, opt.en)
                }))}
                onValueChange={setLaunchSafetyMode}
              />
              {taskLaunchSafetyOptions(assignees.find(a => a.id === assigneeBotId)).length === 1 && (
                <small>{l('目标引擎未声明启动模式；运行时选项只能在会话启动后选择。', 'The target engine has not declared startup modes; runtime options can be selected after the session starts.')}</small>
              )}
            </div>
          )}
        </div>

        {presetValue === 'weekly' && (
          <div className="recurring-weekdays" role="group" aria-label={l('选择星期', 'Choose weekdays')}>
            {WEEKDAYS.map((wd) => (
              <button
                type="button"
                key={wd.value}
                className="recurring-weekday-pill"
                data-active={daysOfWeek.includes(wd.value) || undefined}
                onClick={() => toggleWeekday(wd.value)}
              >
                {l(wd.zh, wd.en)}
              </button>
            ))}
          </div>
        )}

        {isRemoteAssignee && (
          <small className="recurring-hint">
            {l(
              '远端主机已开启账本共享时按此档位在远端本地启动；纯计算节点跨机委派始终遵循远端 Bot 自身默认权限。',
              'Applied when the remote host syncs this task ledger; pure compute-node delegation always uses the remote Bot default permission.'
            )}
          </small>
        )}

        {assigneeBotId && launchSafetyMode === 'default' && (
          <small className="recurring-hint recurring-hint--warn">
            {l(
              '无人值守运行时处于 Default 档位可能停在工具审批弹窗，巡检类任务建议改为 Plan（只读）。',
              'Default mode may pause at tool approval prompts during unattended runs. Plan mode is recommended for inspections.'
            )}
          </small>
        )}

        <div className="task-create-footer recurring-card-actions">
          {rule.id && onRunNow && (
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => void onRunNow(assigneeBotId ? launchSafetyMode === 'inherit' ? null : launchSafetyMode : undefined, assignees.find(a => a.id === assigneeBotId)?.agentKind)}>
              <PlayIcon size={12} aria-hidden />
              {l('立即运行一次', 'Run now')}
            </Button>
          )}
          {rule.id && onTogglePause && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void onTogglePause()}>
              {rule.schedule?.paused ? <PlayIcon size={12} aria-hidden /> : <PauseIcon size={12} aria-hidden />}
              {rule.schedule?.paused ? l('恢复', 'Resume') : l('暂停', 'Pause')}
            </Button>
          )}
          {rule.id && onArchive && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void onArchive()}>
              {l('归档规则', 'Archive')}
            </Button>
          )}
          <div className="task-inline-card__submit">
            <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
              {l('取消', 'Cancel')}
            </Button>
            <Button size="sm" variant="primary" disabled={busy || !title.trim()} onClick={() => void submit()}>
              {l('保存', 'Save')}
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}

export function RecurringOverview({
  rows,
  rules,
  archivedRules = [],
  hosts,
  localName = '本机',
  assignees = [],
  knownTags = [],
  botName,
  filter,
  setFilter,
  limit,
  setLimit,
  draft,
  setDraft,
  stale,
  filtered,
  reset,
  active,
  loaded,
  refresh,
  view,
  onOpenSettings
}: Props) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const unavailable = (id = '') => stale(id)
  const name = (id?: string) => (id ? (hosts.find((h) => h.id === id)?.name ?? l('离线', 'Offline')) : localName)
  const key = (t: HostedTask) => (t.host ?? '') + ':' + recurringRuleId(t)

  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [historyOpen, setHistoryOpen] = useState(true)
  const [archivedOpen, setArchivedOpen] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<HostedTask | null>(null)
  const [autostartBannerDismissed, setAutostartBannerDismissed] = useState(false)
  const [autostartState, setAutostartState] = useState<DaemonAutostartResult | null>(null)
  const [lastSpawnedId, setLastSpawnedId] = useState<{ readonly id: string; readonly host: string; readonly title: string } | null>(null)

  const runs = rows.filter((t) => !isRecurringSchedule(t.schedule)).sort(newestTaskFirst)
  const openRuns = runs.filter((t) => !t.archived && t.status !== 'done' && t.status !== 'cancelled')
  const visible =
    filter === 'all' ? runs : filter === 'open' ? openRuns : runs.filter((t) => key(t) === filter)
  const hasActiveRule = rules.some((r) => !r.schedule?.paused)

  useEffect(() => {
    if (!active || !hasActiveRule) return
    let cancelled = false
    void tasks.autostartStatus().then((res) => {
      if (cancelled || !res.ok) return
      setAutostartState(res.value)
    })
    return () => {
      cancelled = true
    }
  }, [active, hasActiveRule])

  async function save(command: TaskCommand, host = draft?.host ?? '') {
    if (busy) return
    if (unavailable(host)) {
      setError(l('目标主机不可用', 'Host unavailable'))
      return
    }
    setBusy(true)
    setError('')
    const result = await tasks.change(command, host)
    if (result.ok) {
      if (command.action === 'runNow') {
        setLastSpawnedId({ id: result.value.id, host, title: result.value.title })
      } else {
        setDraft(undefined)
      }
    } else {
      setError(result.error.message)
    }
    await refresh(host)
    setBusy(false)
  }

  return (
    <div className="recurring-overview" data-plugin-busy={busy || undefined}>
      {hasActiveRule && autostartState && (autostartState.state === 'error' || autostartState.state === 'unknown' || !autostartState.enabled) && !autostartBannerDismissed && (
        <Banner
          variant={autostartState.state === 'error' ? 'danger' : 'info'}
          action={
            <div className="recurring-banner-actions">
              {onOpenSettings && autostartState.supported && (
                <Button size="sm" variant="secondary" onClick={() => onOpenSettings('connection')}>
                  {l('去设置开启', 'Open settings')}
                </Button>
              )}
              <Button size="sm" variant="ghost" aria-label={l('收起提示', 'Dismiss')} onClick={() => setAutostartBannerDismissed(true)}>
                <CloseIcon size={13} />
              </Button>
            </div>
          }
        >
          {autostartState.state === 'error'
            ? l(
                `开机自启配置异常：${autostartState.lastError || autostartState.reason || '未知错误'}`,
                `Login autostart error: ${autostartState.lastError || autostartState.reason || 'Unknown error'}`
              )
            : autostartState.state === 'unknown'
              ? l(
                  '当前无法确认开机自启状态，请检查后台连接与系统服务。',
                  'Unable to verify login autostart status; check daemon connection and system service.'
                )
              : autostartState.supported
                ? l(
                    '未开启开机后台自启，后台未运行期间到期的任务将在下次启动时按错过策略处理。',
                    'Login autostart is off. Rules due while the daemon is stopped will follow their missed-run policy on next launch.'
                  )
                : l(
                    '当前系统暂不支持开机自启，请手动保持 harbor daemon 运行。',
                    'Login autostart is unsupported on this platform; keep harbor daemon running manually.'
                  )}
        </Banner>
      )}

      {lastSpawnedId && (
        <Banner
          variant="info"
          action={
            <div className="recurring-banner-actions">
              <Button size="sm" variant="secondary" onClick={() => view(lastSpawnedId.id, lastSpawnedId.host)}>
                {l('查看该期实例', 'View instance')}
              </Button>
              <Button size="sm" variant="ghost" aria-label={l('关闭', 'Close')} onClick={() => setLastSpawnedId(null)}>
                <CloseIcon size={13} />
              </Button>
            </div>
          }
        >
          {l(`已立即派生一期：「${lastSpawnedId.title}」`, `Generated one run: "${lastSpawnedId.title}"`)}
        </Banner>
      )}

      <h3>
        <ClockIcon size={18} aria-hidden />
        {l('循环规则', 'Schedules')} <b>{rules.length}</b>
      </h3>

      {!draft && error && <Banner variant="danger">{error}</Banner>}

      {draft && !draft.id && (
        <RuleInlineEditor
          key="new"
          rule={draft}
          assignees={assignees}
          knownTags={knownTags}
          busy={busy}
          error={error}
          onSave={(cmd) => save(cmd, draft.host ?? '')}
          onCancel={() => {
            setDraft(undefined)
            setError('')
          }}
        />
      )}

      {loaded && !rules.length && !draft && (
        <EmptyState
          compact
          icon={<RepeatIcon size={22} />}
          title={filtered ? l('没有符合条件的循环规则', 'No matching schedules') : l('暂无循环规则', 'No schedules yet')}
          description={
            !filtered
              ? l('点击「＋」创建按日历周期或完成后间隔重复的规则。', 'Click + to create a calendar or after-completion recurring rule.')
              : undefined
          }
          actions={filtered ? <Button onClick={reset}>{l('清除筛选', 'Clear filters')}</Button> : undefined}
        />
      )}

      {rules.map((rule) => {
        const schedule = rule.schedule!
        const offline = unavailable(rule.host)
        const isEditing = draft?.id === rule.id
        const waitingActive = hasActiveRuleInstance(runs, rule.id)
        const needsReauth = taskNeedsReauthorization(rule)
        const native = schedule.recurrence?.nativeLaunchMode
        const nativeLabel = native ? taskLaunchSafetyOptions(assignees.find(a => a.id === rule.assigneeBotId))
          .find(option => option.value === `@native:${native.value}`)?.en ?? native.value : undefined
        const safetyLabel = rule.assigneeBotId ? (nativeLabel ?? schedule.recurrence?.launchSafetyMode ?? l('继承 Bot 默认', 'Bot default')) : undefined
        const assignedLabel = rule.assigneeBotId ? (botName?.(rule.assigneeBotId) ?? rule.assigneeBotId) : undefined

        if (isEditing) {
          return (
            <RuleInlineEditor
              key={key(rule)}
              rule={rule}
              assignees={assignees}
              knownTags={knownTags}
              busy={busy}
              error={error}
              onSave={(cmd) => save(cmd, rule.host ?? '')}
              onCancel={() => {
                setDraft(undefined)
                setError('')
              }}
              onRunNow={(mode, agent) => {
                return save({ action: 'runNow', id: rule.id, version: rule.version,
                  ...(mode?.startsWith('@native:') && agent ? { runNowNativeLaunchMode: { agent, value: mode.slice(8) } }
                    : mode !== undefined ? { runNowSafetyMode: mode as PermissionTier | null } : {}) }, rule.host ?? '')
              }}
              onTogglePause={() =>
                save(
                  { action: schedule.paused ? 'resume' : 'pause', id: rule.id, version: rule.version },
                  rule.host ?? ''
                )
              }
              onArchive={() => save({ action: 'archive', id: rule.id, version: rule.version }, rule.host ?? '')}
            />
          )
        }

        return (
          <div
            className="task-row recurring-rule"
            key={key(rule)}
            data-paused={schedule.paused || undefined}
          >
            <button
              type="button"
              className="task-card"
              onClick={() => {
                setDraft(rule)
                setError('')
              }}
            >
              <span className="task-copy">
                <span className="task-row__headline">
                  <RepeatIcon size={13} className="recurring-inline-card__icon" aria-hidden />
                  <b className="task-row__title">{rule.title}</b>
                  {assignedLabel && (
                    <span className="task-tag-pill">
                      <BotIcon size={10} aria-hidden />
                      {assignedLabel}
                      {safetyLabel ? ` · ${safetyLabel}` : ''}
                    </span>
                  )}
                  {needsReauth && (
                    <Badge variant="warning" data-testid="recurring-reauth-badge">
                      {l('需重新授权', 'Re-auth required')}
                    </Badge>
                  )}
                  {rule.tags.map((tag) => (
                    <span key={tag} className="task-tag-pill">
                      {tag}
                    </span>
                  ))}
                  {hosts.length > 0 && <HostLabel name={name(rule.host)} />}
                </span>
                <small className="task-next">
                  {formatRecurrenceSummary(schedule, locale)} ·{' '}
                  {offline && <strong>{l('设备未连接', 'Device offline')} · </strong>}
                  {needsReauth
                    ? taskReauthMessage(rule, locale)
                    : schedule.paused
                      ? l('已暂停', 'Paused')
                      : waitingActive
                        ? l('等待当前一期完成后继续', 'Waiting for current run to finish')
                        : l('下次 ', 'Next ') + formatTaskDate(schedule.at, locale)}
                </small>
              </span>
            </button>
            <span className="task-row__trail">
              {needsReauth ? (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busy || offline}
                  data-testid="recurring-reauth-btn"
                  onClick={() =>
                    void save({ action: 'resume', id: rule.id, version: rule.version }, rule.host)
                  }
                >
                  {l('重新授权', 'Re-authorize')}
                </Button>
              ) : (
                <>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy || offline}
                    onClick={() =>
                      void save({ action: 'runNow', id: rule.id, version: rule.version }, rule.host)
                    }
                  >
                    <PlayIcon size={12} aria-hidden />
                    {l('立即运行', 'Run now')}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy || offline}
                    onClick={() =>
                      void save(
                        {
                          action: schedule.paused ? 'resume' : 'pause',
                          id: rule.id,
                          version: rule.version
                        },
                        rule.host
                      )
                    }
                  >
                    {schedule.paused ? l('恢复', 'Resume') : l('暂停', 'Pause')}
                  </Button>
                </>
              )}
            </span>
          </div>
        )
      })}

      {archivedRules.length > 0 && (
        <div className="recurring-archived">
          <button
            type="button"
            className="recurring-history__toggle"
            aria-expanded={archivedOpen}
            onClick={() => setArchivedOpen((v) => !v)}
          >
            {archivedOpen ? <ChevronDownIcon size={14} /> : <ChevronRightIcon size={14} />}
            <span>{l('已归档规则', 'Archived schedules')}</span>
            <b>{archivedRules.length}</b>
          </button>
          {archivedOpen &&
            archivedRules.map((archRule) => {
              const referenced = rows.some(
                (t) => t.id !== archRule.id && (t.parent === archRule.id || t.depends.includes(archRule.id))
              )
              return (
                <div className="task-row recurring-rule" key={key(archRule)} data-paused="true">
                  <div className="task-card">
                    <span className="task-copy">
                      <span className="task-row__headline">
                        <RepeatIcon size={13} className="recurring-inline-card__icon" aria-hidden />
                        <b className="task-row__title">{archRule.title}</b>
                      </span>
                      <small className="task-next">
                        {formatRecurrenceSummary(archRule.schedule, locale)} · {l('已归档', 'Archived')}
                      </small>
                    </span>
                  </div>
                  <span className="task-row__trail">
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={busy}
                      onClick={() =>
                        void save({ action: 'restore', id: archRule.id, version: archRule.version }, archRule.host)
                      }
                    >
                      {l('恢复', 'Restore')}
                    </Button>
                    {!referenced && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => setDeleteTarget(archRule)}
                      >
                        {l('永久删除', 'Delete')}
                      </Button>
                    )}
                  </span>
                </div>
              )
            })}
        </div>
      )}

      {deleteTarget && (
        <ConfirmDialog
          title={l('永久删除循环规则', 'Delete recurring rule permanently')}
          confirmLabel={l('永久删除', 'Delete')}
          onClose={() => setDeleteTarget(null)}
          onConfirm={() => {
            const target = deleteTarget
            setDeleteTarget(null)
            void save({ action: 'delete', id: target.id, version: target.version }, target.host)
          }}
        >
          {l(
            `永久删除后不可恢复，确认删除已归档规则「${deleteTarget.title}」？（不会删除已生成的历史待办或对话）`,
            `Permanently delete archived rule "${deleteTarget.title}"? Previously generated tasks and chats will remain.`
          )}
        </ConfirmDialog>
      )}

      <div className="task-bar recurring-history">
        <button
          type="button"
          className="recurring-history__toggle"
          aria-expanded={historyOpen}
          onClick={() => setHistoryOpen((v) => !v)}
        >
          {historyOpen ? <ChevronDownIcon size={14} /> : <ChevronRightIcon size={14} />}
          <TaskListIcon size={16} aria-hidden />
          <span>{l('生成记录', 'Generated items')}</span>
          <b>{visible.length}</b>
        </button>
        {historyOpen && (
          <div className="recurring-filter">
            <Select
              ariaLabel={l('筛选生成记录', 'Filter generated items')}
              value={filter}
              onValueChange={(value) => {
                setFilter(value)
                setLimit(30)
              }}
              options={[
                { value: 'all', label: l('全部记录', 'All items') },
                { value: 'open', label: l('未完成', 'Open') + ' · ' + openRuns.length },
                ...rules.map((t) => ({
                  value: key(t),
                  label: (hosts.length > 0 && t.host ? `${name(t.host)} · ` : '') + t.title
                }))
              ]}
            />
          </div>
        )}
      </div>

      {historyOpen && (
        <>
          {loaded && !visible.length && (
            <EmptyState
              compact
              title={
                filter === 'open'
                  ? l('暂无未完成的生成事项', 'No open generated items')
                  : l('暂无生成记录', 'No generated items yet')
              }
              actions={filter !== 'all' ? <Button onClick={() => setFilter('all')}>{l('全部记录', 'All items')}</Button> : undefined}
            />
          )}
          {visible.slice(0, limit).map((run) => (
            <TaskRow
              task={run}
              key={(run.host ?? '') + ':' + run.id}
              onSelect={view}
              owner={run.archived ? l('已归档', 'Archived') : undefined}
            >
              <small className="task-meta">
                {hosts.length > 0 && <HostLabel name={name(run.host)} />}
                {formatTaskDate(run.created, locale)}
              </small>
            </TaskRow>
          ))}
          {visible.length > limit && <Button onClick={() => setLimit(limit + 30)}>{l('加载更多', 'Load more')}</Button>}
        </>
      )}
    </div>
  )
}
