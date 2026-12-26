import { useMemo, useState, type ReactNode } from 'react'
import {
  ArrowUpIcon,
  CheckIcon,
  CloseIcon,
  LinkIcon,
  PlusIcon,
  ActionSurface,
  ScopeIcon,
  SearchIcon,
  SessionKindIcon,
  StatusIcon,
  TerminalIcon,
  Tooltip,
  useI18n
} from '../../design-system/index.js'
import {
  mirrorStateLabel,
  type ResolvedLinkedSession,
  type TaskLinkedSessionOption
} from './task-view.js'

export interface TaskSessionCreateTarget {
  readonly id: string
  readonly name: string
  readonly icon?: string | null
  readonly seed?: string
}

function stripInlineMarkdown(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(^|\s)[#>-]+\s+/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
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
    <ActionSurface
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
          <v-input
            type="search"
            aria-label={l('搜索会话、项目或 Bot', 'Search sessions, projects or Bots')}
            placeholder={l('搜索会话、项目或 Bot…', 'Search sessions, projects, Bots…')}
            value={query}
            oninput={(e) => setQuery(e.detail.value)}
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
              const isDormant = Boolean(s.dormant || (s.mirror.state as string) === 'dormant')
              const tone =
                s.mirror.state === 'waiting_approval' || s.mirror.state === 'waiting_input'
                  ? 'warning'
                  : s.mirror.state === 'error'
                    ? 'error'
                    : s.mirror.state === 'running' && !isLiveTerminal
                      ? 'running'
                      : isLiveTerminal || s.mirror.state === 'exited' || isDormant
                        ? 'muted'
                        : 'idle'
              const statusText = isLiveTerminal
                ? l('终端', 'Terminal')
                : mirrorStateLabel(s.mirror.state, locale)
              return (
                <v-button
                  type="button"
                  role="option"
                  aria-selected={String(checked)}
                  key={s.id}
                  className="task-session-picker__item"
                  data-checked={checked ? 'true' : undefined}
                  onClick={() => onToggle(s.id, !checked)}
                >
                  <span className="task-session-picker__check" data-checked={checked || undefined} aria-hidden>
                    {checked && <CheckIcon size={10} strokeWidth={3} />}
                  </span>
                  <span className="task-session-picker__main">
                    <span className="task-session-picker__row1">
                      <StatusIcon tone={tone} pulse={tone === 'running' || tone === 'warning'} title={statusText}>
                        <SessionKindIcon kind={s.kind} size={15} />
                      </StatusIcon>
                      <span className="task-session-picker__title">{s.title}</span>
                    </span>
                    <span className="task-session-picker__meta">
                      <span>
                        {[s.scopeName || kindLabel(s.kind, locale), statusText].filter(Boolean).join(' · ')}
                      </span>
                    </span>
                  </span>
                </v-button>
              )
            })
          )}
        </div>
        <p className="task-session-picker__hint">
          {l('单向活书签：不会向会话发消息，解绑不删原会话', 'One-way bookmark: never sends messages or deletes sessions')}
        </p>
      </div>
    </ActionSurface>
  )
}

