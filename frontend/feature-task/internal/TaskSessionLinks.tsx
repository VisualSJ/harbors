import { useMemo, useState, type ReactNode } from 'react'
import {
  ArrowUpIcon,
  BotIcon,
  ChatIcon,
  CheckIcon,
  CloseIcon,
  LinkIcon,
  PlusIcon,
  Popover,
  SearchIcon,
  StatusDot,
  TerminalIcon,
  Tooltip,
  useI18n
} from '../../design-system/index.js'
import {
  mirrorStateLabel,
  type ResolvedLinkedSession,
  type TaskLinkedSessionOption
} from './task-view.js'

function kindIcon(kind: TaskLinkedSessionOption['kind']) {
  if (kind === 'bot') return <BotIcon size={12} aria-hidden />
  if (kind === 'terminal') return <TerminalIcon size={12} aria-hidden />
  return <ChatIcon size={12} aria-hidden />
}

function kindLabel(kind: TaskLinkedSessionOption['kind'], locale: 'zh' | 'en') {
  if (kind === 'bot') return 'Bot'
  if (kind === 'worker') return 'Worker'
  if (kind === 'terminal') return locale === 'zh' ? '终端' : 'Terminal'
  return locale === 'zh' ? '项目对话' : 'Project'
}

export function TaskSessionLinkPopover({
  sessions,
  linkedIds,
  disabled,
  trigger,
  tooltip,
  onToggle
}: {
  sessions: readonly TaskLinkedSessionOption[]
  linkedIds: readonly string[]
  disabled?: boolean
  trigger: ReactNode
  tooltip?: string
  onToggle: (sessionId: string, linked: boolean) => void
}) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const linkedSet = useMemo(() => new Set(linkedIds), [linkedIds])

  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase()
    if (!term) return sessions
    return sessions.filter((s) => {
      const hay = [s.title, s.scopeName, kindLabel(s.kind, 'zh'), kindLabel(s.kind, 'en'), s.kind]
        .join(' ')
        .toLowerCase()
      return hay.includes(term)
    })
  }, [sessions, query])

  if (disabled) return <>{trigger}</>

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) setQuery('')
      }}
      className="task-session-popover"
      tooltip={tooltip}
      trigger={trigger}
    >
      <div className="task-session-picker">
        <div className="task-session-picker__search">
          <SearchIcon size={13} aria-hidden />
          <input
            type="search"
            aria-label={l('搜索会话、项目或 Bot', 'Search sessions, projects or Bots')}
            placeholder={l('搜索会话、项目或 Bot…', 'Search sessions, projects, Bots…')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <div
          className="task-session-picker__list"
          role="listbox"
          aria-multiselectable="true"
          aria-label={l('可关联的会话', 'Available sessions')}
        >
          {filtered.length === 0 ? (
            <div className="task-session-picker__empty">
              {sessions.length === 0
                ? l('当前主机暂无可关联的已有会话', 'No existing sessions on this host')
                : l('没有匹配的会话', 'No matching sessions')}
            </div>
          ) : (
            filtered.map((s) => {
              const checked = linkedSet.has(s.id)
              const isLiveTerminal = s.kind === 'terminal' && (s.mirror.state === 'running' || s.mirror.state === 'idle')
              const tone =
                s.mirror.state === 'waiting_approval'
                  ? 'warning'
                  : s.mirror.state === 'error'
                    ? 'error'
                    : s.mirror.state === 'waiting_input'
                      ? 'waiting'
                      : s.mirror.state === 'running' && !isLiveTerminal
                        ? 'running'
                        : isLiveTerminal || s.mirror.state === 'exited'
                          ? 'muted'
                          : 'idle'
              const statusText = isLiveTerminal
                ? l('终端', 'Terminal')
                : mirrorStateLabel(s.mirror.state, locale)
              return (
                <button
                  type="button"
                  role="option"
                  aria-selected={checked}
                  key={s.id}
                  className="task-session-picker__item"
                  data-checked={checked || undefined}
                  onClick={() => onToggle(s.id, !checked)}
                >
                  <span className="task-session-picker__check" data-checked={checked || undefined} aria-hidden>
                    {checked && <CheckIcon size={10} strokeWidth={3} />}
                  </span>
                  <span className="task-session-picker__main">
                    <span className="task-session-picker__row1">
                      <StatusDot tone={tone} pulse={tone === 'running' || tone === 'warning'} />
                      <span className="task-session-picker__title">{s.title}</span>
                    </span>
                    <span className="task-session-picker__meta">
                      {kindIcon(s.kind)}
                      <span>
                        {[s.scopeName || kindLabel(s.kind, locale), statusText].filter(Boolean).join(' · ')}
                      </span>
                    </span>
                  </span>
                </button>
              )
            })
          )}
        </div>
        <p className="task-session-picker__hint">
          {l('单向活书签：不会向会话发消息，解绑不删原会话', 'One-way bookmark: never sends messages or deletes sessions')}
        </p>
      </div>
    </Popover>
  )
}

