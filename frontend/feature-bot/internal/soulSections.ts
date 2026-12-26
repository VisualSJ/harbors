// Only split the starter layout. Keep custom documents and ambiguous headings intact.
export function soulSections(source: string) {
  const headings = [...source.matchAll(/^##[ \t]+(.+?)\s*$/gm)]
  if (headings.length !== 2 || /^(?: {0,3})(?:~~~|```)/m.test(source)) return
  const [role, style] = headings
  if (!role?.[1] || !style?.[1]) return
  if (!/^(?:角色与职责|Role (?:&|and) Responsibilities)$/i.test(role[1].trim()) ||
      !/^(?:工作方式|Working Style)$/i.test(style[1].trim())) return
  const roleStart = source.indexOf('\n', role.index) + 1
  const styleStart = source.indexOf('\n', style.index) + 1
  if (!roleStart || !styleStart || !source.slice(roleStart, style.index).trim()) return
  const title = source.slice(0, role.index).trim()
  if (title && !/^# [^\r\n]+$/.test(title)) return
  function section(offset: number, end: number) {
    const body = source.slice(offset, end).trimEnd()
    return {
      body,
      read: (draft: string) => draft.slice(offset, draft.length - (source.length - offset - body.length)),
      replace: (next: string) => source.slice(0, offset) + next + source.slice(offset + body.length)
    }
  }
  return { role: section(roleStart, style.index), style: section(styleStart, source.length) }
}
