import { StringDecoder } from 'node:string_decoder'

export interface LineParser {
  push(chunk: string | Buffer): void
  flush(): void
  reset(): void
}

export function createLineParser(
  onJson: (value: unknown, rawLine: string) => void,
  onNonJson?: (rawLine: string) => void
): LineParser {
  const decoder = new StringDecoder('utf8')
  // A single thread/resume line may span thousands of pipe reads.
  const parts: string[] = []
  const takeLine = (tail: string): string => {
    if (!parts.length) return tail
    parts.push(tail)
    const line = parts.join('')
    parts.length = 0
    return line
  }

  const processLine = (raw: string): void => {
    const trimmed = raw.trim()
    if (trimmed.length === 0) {
      return
    }
    try {
      const parsed: unknown = JSON.parse(trimmed)
      onJson(parsed, trimmed)
    } catch {
      onNonJson?.(trimmed)
    }
  }

  return {
    push(chunk: string | Buffer): void {
      if (!chunk.length) return
      // Decoded text cannot continue an incomplete byte sequence from a prior Buffer.
      const text = typeof chunk === 'string' ? decoder.end() + chunk : decoder.write(chunk)
      let start = 0
      for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n', start)) {
        processLine(takeLine(text.slice(start, end)))
        start = end + 1
      }
      if (start < text.length) parts.push(text.slice(start))
    },
    flush(): void {
      processLine(takeLine(decoder.end()))
    },
    reset(): void {
      decoder.end()
      parts.length = 0
    }
  }
}
