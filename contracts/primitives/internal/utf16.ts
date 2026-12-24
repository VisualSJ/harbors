export const MAX_SESSION_TITLE_LENGTH = 120
export const MAX_DELEGATE_PROMPT_LENGTH = 16_000

/**
 * Slice a string to at most `maxUnits` UTF-16 code units without leaving a
 * trailing lone high surrogate (`0xD800..0xDBFF`).
 */
export function sliceUtf16Safe(text: string, maxUnits: number): string {
  if (maxUnits <= 0 || text.length === 0) return ''
  if (text.length <= maxUnits) return text
  let end = maxUnits
  const last = text.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1
  }
  return text.slice(0, end)
}

/**
 * Truncate `text` to at most `maxUnits` UTF-16 code units, appending `ellipsis`
 * when truncated while keeping UTF-16 surrogate pairs intact.
 */
export function truncateUtf16Safe(text: string, maxUnits: number, ellipsis = '…'): string {
  if (maxUnits <= 0 || text.length === 0) return ''
  if (text.length <= maxUnits) return text
  if (!ellipsis || maxUnits <= ellipsis.length) {
    return sliceUtf16Safe(text, maxUnits)
  }
  const head = sliceUtf16Safe(text, maxUnits - ellipsis.length).trimEnd()
  return head ? head + ellipsis : sliceUtf16Safe(text, maxUnits)
}
