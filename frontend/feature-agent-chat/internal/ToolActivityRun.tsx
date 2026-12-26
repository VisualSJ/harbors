import { extractPrimaryToolCallFile, type ResourceLineRange } from '@harbor/contracts'
import { useContext, useRef, useState } from 'react'
import { useT, type TranslatorFn } from '../../design-system/index.js'
import { ResourceContext, usePreviewController } from '../../markdown-renderer/index.js'
import type { AgentToolCallModel } from '../../state-agents/index.js'
import { ChevronIcon } from './chat-helpers.js'
import { formatLiveWholeSeconds, useLiveElapsedMs } from './live-elapsed.js'

export interface ToolActivityRunProps {
  readonly tools: readonly AgentToolCallModel[]
  readonly autoExpandFailed?: boolean
}

export interface ToolStepRowProps {
  readonly tool: AgentToolCallModel
  readonly inWorkBlock?: boolean
  readonly open?: boolean
  readonly onToggle?: () => void
}

type ToolCategory = 'command' | 'read' | 'edit' | 'search' | 'generic'

interface ToolDescriptor {
  readonly category: ToolCategory
  readonly verb: string
  readonly target: string
  readonly commandText?: string
  readonly fileTarget?: {
    readonly path: string
    readonly lineRange?: ResourceLineRange
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function pickString(record: Record<string, unknown> | null, keys: readonly string[]): string | undefined {
  if (!record) return undefined
  for (const key of keys) {
    const val = record[key]
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim()
    }
  }
  return undefined
}

function compactPath(rawPath: string, cwd?: string): string {
  const normalized = rawPath.replace(/\\/g, '/')
  const root = cwd?.replace(/\\/g, '/').replace(/\/$/, '')
  if (root && normalized.startsWith(root + '/')) return normalized.slice(root.length + 1)
  if (!/^(?:\/|[A-Za-z]:\/|\.\.\/)/.test(normalized)) return normalized
  const parts = normalized.split('/').filter(Boolean)
  if (parts.length <= 2) return normalized
  return `…/${parts[parts.length - 2]}/${parts[parts.length - 1]}`
}

function compactLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function formatInputPayload(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

export function formatDuration(durationMs?: number): string | null {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) return null
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`
  const secs = durationMs / 1000
  if (secs < 60) return `${secs.toFixed(1)}s`
  const mins = Math.floor(secs / 60)
  const rem = Math.round(secs % 60)
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`
}

function isUnknownToolIdentifier(raw: string): boolean {
  const clean = raw.trim()
  return !clean || /^(unknown|undefined|null)$/i.test(clean)
}

function truncateTarget(text: string, max = 80): string {
  const clean = compactLine(text)
  return clean.length <= max ? clean : `${clean.slice(0, max - 1).trimEnd()}…`
}

function describeToolCall(tool: AgentToolCallModel, t: TranslatorFn): ToolDescriptor {
  const input = asRecord(tool.input)
  const rawToolName = tool.toolName.trim()
  const unknownName = isUnknownToolIdentifier(rawToolName)
  const fallbackToolLabel = t('tool.verbUsed') === '调用' ? '工具任务' : 'tool task'
  const displayToolName = unknownName ? fallbackToolLabel : rawToolName
  // Titles can include arbitrary paths and shell text. Match identifiers only.
  const identifier = (tool.toolKind ?? rawToolName).trim().toLowerCase()
  const name = identifier.replace(/^mcp__[a-z0-9_-]+__/, '')
  const cmd = pickString(input, ['command', 'cmd', 'script', 'commandLine', 'command_line'])
  const fileTitle = !unknownName ? /^File\s+(.+)$/i.exec(rawToolName)?.[1] : undefined
  const extractedFile = extractPrimaryToolCallFile(tool.toolName, tool.toolKind, tool.input)
  const path =
    extractedFile?.path ??
    pickString(input, ['path', 'Path', 'file_path', 'filePath', 'target_file', 'targetFile', 'target', 'filename']) ??
    fileTitle
  const target = path
    ? compactPath(path, extractedFile?.cwd ?? pickString(input, ['cwd', 'workdir']))
    : displayToolName
  const fileTarget = extractedFile
    ? { path: extractedFile.path, ...(extractedFile.lineRange ? { lineRange: extractedFile.lineRange } : {}) }
    : undefined
  if (
    /^(bash|bash\.exec|shell|shell_command|run_?command|exec|execute|exec_command|command_execution|terminal)$/.test(
      name
    ) ||
    (!tool.toolKind && cmd)
  ) {
    const commandText = cmd ?? (typeof tool.input === 'string' ? tool.input.trim() : undefined)
    return {
      category: 'command',
      verb: t('tool.verbRan'),
      target: commandText ? compactLine(commandText) : displayToolName,
      commandText
    }
  }
  if (/^(read|read_?file|fs\.read|view_file|view_file_outline|view_code_item)$/.test(name)) {
    return { category: 'read', verb: t('tool.verbRead'), target, ...(fileTarget ? { fileTarget } : {}) }
  }
  if (
    /^(write|write_?file|edit|multi_?edit|edit_?file|replace|replace_in_file|patch|apply_patch|file_change|notebook_edit)$/.test(
      name
    )
  ) {
    return {
      category: 'edit',
      verb: name.startsWith('write') ? t('tool.verbWrote') : t('tool.verbEdited'),
      target,
      ...(fileTarget ? { fileTarget } : {})
    }
  }
  if (/^(grep|search|web_?search|glob|find|search_files)$/.test(name)) {
    const query = pickString(input, ['pattern', 'query', 'glob', 'q', 'regex', 'path'])
    return {
      category: 'search',
      verb: t('tool.verbSearched'),
      target: query ? compactLine(query) : displayToolName
    }
  }
  if (fileTitle) {
    return {
      category: 'generic',
      verb: t('tool.verbUsed'),
      target: 'File ' + target,
      ...(fileTarget ? { fileTarget } : {})
    }
  }

  const fallbackTarget = pickString(input, [
    'toolSummary',
    'description',
    'Role',
    'role',
    'TypeName',
    'subagent_type',
    'ToolName',
    'tool_name',
    'title',
    'task',
    'action',
    'path',
    'file_path',
    'command',
    'query',
    'url',
    'name'
  ])
  return {
    category: 'generic',
    verb: t('tool.verbUsed'),
    target: fallbackTarget
      ? unknownName
        ? truncateTarget(fallbackTarget)
        : `${displayToolName} · ${truncateTarget(fallbackTarget)}`
      : displayToolName
  }
}

function summarizeRunBreakdown(tools: readonly AgentToolCallModel[], t: TranslatorFn): string {
  const counts: Record<ToolCategory, number> = {
    read: 0,
    search: 0,
    edit: 0,
    command: 0,
    generic: 0
  }

  for (const tool of tools) {
    counts[describeToolCall(tool, t).category] += 1
  }

  const parts: string[] = []
  if (counts.read > 0) {
    parts.push(
      t(counts.read === 1 ? 'tool.countReadSingular' : 'tool.countReadPlural', {
        count: counts.read
      })
    )
  }
  if (counts.search > 0) {
    parts.push(
      t(counts.search === 1 ? 'tool.countSearchSingular' : 'tool.countSearchPlural', {
        count: counts.search
      })
    )
  }
  if (counts.edit > 0) {
    parts.push(
      t(counts.edit === 1 ? 'tool.countEditSingular' : 'tool.countEditPlural', {
        count: counts.edit
      })
    )
  }
  if (counts.command > 0) {
    parts.push(
      t(counts.command === 1 ? 'tool.countCommandSingular' : 'tool.countCommandPlural', {
        count: counts.command
      })
    )
  }
  if (counts.generic > 0) {
    parts.push(
      t(counts.generic === 1 ? 'tool.countGenericSingular' : 'tool.countGenericPlural', {
        count: counts.generic
      })
    )
  }
  return parts.join(', ')
}

function computeTotalDurationMs(tools: readonly AgentToolCallModel[]): number | undefined {
  let first = Infinity
  let last = -Infinity
  for (const tool of tools) {
    if (tool.status === 'running') return undefined
    first = Math.min(first, tool.startedAtMs)
    const end =
      tool.finishedAtMs ??
      (tool.durationMs === undefined ? undefined : tool.startedAtMs + tool.durationMs)
    if (end === undefined) return undefined
    last = Math.max(last, end)
  }
  return Math.max(0, last - first)
}

function CategoryIcon({ category }: { readonly category: ToolCategory }) {
  switch (category) {
    case 'command':
      return (
        <svg
          className="hb-chat-tool__icon"
          width="13"
          height="13"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="m3.5 4.5 3.5 3.5-3.5 3.5" />
          <path d="M8.5 11.5h4" />
        </svg>
      )
    case 'read':
      return (
        <svg
          className="hb-chat-tool__icon"
          width="13"
          height="13"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.45"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M4 2.5h5.25L12.5 5.75V13a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.5a1 1 0 0 1 1-1Z" />
          <path d="M9 2.5v3.5h3.5" />
        </svg>
      )
    case 'edit':
      return (
        <svg
          className="hb-chat-tool__icon"
          width="13"
          height="13"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.45"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M11.2 2.8a1.55 1.55 0 0 1 2.2 2.2L6.2 12.2 3 13l.8-3.2 7.4-7Z" />
        </svg>
      )
    case 'search':
      return (
        <svg
          className="hb-chat-tool__icon"
          width="13"
          height="13"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="7.25" cy="7.25" r="4.25" />
          <path d="m10.5 10.5 2.75 2.75" />
        </svg>
      )
    case 'generic':
    default:
      return (
        <svg
          className="hb-chat-tool__icon"
          width="13"
          height="13"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.45"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M10.4 3.1a3.2 3.2 0 0 0-4.1 4.1L2.9 10.6a1.4 1.4 0 1 0 2 2l3.4-3.4a3.2 3.2 0 0 0 4.1-4.1l-1.8 1.8-1.5-1.5 1.3-2.3Z" />
        </svg>
      )
  }
}

export function StatusGlyph({ status }: { readonly status: AgentToolCallModel['status'] }) {
  const t = useT()
  if (status === 'interrupted') return <span>{t('tool.statusInterrupted')}</span>
  if (status === 'running') {
    const runningLabel = t('tool.statusRunning')
    return <span className="hb-chat-tool__spinner" title={runningLabel} aria-label={runningLabel} />
  }
  if (status === 'failed') {
    return (
      <svg
        className="hb-chat-tool__glyph hb-chat-tool__glyph--failed"
        width="12"
        height="12"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        aria-label={t('tool.statusFailed')}
      >
        <path d="m4.5 4.5 7 7M11.5 4.5l-7 7" />
      </svg>
    )
  }
  return (
    <svg
      className="hb-chat-tool__glyph hb-chat-tool__glyph--ok"
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-label={t('tool.statusCompleted')}
    >
      <path d="M3.5 8.5 6.5 11.5 12.5 4.5" />
    </svg>
  )
}

export function ToolStepRow({
  tool,
  inWorkBlock = false,
  open: controlledOpen,
  onToggle
}: ToolStepRowProps) {
  const t = useT()
  const reader = useContext(ResourceContext)
  const preview = usePreviewController()
  const readerRef = useRef(reader)
  readerRef.current = reader
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const isRunning = tool.status === 'running'
  const liveElapsedMs = useLiveElapsedMs(isRunning, tool.startedAtMs)

  const open = controlledOpen ?? uncontrolledOpen
  const handleToggle = () => {
    if (onToggle) {
      onToggle()
      return
    }
    setUncontrolledOpen((prev) => !prev)
  }

  const descriptor = describeToolCall(tool, t)
  const canPreviewTarget = Boolean(descriptor.fileTarget && reader && preview)
  const openTargetPreview = () => {
    if (!descriptor.fileTarget || !preview || !readerRef.current) return
    preview.openPreview({
      source: 'resource',
      path: descriptor.fileTarget.path,
      lineRange: descriptor.fileTarget.lineRange,
      reader: readerRef.current,
      getReader: () => readerRef.current
    })
  }
  const settledDurationMs =
    tool.durationMs ??
    (tool.finishedAtMs !== undefined
      ? Math.max(0, tool.finishedAtMs - tool.startedAtMs)
      : !isRunning && liveElapsedMs > 0
        ? liveElapsedMs
        : undefined)
  const durationLabel = formatDuration(settledDurationMs)
  const runningLabel =
    liveElapsedMs >= 1000
      ? t('tool.runningDuration', { duration: formatLiveWholeSeconds(liveElapsedMs) })
      : t('tool.runningEllipsis')
  const inputLabel = descriptor.commandText ? t('tool.inputCommand') : t('tool.inputLabel')
  const title =
    isUnknownToolIdentifier(tool.toolName) || tool.toolName === descriptor.target
      ? descriptor.target
      : [tool.toolName, descriptor.target].join(' · ')
  const inputText = descriptor.commandText ?? formatInputPayload(tool.input)

  return (
    <div className={`hb-chat-tool${inWorkBlock ? ' hb-chat-tool--in-workblock' : ''}`}>
      <v-button
        type="button"
        className={`hb-chat-row hb-chat-tool__trigger${open ? ' hb-chat-row--open' : ''}${
          tool.status === 'failed' ? ' hb-chat-tool__trigger--failed' : ''
        }`}
        aria-expanded={String(open)}
        onClick={handleToggle}
      >
        <ChevronIcon open={open} />
        <CategoryIcon category={descriptor.category} />
        <span className="hb-chat-tool__verb">{descriptor.verb}</span>
        <span className="hb-chat-tool__target" title={title}>
          {canPreviewTarget ? (
            <span
              role="link"
              tabIndex={0}
              className="hb-chat-tool__target-link"
              onClick={(event) => {
                event.stopPropagation()
                event.preventDefault()
                openTargetPreview()
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.stopPropagation()
                  event.preventDefault()
                  openTargetPreview()
                }
              }}
            >
              {descriptor.target}
            </span>
          ) : (
            descriptor.target
          )}
        </span>
        <span className="hb-chat-tool__meta hb-tabular">
          {isRunning ? (
            <span className="hb-chat-tool__running-text">{runningLabel}</span>
          ) : durationLabel ? (
            <span className="hb-chat-tool__duration">{durationLabel}</span>
          ) : null}
          <StatusGlyph status={tool.status} />
        </span>
      </v-button>

      {open ? (
        <div className="hb-chat-tool__details">
          {!isUnknownToolIdentifier(tool.toolName) &&
          tool.toolName !== descriptor.target &&
          !descriptor.commandText ? (
            <pre className="hb-chat-tool__pre">{tool.toolName}</pre>
          ) : null}
          {inputText ? (
            <div className="hb-chat-tool__section">
              <div className="hb-chat-tool__section-label">{inputLabel}</div>
              <pre className="hb-chat-tool__pre">{inputText}</pre>
            </div>
          ) : null}
          {tool.outputSummary ? (
            <div className="hb-chat-tool__section">
              <div className="hb-chat-tool__section-label">{t('tool.outputLabel')}</div>
              <pre className="hb-chat-tool__pre hb-chat-tool__pre--output">{tool.outputSummary}</pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

export function ToolActivityRun({ tools, autoExpandFailed = true }: ToolActivityRunProps) {
  const t = useT()
  const hasRunningTool = tools.some((tool) => tool.status === 'running')
  const hasFailedTool = tools.some((tool) => tool.status === 'failed')
  const hasInterruptedTool = tools.some((tool) => tool.status === 'interrupted')
  const [manualOpen, setManualOpen] = useState<boolean | null>(null)

  if (tools.length === 0) return null

  if (tools.length === 1) {
    return (
      <div className="hb-chat-activity">
        <ToolStepRow tool={tools[0]!} />
      </div>
    )
  }

  const expanded = manualOpen ?? (hasRunningTool || (autoExpandFailed && hasFailedTool))
  const totalDuration = formatDuration(computeTotalDurationMs(tools))
  const breakdown = summarizeRunBreakdown(tools, t)

  return (
    <div className="hb-chat-activity hb-chat-activity--group">
      <v-button
        type="button"
        className={`hb-chat-row hb-chat-activity__summary${expanded ? ' hb-chat-row--open' : ''}`}
        aria-expanded={String(expanded)}
        onClick={() => setManualOpen(!expanded)}
      >
        <ChevronIcon open={expanded} />
        <span className="hb-chat-activity__lead hb-tabular">
          {t('tool.stepsCount', { count: tools.length })}
          {totalDuration ? ` · ${totalDuration}` : ''}
        </span>
        {breakdown ? <span className="hb-chat-activity__breakdown">{breakdown}</span> : null}
        <span className="hb-chat-tool__meta">
          {hasRunningTool ? (
            <StatusGlyph status="running" />
          ) : hasFailedTool ? (
            <StatusGlyph status="failed" />
          ) : hasInterruptedTool ? (
            <StatusGlyph status="interrupted" />
          ) : (
            <StatusGlyph status="completed" />
          )}
        </span>
      </v-button>

      {expanded ? (
        <div className="hb-chat-activity__list">
          {tools.map((tool) => (
            <ToolStepRow key={tool.toolCallId} tool={tool} />
          ))}
        </div>
      ) : null}
    </div>
  )
}
