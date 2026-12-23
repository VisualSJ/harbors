import type { AgentComposerCommand } from '@harbor/contracts'
import type { TranslatorFn } from '../../design-system/index.js'
import type { AgentTurnModel } from '../../state-agents/index.js'

export interface ChatQuoteItem {
  readonly id: string
  readonly text: string
  readonly lang?: string
  readonly source?: 'assistant' | 'user' | 'side'
}

export interface ParsedPromptQuote {
  readonly text: string
  readonly lang?: string
}

export interface ParsedUserPromptDisplay {
  readonly hasSideContext: boolean
  readonly sideContextText?: string
  readonly quotes: readonly ParsedPromptQuote[]
  readonly body: string
}

export interface SideChatSlashMatch {
  readonly command: 'btw' | 'side'
  readonly question: string
}

export interface SelectionQuoteDraft {
  readonly text: string
  readonly lang?: string
  readonly messageId?: string
  readonly source: 'assistant' | 'user' | 'side'
  readonly rect: {
    readonly top: number
    readonly left: number
    readonly right: number
    readonly bottom: number
    readonly width: number
    readonly height: number
  }
}

const SIDE_CONTEXT_START = '[Harbors Side Chat Context]'
const SIDE_CONTEXT_END = '[/Harbors Side Chat Context]'
const QUOTE_HEADER_EN = '> Replying to earlier excerpt:'
const QUOTE_HEADER_ZH = '> 引用上文：'
const QUOTE_HEADER_RE = /^>\s*(?:Replying to earlier excerpt:|引用上文：)\s*$/

let quoteSeq = 0
export function createQuoteItem(input: Omit<ChatQuoteItem, 'id'>): ChatQuoteItem {
  quoteSeq += 1
  return {
    id: `q_${quoteSeq}`,
    text: input.text.trim(),
    ...(input.lang ? { lang: input.lang } : {}),
    ...(input.source ? { source: input.source } : {})
  }
}

