// Deliberately limited to documentation syntax. Preserve line numbers for CI errors.
function prose(source) {
  let fence
  return source.replace(/\r\n?/g, '\n').split('\n').map(line => {
    const content = line.replace(/^(?: {0,3}> ?)+/, '')
    if (fence) {
      if (fence.test(content)) fence = undefined
      return ''
    }
    const marker = content.match(/^\s*(?:[-+*]\s+|\d+\.\s+)?(`{3,}|~{3,})/)?.[1]
    if (marker) fence = new RegExp(`^\\s*${marker[0]}{${marker.length},}\\s*$`)
    return marker || /^(?: {4}|\t)/.test(content) ? '' : line
  }).join('\n').replace(/<!--[\s\S]*?(?:-->|$)|<(pre|code)\b[^>]*>[\s\S]*?<\/\1>/gi,
    block => block.replace(/[^\n]/g, ' ')).split('\n')
}

// Preserve the text of inline code in heading IDs, but never follow links in code.
const inlineCode = /(?<![`\\])(`+)(?!`)(.+?)(?<!`)\1(?!`)/g

function headingId(title) {
  return title.replace(/\s+#+\s*$/, '').trim()
    .replace(inlineCode, '$2').replace(/<[^>]+>/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/&(?:amp|lt|gt|quot|apos);/g, '').replace(/__(.+?)__/g, '$1')
    .toLowerCase().replace(/[^\p{L}\p{M}\p{N}_ -]/gu, '').replaceAll(' ', '-')
}

function destination(text) {
  // Angle-bracket paths can contain spaces. Bare URLs can have balanced parentheses.
  const value = text.trimStart()
  let depth = 0
  for (let i = 0; i < value.length; i++) {
    const c = value[i]
    if (c === '\\') { i++; continue }
    if (value[0] === '<' && c !== '>') continue
    if (c === '(') depth++
    if (c === ')' && depth > 0) { depth--; continue }
    if (c === ')' || /\s/.test(c) || (value[0] === '<' && c === '>')) {
      const angled = value[0] === '<'
      const tail = value.slice(angled ? i + 1 : i)
      if (!/^(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/.test(tail)) return
      return value.slice(angled ? 1 : 0, i).replace(/\\([\\()[\]<>])/g, '$1')
    }
  }
}

const key = label => label.trim().replace(/\s+/g, ' ').toLowerCase()

function markdownLinks(text, definitions, add) {
  const stack = []
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') { i++; continue }
    if (text[i] === '[') stack.push(i)
    if (text[i] !== ']' || !stack.length) continue
    const start = stack.pop()
    const label = text.slice(start + 1, i)
    let url
    if (text[i + 1] === '(') {
      url = destination(text.slice(i + 2))
    } else {
      const reference = text.slice(i + 1).match(/^\[([^\]]*)\]/)
      url = definitions.get(key(reference?.[1] || label))
      if (url && reference) i += reference[0].length
    }
    if (url !== undefined) add(url, text[start - 1] === '!', label)
  }
}

export function parseMarkdown(source) {
  const lines = prose(source)
  const definitions = new Map()
  const anchors = new Set()
  const links = []
  const visible = lines.map(line => line.replace(inlineCode, ' '))
  for (const [i, line] of lines.entries()) {
    const def = line.match(/^ {0,3}\[([^\]]+)\]:\s*(?:<([^>]+)>|(\S+))/)
    if (def) {
      definitions.set(key(def[1]), def[2] ?? def[3])
      visible[i] = ''
      continue
    }
    const title = line.match(/^ {0,3}#{1,6}\s+(.+)/)?.[1] ??
      (/^ {0,3}(?:=+|-+)\s*$/.test(lines[i + 1]) ? line.trim() : '')
    if (title) {
      const base = headingId(title)
      let id = base
      for (let n = 1; anchors.has(id); n++) id = `${base}-${n}`
      anchors.add(id)
    }
  }
  for (const [i, line] of visible.entries()) {
    const add = (url, image, label) => links.push({ url, image, label, line: i + 1 })
    markdownLinks(line, definitions, add)
    for (const tag of line.matchAll(/<(img|a)\b([^>]*)>/gi)) {
      for (const attr of tag[2].matchAll(/\s(href|src|id|name)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
        const value = attr[2] ?? attr[3] ?? attr[4]
        const name = attr[1].toLowerCase()
        if (name === 'id' || name === 'name') anchors.add(value)
        else add(value, name === 'src')
      }
    }
  }
  return { lines, anchors, links }
}