export function TaskNewSessionPopover({
  bots = [],
  workspaces = [],
  disabled,
  onStart
}: {
  bots?: readonly TaskSessionCreateTarget[]
  workspaces?: readonly TaskSessionCreateTarget[]
  disabled?: boolean
  onStart: (targetType: 'bot' | 'project' | 'terminal', targetId: string) => void
}) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')

  const term = query.trim().toLowerCase()
  const filteredBots = useMemo(
    () => (term ? bots.filter((b) => b.name.toLowerCase().includes(term)) : bots),
    [bots, term]
  )
  const filteredWorkspaces = useMemo(
    () => (term ? workspaces.filter((w) => w.name.toLowerCase().includes(term)) : workspaces),
    [workspaces, term]
  )

  if (disabled || (bots.length === 0 && workspaces.length === 0)) return null
  const showSearch = bots.length + workspaces.length > 5

  return (
    <ActionSurface
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) setQuery('')
      }}
      className="task-session-popover"
      tooltip={l('新建会话并关联到当前任务', 'Create a new session linked to this task')}
      trigger={
        <v-button
          type="button"
          className="task-session-list__add task-session-list__add--primary"
          disabled={disabled}
          aria-label={l('新建会话', 'New session')}
        >
          <PlusIcon size={12} aria-hidden />
          <span>{l('新建会话', 'New session')}</span>
        </v-button>
      }
    >
      <div className="task-session-picker">
        {showSearch && (
          <div className="task-session-picker__search">
            <SearchIcon size={13} aria-hidden />
            <v-input
              type="search"
              aria-label={l('搜索 Bot 或项目', 'Search Bots or projects')}
              placeholder={l('搜索 Bot 或项目…', 'Search Bots or projects…')}
              value={query}
              oninput={(e) => setQuery(e.detail.value)}
            />
          </div>
        )}
        <div className="task-session-picker__list">
          {filteredBots.length === 0 && filteredWorkspaces.length === 0 ? (
            <div className="task-session-picker__empty">{l('没有匹配的 Bot 或项目', 'No matching Bots or projects')}</div>
          ) : (
            <>
              {filteredBots.length > 0 && (
                <div className="task-new-session__group">
                  <small className="task-new-session__group-title">Bots</small>
                  {filteredBots.map((bot) => (
                    <v-button
                      type="button"
                      key={'bot:' + bot.id}
                      className="task-new-session__item"
                      onClick={() => {
                        setOpen(false)
                        onStart('bot', bot.id)
                      }}
                    >
                      <ScopeIcon kind="bot" icon={bot.icon} seed={bot.seed ?? bot.name} size={14} />
                      <span className="task-session-picker__title">{bot.name}</span>
                      <small className="task-new-session__action">{l('新建对话', 'New chat')}</small>
                    </v-button>
                  ))}
                </div>
              )}
              {filteredWorkspaces.length > 0 && (
                <div className="task-new-session__group">
                  <small className="task-new-session__group-title">{l('项目', 'Projects')}</small>
                  {filteredWorkspaces.map((ws) => (
                    <div key={'ws:' + ws.id} className="task-new-session__ws-row">
                      <v-button
                        type="button"
                        className="task-new-session__item"
                        onClick={() => {
                          setOpen(false)
                          onStart('project', ws.id)
                        }}
                      >
                        <ScopeIcon kind="project" icon={ws.icon} seed={ws.seed ?? ws.name} size={14} />
                        <span className="task-session-picker__title">{ws.name}</span>
                        <small className="task-new-session__action">{l('新建对话', 'New chat')}</small>
                      </v-button>
                      <Tooltip content={l('在该项目新建终端', 'New terminal in this project')}>
                        <v-button
                          type="button"
                          className="task-new-session__term-btn"
                          aria-label={l('新建终端 ', 'New terminal ') + ws.name}
                          onClick={() => {
                            setOpen(false)
                            onStart('terminal', ws.id)
                          }}
                        >
                          <TerminalIcon size={12} aria-hidden />
                        </v-button>
                      </Tooltip>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
        <p className="task-session-picker__hint">
          {l('自动关联到当前任务，并将任务内容预填进新对话输入框', 'Links to this task and pre-fills task details in the chat input')}
        </p>
      </div>
    </ActionSurface>
  )
}

export function TaskLinkedSessionsList({
  items,
  sessions,
  linkedIds,
  bots = [],
  workspaces = [],
  pendingNewSession,
  editable,
  busy,
  onOpenSession,
  onCreateSession,
  onSendToSession,
  onLink,
  onUnlink
}: {
  items: readonly ResolvedLinkedSession[]
  sessions: readonly TaskLinkedSessionOption[]
  linkedIds: readonly string[]
  bots?: readonly TaskSessionCreateTarget[]
  workspaces?: readonly TaskSessionCreateTarget[]
  pendingNewSession?: {
    readonly kind: 'bot' | 'project' | 'terminal'
    readonly label: string
    readonly onClear: () => void
  } | null
  editable?: boolean
  busy?: boolean
  onOpenSession?: (sessionId: string) => void
  onCreateSession?: (targetType: 'bot' | 'project' | 'terminal', targetId: string) => void
  onSendToSession?: (sessionId: string) => void
  onLink?: (sessionId: string) => void
  onUnlink?: (sessionId: string) => void
}) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)

  const canCreateNew = Boolean(editable && onCreateSession && (bots.length > 0 || workspaces.length > 0))
  const canLinkExisting = Boolean(editable && onLink && onUnlink)
  const totalCount = items.length + (pendingNewSession ? 1 : 0)

  if (totalCount === 0 && !canCreateNew && !canLinkExisting) return null

  return (
    <section className="task-session-list" aria-label={l('关联会话', 'Linked sessions')}>
      <div className="task-session-list__head">
        <span className="task-session-list__title">
          <span>{l('关联会话', 'Linked sessions')}</span>
          {totalCount > 0 && <b>{totalCount}</b>}
        </span>
        <div className="task-session-list__actions">
          {canCreateNew && onCreateSession && (
            <TaskNewSessionPopover
              bots={bots}
              workspaces={workspaces}
              disabled={busy}
              onStart={onCreateSession}
            />
          )}
          {canLinkExisting && onLink && onUnlink && (
            <TaskSessionLinkPopover
              sessions={sessions}
              linkedIds={linkedIds}
              disabled={busy}
              tooltip={l('关联或管理已有会话', 'Link or manage existing sessions')}
              onToggle={(sid, next) => {
                if (next) onLink(sid)
                else onUnlink(sid)
              }}
              trigger={
                <v-button
                  type="button"
                  className="task-session-list__add"
                  disabled={busy}
                  aria-label={l('关联会话', 'Link session')}
                >
                  <LinkIcon size={12} aria-hidden />
                  <span>{totalCount > 0 ? l('关联已有', 'Link existing') : l('关联已有会话', 'Link existing')}</span>
                </v-button>
              }
            />
          )}
        </div>
      </div>

      {totalCount > 0 && (
        <div className="task-session-list__rows">
          {pendingNewSession && (
            <div className="task-session-item" data-pending-new="true">
              <div className="task-session-item__main">
                <span className="task-session-item__top">
                  <span className="task-session-item__kind">
                    <SessionKindIcon kind={pendingNewSession.kind} size={15} />
                  </span>
                  <span className="task-session-item__name">{pendingNewSession.label}</span>
                  <span className="task-session-item__state">
                    {pendingNewSession.kind === 'terminal'
                      ? l('保存后新建并关联终端', 'Create & link terminal on save')
                      : l('保存后新建并关联对话', 'Create & link chat on save')}
                  </span>
                </span>
              </div>
              <Tooltip content={l('取消待新建会话', 'Clear pending new session')}>
                <v-button
                  type="button"
                  className="task-session-item__unlink"
                  disabled={busy}
                  aria-label={l('取消待新建会话', 'Clear pending new session')}
                  onClick={pendingNewSession.onClear}
                >
                  <CloseIcon size={12} />
                </v-button>
              </Tooltip>
            </div>
          )}
          {items.map((item) => {
            const displayHead =
              item.scopeName && item.title && item.scopeName !== item.title
                ? `${item.scopeName} · ${item.title}`
                : item.scopeName || item.title
            const cleanPreview = item.mirror.preview ? stripInlineMarkdown(item.mirror.preview) : ''
            return (
              <div
                key={item.id}
                className="task-session-item"
                data-heat={item.heat}
                data-closed={item.isClosed || undefined}
              >
                <v-button
                  type="button"
                  className="task-session-item__main"
                  data-task-target={'session:' + item.id}
                  disabled={!onOpenSession || item.isClosed}
                  onClick={() => {
                    if (!item.isClosed) onOpenSession?.(item.id)
                  }}
                >
                  <span className="task-session-item__top">
                    <StatusIcon tone={item.tone} pulse={item.pulse} title={item.stateText}>
                      <SessionKindIcon kind={item.kind} size={15} />
                    </StatusIcon>
                    <span className="task-session-item__name" title={displayHead}>
                      {displayHead}
                    </span>
                    <span className="task-session-item__state" data-heat={item.heat}>
                      {item.stateText}
                    </span>
                  </span>
                  {cleanPreview && (
                    <span className="task-session-item__preview" title={cleanPreview}>
                      {cleanPreview}
                    </span>
                  )}
                </v-button>
                {editable && onSendToSession && item.kind !== 'terminal' && !item.isRemoteOffline && !item.isClosed && (
                  <Tooltip content={l('将当前任务标题与描述发送到该会话', 'Send task details to this session')}>
                    <v-button
                      type="button"
                      className="task-session-item__send"
                      disabled={busy}
                      aria-label={l('发送任务内容到 ', 'Send task to ') + displayHead}
                      onClick={() => onSendToSession(item.id)}
                    >
                      <ArrowUpIcon size={11} aria-hidden />
                      <span>{l('发送任务', 'Send task')}</span>
                    </v-button>
                  </Tooltip>
                )}
                {editable && onUnlink && (
                  <Tooltip content={l('解除关联（不删除原会话）', 'Unlink (keeps original session)')}>
                    <v-button
                      type="button"
                      className="task-session-item__unlink"
                      disabled={busy}
                      aria-label={l('解除关联 ', 'Unlink ') + displayHead}
                      onClick={() => onUnlink(item.id)}
                    >
                      <CloseIcon size={12} />
                    </v-button>
                  </Tooltip>
                )}
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}