function chooseCodeFence(text: string): string {
  const matches = text.match(/`{3,}/g)
  if (!matches) return '```'
  const longest = matches.reduce((max, item) => Math.max(max, item.length), 3)
  return '`'.repeat(longest + 1)
}

function formatSingleQuoteBlock(quote: Pick<ChatQuoteItem, 'text' | 'lang'>): string {
  const trimmed = quote.text.replace(/\r\n/g, '\n').trim()
  if (!trimmed) return ''
  const rawBody = quote.lang
    ? (() => {
        const fence = chooseCodeFence(trimmed)
        return `${fence}${quote.lang}\n${trimmed}\n${fence}`
      })()
    : trimmed
  const quotedLines = rawBody
    .split('\n')
    .map((line) => (line.length > 0 ? `> ${line}` : '>'))
    .join('\n')
  return `${QUOTE_HEADER_EN}\n${quotedLines}`
}

export function formatPromptWithQuotes(
  userText: string,
  quotes: readonly Pick<ChatQuoteItem, 'text' | 'lang'>[] = [],
  sideContextSummary?: string
): string {
  const sections: string[] = []
  const trimmedContext = sideContextSummary?.trim()
  if (trimmedContext) {
    sections.push(`${SIDE_CONTEXT_START}\n${trimmedContext}\n${SIDE_CONTEXT_END}`)
  }
  for (const quote of quotes) {
    const block = formatSingleQuoteBlock(quote)
    if (block) sections.push(block)
  }
  const trimmedUser = userText.trim()
  if (trimmedUser) {
    sections.push(trimmedUser)
  }
  return sections.join('\n\n')
}

function unwrapFencedCode(body: string): ParsedPromptQuote {
  const match = body.match(/^(`{3,})([a-zA-Z0-9_+#.-]*)\n([\s\S]*?)\n\1$/)
  if (match) {
    const lang = match[2]?.trim() || undefined
    return {
      text: match[3] ?? '',
      ...(lang ? { lang } : {})
    }
  }
  return { text: body }
}

export function parseUserPromptDisplay(rawPrompt: string): ParsedUserPromptDisplay {
  let remaining = rawPrompt.replace(/\r\n/g, '\n')
  let hasSideContext = false
  let sideContextText: string | undefined

  if (remaining.startsWith(`${SIDE_CONTEXT_START}\n`)) {
    const endIdx = remaining.indexOf(`\n${SIDE_CONTEXT_END}`)
    if (endIdx !== -1) {
      hasSideContext = true
      sideContextText = remaining.slice(SIDE_CONTEXT_START.length + 1, endIdx).trim()
      remaining = remaining.slice(endIdx + SIDE_CONTEXT_END.length + 1).replace(/^\n+/, '')
    }
  }

  const quotes: ParsedPromptQuote[] = []
  const lines = remaining.split('\n')
  let idx = 0

  while (idx < lines.length) {
    while (idx < lines.length && lines[idx]!.trim() === '') idx += 1
    if (idx >= lines.length || !QUOTE_HEADER_RE.test(lines[idx]!)) break
    idx += 1
    const bodyLines: string[] = []
    while (idx < lines.length && /^>/.test(lines[idx]!)) {
      const line = lines[idx]!
      if (QUOTE_HEADER_RE.test(line)) break
      bodyLines.push(line.replace(/^>\s?/, ''))
      idx += 1
    }
    const content = bodyLines.join('\n').trim()
    if (content) {
      quotes.push(unwrapFencedCode(content))
    }
  }

  if (quotes.length === 0 && !hasSideContext) {
    return { hasSideContext: false, quotes: [], body: rawPrompt }
  }

  const body = lines.slice(idx).join('\n').trim()
  return {
    hasSideContext,
    ...(sideContextText ? { sideContextText } : {}),
    quotes,
    body
  }
}

export function buildSideContextSummary(
  turns: readonly AgentTurnModel[],
  options?: { readonly maxTurns?: number; readonly maxChars?: number }
): string | undefined {
  const maxTurns = options?.maxTurns ?? 4
  const maxChars = options?.maxChars ?? 3000
  const recent = turns.slice(-maxTurns)
  const snippets: string[] = []

  for (const turn of recent) {
    const parsedPrompt = parseUserPromptDisplay(turn.userPrompt || '')
    const userPart = parsedPrompt.body.trim()
    const assistantPart = turn.messages
      .filter((m) => m.role === 'assistant')
      .map((m) => m.text.trim())
      .filter(Boolean)
      .join('\n')
      .trim()
    if (!userPart && !assistantPart) continue
    const turnLines: string[] = []
    if (userPart) {
      turnLines.push(`User: ${truncateExcerpt(userPart, 450)}`)
    }
    if (assistantPart) {
      turnLines.push(`Assistant: ${truncateExcerpt(assistantPart, 700)}`)
    }
    snippets.push(turnLines.join('\n'))
  }

  if (snippets.length === 0) return undefined
  const joined = snippets.join('\n---\n')
  if (joined.length <= maxChars) return joined
  return `${joined.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`
}

export function truncateExcerpt(text: string, maxLength = 500): string {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  if (normalized.length <= maxLength) return normalized
  return `${normalized.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`
}

export function extractMessageExcerpt(
  text: string,
  maxLength = 500
): { readonly text: string; readonly lang?: string } | null {
  const trimmed = text.replace(/\r\n/g, '\n').trim()
  if (!trimmed) return null
  const singleFence = trimmed.match(/^(`{3,})([a-zA-Z0-9_+#.-]*)\n([\s\S]*?)\n\1$/)
  if (singleFence) {
    const lang = singleFence[2]?.trim() || undefined
    return {
      text: truncateExcerpt(singleFence[3] ?? '', maxLength),
      ...(lang ? { lang } : {})
    }
  }
  return { text: truncateExcerpt(trimmed, maxLength) }
}

export function parseSideChatCommand(draft: string): SideChatSlashMatch | null {
  const match = draft.match(/^\s*\/(btw|side)(?:\s+([\s\S]*))?$/i)
  if (!match) return null
  const command = match[1]!.toLowerCase() as 'btw' | 'side'
  return {
    command,
    question: (match[2] ?? '').trim()
  }
}

export function buildBuiltinSideChatCommands(t: TranslatorFn): readonly AgentComposerCommand[] {
  return [
    {
      name: 'btw',
      trigger: '/',
      description: t('chat.sideChatCommandBtwDesc'),
      argumentHint: t('chat.sideChatArgHint'),
      source: 'protocol',
      kind: 'command'
    },
    {
      name: 'side',
      trigger: '/',
      description: t('chat.sideChatCommandSideDesc'),
      argumentHint: t('chat.sideChatArgHint'),
      source: 'protocol',
      kind: 'command'
    }
  ]
}

function stripQuotePreviewMarkdown(raw: string): string {
  return raw
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(^|\s)[#>-]+\s+/g, '$1')
}

export function formatQuoteChipPreview(quote: Pick<ChatQuoteItem, 'text' | 'lang'>): string {
  const source = quote.lang ? quote.text : stripQuotePreviewMarkdown(quote.text)
  const singleLine = source.replace(/\s+/g, ' ').trim()
  if (singleLine.length <= 72) return singleLine
  return `${singleLine.slice(0, 71).trimEnd()}…`
}

function toElement(node: Node | null): Element | null {
  if (!node) return null
  return node.nodeType === 1 ? (node as Element) : node.parentElement
}

function detectCodeLanguageFromNode(node: Node | null): string | undefined {
  const el = toElement(node)
  if (!el) return undefined
  const codeEl = el.closest('pre code, code')
  if (codeEl) {
    const cls = codeEl.className || ''
    const match = cls.match(/language-([a-zA-Z0-9_+#.-]+)/)
    if (match?.[1]) return match[1]
  }
  const block = el.closest('.hb-md__codeblock')
  if (block) {
    const attrLang = block.getAttribute('data-code-lang')?.trim()
    if (attrLang) return attrLang
    const labelLang = block.querySelector('.hb-md__codeblock-lang')?.textContent?.trim()
    if (labelLang && labelLang.toLowerCase() !== 'text') return labelLang
    return 'text'
  }
  if (el.closest('pre')) return 'text'
  return undefined
}

const EXCLUDED_SELECTION_SELECTOR =
  'textarea, input, button, [role="dialog"], .hb-approval-card, .hb-chat__selection-bar, .hb-chat__reply-meta, .hb-chat__user-actions'

export function extractSelectionQuote(
  container: HTMLElement | null,
  selection: Selection | null,
  isSideChat = false
): SelectionQuoteDraft | null {
  if (!container || !selection || selection.isCollapsed || selection.rangeCount === 0) return null
  const range = selection.getRangeAt(0)
  const startEl = toElement(range.startContainer)
  const endEl = toElement(range.endContainer)
  if (!startEl || !endEl) return null
  if (!container.contains(startEl) || !container.contains(endEl)) return null
  if (startEl.closest(EXCLUDED_SELECTION_SELECTOR) || endEl.closest(EXCLUDED_SELECTION_SELECTOR)) {
    return null
  }
  const inMessage =
    Boolean(startEl.closest('.hb-chat__prose, .hb-chat__user-bubble')) &&
    Boolean(endEl.closest('.hb-chat__prose, .hb-chat__user-bubble'))
  if (!inMessage) return null

  const text = selection.toString().trim()
  if (!text) return null

  const rect = range.getBoundingClientRect()
  const lang =
    detectCodeLanguageFromNode(range.commonAncestorContainer) ??
    detectCodeLanguageFromNode(range.startContainer)
  const source: 'assistant' | 'user' | 'side' = isSideChat
    ? 'side'
    : startEl.closest('.hb-chat__user-bubble')
      ? 'user'
      : 'assistant'
  const messageId =
    startEl.closest('[data-message-id]')?.getAttribute('data-message-id')?.trim() ||
    startEl.closest('[data-turn-id]')?.getAttribute('data-turn-id')?.trim() ||
    undefined

  return {
    text,
    ...(lang ? { lang } : {}),
    ...(messageId ? { messageId } : {}),
    source,
    rect: {
      top: rect.top,
      left: rect.left,
      right: rect.right,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height
    }
  }
}

export { QUOTE_HEADER_EN, QUOTE_HEADER_ZH, SIDE_CONTEXT_START, SIDE_CONTEXT_END }
