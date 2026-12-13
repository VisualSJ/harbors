export interface OscCallbacks {
  readonly onTitle: (title: string) => void
  readonly onCwd: (cwd: string) => void
}

type OscState = 'normal' | 'esc' | 'osc' | 'osc_esc'

const MAX_OSC_PAYLOAD_LENGTH = 4096

function extractCwdFromOsc7(rawValue: string): string | null {
  const trimmed = rawValue.trim()
  if (trimmed.length === 0) {
    return null
  }
  if (trimmed.startsWith('file://')) {
    try {
      const parsed = new URL(trimmed)
      if (parsed.protocol === 'file:') {
        const decoded = decodeURIComponent(parsed.pathname)
        return decoded.length > 0 ? decoded : null
      }
    } catch {
      return null
    }
  }
  if (trimmed.startsWith('/')) {
    return trimmed
  }
  return null
}

export class OscScanner {
  private readonly decoder = new TextDecoder('utf-8', { fatal: false })
  private readonly callbacks: OscCallbacks
  private state: OscState = 'normal'
  private buffer = ''

  constructor(callbacks: OscCallbacks) {
    this.callbacks = callbacks
  }

  feed(chunk: Uint8Array): void {
    const text = this.decoder.decode(chunk, { stream: true })
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i]
      if (ch === undefined) {
        continue
      }
      this.step(ch)
    }
  }

  private step(ch: string): void {
    switch (this.state) {
      case 'normal': {
        if (ch === '\x1b') {
          this.state = 'esc'
        } else if (ch === '\x9d') {
          this.buffer = ''
          this.state = 'osc'
        }
        break
      }
      case 'esc': {
        if (ch === ']') {
          this.buffer = ''
          this.state = 'osc'
        } else if (ch === '\x1b') {
          this.state = 'esc'
        } else {
          this.state = 'normal'
        }
        break
      }
      case 'osc': {
        if (ch === '\x07' || ch === '\x9c') {
          this.dispatch(this.buffer)
          this.buffer = ''
          this.state = 'normal'
        } else if (ch === '\x1b') {
          this.state = 'osc_esc'
        } else {
          this.buffer += ch
          if (this.buffer.length > MAX_OSC_PAYLOAD_LENGTH) {
            this.buffer = ''
            this.state = 'normal'
          }
        }
        break
      }
      case 'osc_esc': {
        if (ch === '\\') {
          this.dispatch(this.buffer)
          this.buffer = ''
          this.state = 'normal'
        } else if (ch === ']') {
          this.buffer = ''
          this.state = 'osc'
        } else if (ch === '\x1b') {
          this.state = 'osc_esc'
        } else {
          this.buffer = ''
          this.state = 'normal'
        }
        break
      }
    }
  }

  private dispatch(payload: string): void {
    const sep = payload.indexOf(';')
    if (sep <= 0) {
      return
    }
    const code = payload.slice(0, sep)
    const value = payload.slice(sep + 1)

    if (code === '0' || code === '2') {
      this.callbacks.onTitle(value)
      return
    }

    if (code === '7') {
      const cwd = extractCwdFromOsc7(value)
      if (cwd !== null) {
        this.callbacks.onCwd(cwd)
      }
    }
  }
}
