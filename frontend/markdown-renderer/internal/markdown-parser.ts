import {
  bareResource,
  inlineDestination,
  isProjectRelativeResourcePath,
  parseResourceRef
} from '@harbor/contracts'
export type MarkdownInline =
  | { readonly type: 'text'; readonly value: string }
  | { readonly type: 'code'; readonly value: string }
  | { readonly type: 'strong'; readonly children: readonly MarkdownInline[] }
  | { readonly type: 'em'; readonly children: readonly MarkdownInline[] }
  | { readonly type: 'strike'; readonly children: readonly MarkdownInline[] }
  | { readonly type: 'link'; readonly label: readonly MarkdownInline[]; readonly href: string }
  | { readonly type: 'image'; readonly alt: string; readonly src: string }

export type TableAlignment = 'left' | 'center' | 'right' | null

export type MarkdownBlock =
  | { readonly type: 'heading'; readonly level: 1 | 2 | 3 | 4; readonly inlines: readonly MarkdownInline[] }
  | { readonly type: 'paragraph'; readonly inlines: readonly MarkdownInline[] }
  | { readonly type: 'code'; readonly language: string; readonly content: string }
  | { readonly type: 'list'; readonly ordered: boolean; readonly start: number; readonly items: readonly (readonly MarkdownInline[])[] }
  | { readonly type: 'blockquote'; readonly blocks: readonly MarkdownBlock[] }
  | {
      readonly type: 'table'
      readonly headers: readonly (readonly MarkdownInline[])[]
      readonly alignments: readonly TableAlignment[]
      readonly rows: readonly (readonly (readonly MarkdownInline[])[])[]
    }
  | { readonly type: 'hr' }

