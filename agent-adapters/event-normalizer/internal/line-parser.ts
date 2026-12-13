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
  let buffer = ''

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
      buffer += typeof chunk === 'string' ? decoder.end() + chunk : decoder.write(chunk)
      let newlineIdx = buffer.indexOf('\n')
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx)
        buffer = buffer.slice(newlineIdx + 1)
        processLine(line)
        newlineIdx = buffer.indexOf('\n')
      }
    },
    flush(): void {
      buffer += decoder.end()
      if (buffer.length > 0) {
        const remaining = buffer
        buffer = ''
        processLine(remaining)
      }
    },
    reset(): void {
      decoder.end()
      buffer = ''
    }
  }
}