export function TaskLinkedSessionsList({
  items,
  sessions,
  linkedIds,
  editable,
  busy,
  onOpenSession,
  onSendToSession,
  onLink,
  onUnlink
}: {
  items: readonly ResolvedLinkedSession[]
  sessions: readonly TaskLinkedSessionOption[]
  linkedIds: readonly string[]
  editable?: boolean
  busy?: boolean
  onOpenSession?: (sessionId: string) => void
  onSendToSession?: (sessionId: string) => void
  onLink?: (sessionId: string) => void
  onUnlink?: (sessionId: string) => void
}) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)

  if (items.length === 0) return null

  return (
    <section className="task-session-list" aria-label={l('已关联会话', 'Linked sessions')}>
      <div className="task-session-list__head">
        <span className="task-session-list__title">
          <LinkIcon size={12} aria-hidden />
          <span>{l('关联会话', 'Linked sessions')}</span>
          <b>{items.length}</b>
        </span>
        {editable && onLink && onUnlink && (
          <TaskSessionLinkPopover
            sessions={sessions}
            linkedIds={linkedIds}
            disabled={busy}
            tooltip={l('关联或管理会话', 'Link or manage sessions')}
            onToggle={(sid, next) => {
              if (next) onLink(sid)
              else onUnlink(sid)
            }}
            trigger={
              <button type="button" className="task-session-list__add" disabled={busy}>
                <PlusIcon size={12} aria-hidden />
                <span>{l('关联会话', 'Link session')}</span>
              </button>
            }
          />
        )}
      </div>

      <div className="task-session-list__rows">
        {items.map((item) => {
          const displayHead =
            item.scopeName && item.title && item.scopeName !== item.title
              ? `${item.scopeName} · ${item.title}`
              : item.scopeName || item.title
          return (
            <div key={item.id} className="task-session-item" data-heat={item.heat}>
              <button
                type="button"
                className="task-session-item__main"
                data-task-target={'session:' + item.id}
                disabled={!onOpenSession}
                onClick={() => onOpenSession?.(item.id)}
              >
                <span className="task-session-item__top">
                  <StatusDot tone={item.tone} pulse={item.pulse} />
                  <span className="task-session-item__kind" aria-hidden>
                    {kindIcon(item.kind)}
                  </span>
                  <span className="task-session-item__name" title={displayHead}>
                    {displayHead}
                  </span>
                  <span className="task-session-item__state" data-heat={item.heat}>
                    {item.stateText}
                  </span>
                </span>
                {item.mirror.preview && (
                  <span className="task-session-item__preview" title={item.mirror.preview}>
                    {item.mirror.preview}
                  </span>
                )}
              </button>
              {editable && onSendToSession && item.kind !== 'terminal' && !item.isRemoteOffline && (
                <Tooltip content={l('发送任务内容到该会话', 'Send task details to this session')}>
                  <button
                    type="button"
                    className="task-session-item__send"
                    disabled={busy}
                    aria-label={l('发送任务内容到 ', 'Send task to ') + displayHead}
                    onClick={() => onSendToSession(item.id)}
                  >
                    <ArrowUpIcon size={12} />
                  </button>
                </Tooltip>
              )}
              {editable && onUnlink && (
                <Tooltip content={l('解除关联（不删除原会话）', 'Unlink (keeps original session)')}>
                  <button
                    type="button"
                    className="task-session-item__unlink"
                    disabled={busy}
                    aria-label={l('解除关联 ', 'Unlink ') + displayHead}
                    onClick={() => onUnlink(item.id)}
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