const relativePath = /^(?!(?:[a-z][\w+.-]*:|\/|#))(?:[^<>\\\n]+?\.[a-z0-9]{1,10}|(?:[^<>\\\n]+\/)?(?:README|LICENSE|Dockerfile|Makefile))(?:[?#].*)?$/i
const SAFE_LINK_RE = /^(?:https?:\/\/|mailto:|file:\/\/\/|\/(?!\/))/i
const EXTERNAL_HTTP_URL_RE = /^https?:\/\//i
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon);base64,/i
const SAFE_BLOB_IMAGE_RE = /^blob:(?:https?:\/\/|null\/)[^\s<>"]+$/i
const SAFE_LOCAL_IMAGE_ENDPOINT_RE = /^\/api\/local-image(?:[?#].*)?$/i
const SAFE_IMAGE_SRC_RE =
  /^(?:https?:\/\/|file:\/\/\/|\/(?!\/)|blob:(?:https?:\/\/|null\/)|data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon);base64,)/i
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|avif|ico|svg)(?:[?#].*)?$/i

export function isExternalHttpUrl(href: string): boolean {
  return EXTERNAL_HTTP_URL_RE.test(href.trim())
}

export function extractExternalImageDomain(href: string): string {
  const trimmed = href.trim()
  try {
    const parsed = new URL(trimmed)
    return parsed.host || parsed.hostname || trimmed
  } catch {
    return trimmed
  }
}

export function isAutoRenderableImageSrc(src: string): boolean {
  const trimmed = parseResourceRef(src).path
  if (!trimmed || trimmed.startsWith('//') || EXTERNAL_HTTP_URL_RE.test(trimmed)) {
    return false
  }
  if (SAFE_DATA_IMAGE_RE.test(trimmed)) return true
  if (SAFE_BLOB_IMAGE_RE.test(trimmed)) return true
  if (SAFE_LOCAL_IMAGE_ENDPOINT_RE.test(trimmed)) return true
  if (/^file:\/\/\//i.test(trimmed)) return true
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return true
  if ((relativePath.test(trimmed) || isProjectRelativeResourcePath(trimmed)) && isImageHref(trimmed)) return true
  return false
}

export function isImageHref(href: string): boolean {
  const trimmed = parseResourceRef(href).path
  if (SAFE_DATA_IMAGE_RE.test(trimmed)) {
    return true
  }
  if (SAFE_BLOB_IMAGE_RE.test(trimmed) || SAFE_LOCAL_IMAGE_ENDPOINT_RE.test(trimmed)) {
    return true
  }
  return IMAGE_EXT_RE.test(trimmed)
}

export function extractLocalFilePath(href: string): string | null {
  const trimmed = parseResourceRef(href).path
  if (SAFE_LOCAL_IMAGE_ENDPOINT_RE.test(trimmed)) {
    return null
  }
  if (/^file:\/\//i.test(trimmed)) {
    let raw = trimmed.replace(/^file:\/\//i, '')
    if (/^localhost\//i.test(raw)) {
      raw = raw.slice('localhost'.length)
    }
    const clean = parseResourceRef(raw.split(/[?#]/, 1)[0] ?? '').path
    if (!clean.startsWith('/')) return null
    try {
      return decodeURIComponent(clean)
    } catch {
      return clean
    }
  }
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    const clean = parseResourceRef(trimmed.split(/[?#]/, 1)[0] ?? '').path
    try {
      return decodeURIComponent(clean)
    } catch {
      return clean
    }
  }
  if (relativePath.test(trimmed) || isProjectRelativeResourcePath(trimmed)) {
    const clean = parseResourceRef(trimmed.split(/[?#]/)[0]!).path
    try { return decodeURIComponent(clean) } catch { return clean }
  }
  return null
}

function flattenInlineText(nodes: readonly MarkdownInline[]): string {
  return nodes
    .map((n) => {
      switch (n.type) {
        case 'text':
        case 'code':
          return n.value
        case 'strong':
        case 'em':
        case 'strike':
          return flattenInlineText(n.children)
        case 'link':
          return flattenInlineText(n.label)
        case 'image':
          return n.alt
      }
    })
    .join('')
}

export interface PreviewableImageRef {
  readonly src: string
  readonly alt: string
}

export function collectPreviewableImages(
  inlines: readonly MarkdownInline[]
): readonly PreviewableImageRef[] {
  const results: PreviewableImageRef[] = []
  const seen = new Set<string>()

  const pushUnique = (src: string, alt: string): void => {
    if (seen.has(src)) return
    seen.add(src)
    results.push({ src, alt })
  }

  const walk = (nodes: readonly MarkdownInline[]): void => {
    for (const node of nodes) {
      if (node.type === 'image') {
        if (isAutoRenderableImageSrc(node.src)) {
          pushUnique(node.src, node.alt)
        }
      } else if (node.type === 'link') {
        if (isAutoRenderableImageSrc(node.href) && isImageHref(node.href)) {
          pushUnique(node.href, flattenInlineText(node.label) || node.href)
        }
        walk(node.label)
      } else if (node.type === 'strong' || node.type === 'em' || node.type === 'strike') {
        walk(node.children)
      }
    }
  }

  walk(inlines)
  return results
}
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/
const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})([^\n]*)$/
const HR_RE = /^\s{0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/
const BLOCKQUOTE_RE = /^\s{0,3}>\s?(.*)$/
const UL_ITEM_RE = /^\s{0,3}[-*+]\s+(.*)$/
const OL_ITEM_RE = /^\s{0,3}(\d+)\.\s+(.*)$/
const TABLE_SEP_CELL_RE = /^:?-{3,}:?$/

function pushText(nodes: MarkdownInline[], value: string): void {
  if (!value) return
  const prev = nodes[nodes.length - 1]
  if (prev && prev.type === 'text') {
    nodes[nodes.length - 1] = { type: 'text', value: prev.value + value }
  } else {
    nodes.push({ type: 'text', value })
  }
}

function findClosingDelimiter(input: string, start: number, delimiter: string): number {
  let i = start
  while (i < input.length) {
    if (input[i] === '\\' && i + 1 < input.length) {
      i += 2
      continue
    }
    if (input[i] === '`') {
      const tickEnd = input.indexOf('`', i + 1)
      if (tickEnd !== -1) {
        i = tickEnd + 1
        continue
      }
    }
    if (input.startsWith(delimiter, i)) {
      if (delimiter === '*' && input[i + 1] === '*') {
        // Skip bold marker when searching for single italic '*'
        i += 2
        continue
      }
      if (i > start && input[i - 1] !== ' ') {
        return i
      }
    }
    i += 1
  }
  return -1
}

export function parseInlineMarkdown(input: string): readonly MarkdownInline[] {
  const nodes: MarkdownInline[] = []
  let i = 0

  while (i < input.length) {
    const ch = input[i]!

    // Escaped punctuation
    if (ch === '\\' && i + 1 < input.length && /[\\`*_{}[\]()#+\-.!~|]/.test(input[i + 1]!)) {
      pushText(nodes, input[i + 1]!)
      i += 2
      continue
    }

    // Inline code (`code` or ``code``)
    if (ch === '`') {
      let tickLen = 1
      while (i + tickLen < input.length && input[i + tickLen] === '`') {
        tickLen += 1
      }
      const fence = '`'.repeat(tickLen)
      const closeIdx = input.indexOf(fence, i + tickLen)
      if (closeIdx !== -1) {
        let codeValue = input.slice(i + tickLen, closeIdx)
        if (tickLen > 1 && codeValue.startsWith(' ') && codeValue.endsWith(' ') && codeValue.trim().length > 0) {
          codeValue = codeValue.slice(1, -1)
        }
        nodes.push({ type: 'code', value: codeValue })
        i = closeIdx + tickLen
        continue
      }
    }

    // Strikethrough ~~text~~
    if (ch === '~' && input[i + 1] === '~' && input[i + 2] !== ' ') {
      const closeIdx = findClosingDelimiter(input, i + 2, '~~')
      if (closeIdx !== -1) {
        nodes.push({
          type: 'strike',
          children: parseInlineMarkdown(input.slice(i + 2, closeIdx))
        })
        i = closeIdx + 2
        continue
      }
    }

    // Bold **text**
    if (ch === '*' && input[i + 1] === '*' && input[i + 2] !== ' ') {
      const closeIdx = findClosingDelimiter(input, i + 2, '**')
      if (closeIdx !== -1) {
        nodes.push({
          type: 'strong',
          children: parseInlineMarkdown(input.slice(i + 2, closeIdx))
        })
        i = closeIdx + 2
        continue
      }
    }

    // Italic *text*
    if (ch === '*' && input[i + 1] !== '*' && input[i + 1] !== ' ') {
      const closeIdx = findClosingDelimiter(input, i + 1, '*')
      if (closeIdx !== -1) {
        nodes.push({
          type: 'em',
          children: parseInlineMarkdown(input.slice(i + 1, closeIdx))
        })
        i = closeIdx + 1
        continue
      }
    }

    // Safe image ![alt](src)
    if (ch === '!' && input[i + 1] === '[') {
      const closeBracket = input.indexOf(']', i + 2)
      if (closeBracket !== -1 && input[closeBracket + 1] === '(') {
        const destination = inlineDestination(input, closeBracket + 2)
        if (destination) {
          const closeParen = destination.end
          const rawAlt = input.slice(i + 2, closeBracket).trim()
          const rawSrc = destination.value
          if (SAFE_IMAGE_SRC_RE.test(rawSrc) || (relativePath.test(rawSrc) && isImageHref(rawSrc))) {
            nodes.push({
              type: 'image',
              alt: rawAlt || rawSrc.split('/').pop() || 'image',
              src: rawSrc
            })
            i = closeParen + 1
            continue
          }
        }
      }
    }

    // Safe link [label](url)
    if (ch === '[') {
      const closeBracket = input.indexOf(']', i + 1)
      if (closeBracket !== -1 && input[closeBracket + 1] === '(') {
        const destination = inlineDestination(input, closeBracket + 2)
        if (destination) {
          const closeParen = destination.end
          const rawLabel = input.slice(i + 1, closeBracket)
          const rawHref = destination.value
          const baseHref = parseResourceRef(rawHref).path
          if (
            rawLabel.length > 0 &&
            (SAFE_LINK_RE.test(baseHref) ||
              relativePath.test(baseHref) ||
              isProjectRelativeResourcePath(baseHref))
          ) {
            nodes.push({
              type: 'link',
              label: bareResource(rawLabel, 0) === rawLabel
                ? [{ type: 'text', value: rawLabel }]
                : parseInlineMarkdown(rawLabel),
              href: rawHref
            })
            i = closeParen + 1
            continue
          }
        }
      }
    }

    {
      const ref = bareResource(input, i)
      if (ref) {
        nodes.push({type:'link',href:ref,label:[{type:'text',value:ref}]})
        i += ref.length
        continue
      }
    }
    pushText(nodes, ch)
    i += 1
  }

  return nodes
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) {
    trimmed = trimmed.slice(0, -1)
  }

  const cells: string[] = []
  let current = ''
  let inCode = false

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|'
      i += 1
      continue
    }
    if (ch === '`') {
      inCode = !inCode
      current += ch
      continue
    }
    if (ch === '|' && !inCode) {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  cells.push(current.trim())
  return cells
}

function parseTableSeparator(line: string): TableAlignment[] | null {
  if (!line.includes('|') && !line.includes('-')) return null
  const cells = splitTableRow(line)
  if (cells.length === 0) return null

  const alignments: TableAlignment[] = []
  for (const cell of cells) {
    const compact = cell.replace(/\s+/g, '')
    if (!TABLE_SEP_CELL_RE.test(compact)) return null
    const left = compact.startsWith(':')
    const right = compact.endsWith(':')
    if (left && right) alignments.push('center')
    else if (right) alignments.push('right')
    else if (left) alignments.push('left')
    else alignments.push(null)
  }
  return alignments
}

function isTableStart(lines: readonly string[], index: number): boolean {
  if (index + 1 >= lines.length) return false
  const headerLine = lines[index]!
  const sepLine = lines[index + 1]!
  if (!headerLine.includes('|')) return false
  const sep = parseTableSeparator(sepLine)
  if (!sep) return false
  const headers = splitTableRow(headerLine)
  return headers.length > 0 && headers.length === sep.length
}

function isBlockStart(lines: readonly string[], index: number): boolean {
  const line = lines[index]!
  if (line.trim() === '') return true
  if (FENCE_OPEN_RE.test(line)) return true
  if (HEADING_RE.test(line)) return true
  if (HR_RE.test(line)) return true
  if (BLOCKQUOTE_RE.test(line)) return true
  if (UL_ITEM_RE.test(line)) return true
  if (OL_ITEM_RE.test(line)) return true
  if (isTableStart(lines, index)) return true
  return false
}

export function parseMarkdownBlocks(markdown: string): readonly MarkdownBlock[] {
  const normalized = markdown.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  const blocks: MarkdownBlock[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]!

    // Blank lines
    if (line.trim() === '') {
      i += 1
      continue
    }

    // Fenced code block
    const fenceMatch = FENCE_OPEN_RE.exec(line)
    if (fenceMatch) {
      const fenceChars = fenceMatch[1]!
      const fenceChar = fenceChars[0]!
      const fenceLen = fenceChars.length
      const language = (fenceMatch[2] ?? '').trim().split(/\s+/)[0] ?? ''
      const codeLines: string[] = []
      i += 1

      while (i < lines.length) {
        const candidate = lines[i]!
        const trimmed = candidate.trim()
        if (
          trimmed.length >= fenceLen &&
          trimmed[0] === fenceChar &&
          new RegExp(`^${fenceChar}{${fenceLen},}$`).test(trimmed)
        ) {
          i += 1
          break
        }
        codeLines.push(candidate)
        i += 1
      }

      blocks.push({
        type: 'code',
        language,
        content: codeLines.join('\n')
      })
      continue
    }

    // Heading
    const headingMatch = HEADING_RE.exec(line)
    if (headingMatch) {
      const rawLevel = headingMatch[1]!.length
      const level = (rawLevel > 4 ? 4 : rawLevel) as 1 | 2 | 3 | 4
      blocks.push({
        type: 'heading',
        level,
        inlines: parseInlineMarkdown(headingMatch[2] ?? '')
      })
      i += 1
      continue
    }

    // Horizontal rule
    if (HR_RE.test(line)) {
      blocks.push({ type: 'hr' })
      i += 1
      continue
    }

    // GFM Table
    if (isTableStart(lines, i)) {
      const rawHeaders = splitTableRow(lines[i]!)
      const alignments = parseTableSeparator(lines[i + 1]!)!
      const headers = rawHeaders.map((cell) => parseInlineMarkdown(cell))
      const rows: (readonly MarkdownInline[])[][] = []
      i += 2

      while (i < lines.length) {
        const rowLine = lines[i]!
        if (rowLine.trim() === '' || !rowLine.includes('|')) break
        const rawCells = splitTableRow(rowLine)
        const normalizedRow: (readonly MarkdownInline[])[] = []
        for (let col = 0; col < headers.length; col += 1) {
          normalizedRow.push(parseInlineMarkdown(rawCells[col] ?? ''))
        }
        rows.push(normalizedRow)
        i += 1
      }

      blocks.push({
        type: 'table',
        headers,
        alignments,
        rows
      })
      continue
    }

    // Blockquote
    if (BLOCKQUOTE_RE.test(line)) {
      const quoteLines: string[] = []
      while (i < lines.length) {
        const qMatch = BLOCKQUOTE_RE.exec(lines[i]!)
        if (!qMatch) break
        quoteLines.push(qMatch[1] ?? '')
        i += 1
      }
      blocks.push({
        type: 'blockquote',
        blocks: parseMarkdownBlocks(quoteLines.join('\n'))
      })
      continue
    }

    // Unordered list
    if (UL_ITEM_RE.test(line)) {
      const rawItems: string[] = []
      while (i < lines.length) {
        const itemMatch = UL_ITEM_RE.exec(lines[i]!)
        if (itemMatch) {
          rawItems.push(itemMatch[1] ?? '')
          i += 1
        } else if (
          rawItems.length > 0 &&
          /^\s{2,}\S/.test(lines[i]!) &&
          !OL_ITEM_RE.test(lines[i]!)
        ) {
          rawItems[rawItems.length - 1] += ' ' + lines[i]!.trim()
          i += 1
        } else {
          break
        }
      }
      blocks.push({
        type: 'list',
        ordered: false,
        start: 1,
        items: rawItems.map((item) => parseInlineMarkdown(item))
      })
      continue
    }

    // Ordered list
    const olFirstMatch = OL_ITEM_RE.exec(line)
    if (olFirstMatch) {
      const start = Number.parseInt(olFirstMatch[1]!, 10) || 1
      const rawItems: string[] = []
      while (i < lines.length) {
        const itemMatch = OL_ITEM_RE.exec(lines[i]!)
        if (itemMatch) {
          rawItems.push(itemMatch[2] ?? '')
          i += 1
        } else if (
          rawItems.length > 0 &&
          /^\s{2,}\S/.test(lines[i]!) &&
          !UL_ITEM_RE.test(lines[i]!)
        ) {
          rawItems[rawItems.length - 1] += ' ' + lines[i]!.trim()
          i += 1
        } else {
          break
        }
      }
      blocks.push({
        type: 'list',
        ordered: true,
        start,
        items: rawItems.map((item) => parseInlineMarkdown(item))
      })
      continue
    }

    // Paragraph
    const paraLines: string[] = [line]
    i += 1
    while (i < lines.length && !isBlockStart(lines, i)) {
      paraLines.push(lines[i]!)
      i += 1
    }
    blocks.push({
      type: 'paragraph',
      inlines: parseInlineMarkdown(paraLines.join('\n'))
    })
  }

  return blocks
}
