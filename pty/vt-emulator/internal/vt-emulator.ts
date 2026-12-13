import * as xtermHeadless from '@xterm/headless'
import * as xtermSerialize from '@xterm/addon-serialize'
import type { ITerminalAddon, Terminal as HeadlessTerminal } from '@xterm/headless'
import type { SerializeAddon as XtermSerializeAddon } from '@xterm/addon-serialize'
import { OscScanner } from './osc-scanner.js'

export interface VtEmulatorOptions {
  readonly cols: number
  readonly rows: number
  readonly cwd?: string
  readonly title?: string
  readonly scrollback?: number
}

export interface VtSnapshot {
  readonly snapshotAnsi: string
  readonly seq: number
  readonly cols: number
  readonly rows: number
  readonly title: string
  readonly cwd: string
}

export interface VtEmulator {
  readonly seq: number
  readonly cols: number
  readonly rows: number
  readonly title: string
  readonly cwd: string
  write(data: Uint8Array): number
  resize(cols: number, rows: number): void
  flush(): Promise<void>
  snapshot(): Promise<VtSnapshot>
  snapshotSync(): VtSnapshot
  dispose(): void
}

type TerminalCtor = new (
  options?: ConstructorParameters<typeof HeadlessTerminal>[0]
) => HeadlessTerminal

type SerializeAddonCtor = new () => XtermSerializeAddon

function resolveTerminalCtor(): TerminalCtor {
  const mod = xtermHeadless as unknown as {
    Terminal?: TerminalCtor
    default?: { Terminal?: TerminalCtor }
  }
  const ctor = mod.Terminal ?? mod.default?.Terminal
  if (!ctor) {
    throw new Error('Failed to resolve Terminal constructor from @xterm/headless')
  }
  return ctor
}

function resolveSerializeAddonCtor(): SerializeAddonCtor {
  const mod = xtermSerialize as unknown as {
    SerializeAddon?: SerializeAddonCtor
    default?: { SerializeAddon?: SerializeAddonCtor }
  }
  const ctor = mod.SerializeAddon ?? mod.default?.SerializeAddon
  if (!ctor) {
    throw new Error('Failed to resolve SerializeAddon constructor from @xterm/addon-serialize')
  }
  return ctor
}

export function createVtEmulator(options: VtEmulatorOptions): VtEmulator {
  const Terminal = resolveTerminalCtor()
  const SerializeAddon = resolveSerializeAddonCtor()

  let cols = Math.max(1, Math.floor(options.cols))
  let rows = Math.max(1, Math.floor(options.rows))
  let seq = 0
  let title = options.title ?? ''
  let cwd = options.cwd ?? ''
  let disposed = false
  let pendingWrites = 0
  let flushWaiters: Array<() => void> = []

  const terminal = new Terminal({
    cols,
    rows,
    scrollback: Math.max(0, Math.floor(options.scrollback ?? 5000)),
    allowProposedApi: true
  })

  const serializeAddon = new SerializeAddon()
  terminal.loadAddon(serializeAddon as unknown as ITerminalAddon)

  const titleDisposable = terminal.onTitleChange((nextTitle) => {
    title = nextTitle
  })

  const oscScanner = new OscScanner({
    onTitle: (nextTitle) => {
      title = nextTitle
    },
    onCwd: (nextCwd) => {
      cwd = nextCwd
    }
  })

  const resolveFlushWaiters = (): void => {
    if (flushWaiters.length === 0) {
      return
    }
    const waiters = flushWaiters
    flushWaiters = []
    for (const resolve of waiters) {
      resolve()
    }
  }

  const flush = (): Promise<void> => {
    if (disposed || pendingWrites === 0) {
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      flushWaiters.push(resolve)
    })
  }

  const buildSnapshot = (): VtSnapshot => {
    const snapshotAnsi = disposed ? '' : serializeAddon.serialize()
    return {
      snapshotAnsi,
      seq,
      cols,
      rows,
      title,
      cwd
    }
  }

  return {
    get seq(): number {
      return seq
    },
    get cols(): number {
      return cols
    },
    get rows(): number {
      return rows
    },
    get title(): string {
      return title
    },
    get cwd(): string {
      return cwd
    },
    write(data: Uint8Array): number {
      if (disposed) {
        return seq
      }
      seq += 1
      oscScanner.feed(data)
      pendingWrites += 1
      terminal.write(data, () => {
        pendingWrites = Math.max(0, pendingWrites - 1)
        if (pendingWrites === 0) {
          resolveFlushWaiters()
        }
      })
      return seq
    },
    resize(nextCols: number, nextRows: number): void {
      if (disposed) {
        return
      }
      const safeCols = Math.max(1, Math.floor(nextCols))
      const safeRows = Math.max(1, Math.floor(nextRows))
      cols = safeCols
      rows = safeRows
      terminal.resize(safeCols, safeRows)
    },
    flush,
    async snapshot(): Promise<VtSnapshot> {
      await flush()
      return buildSnapshot()
    },
    snapshotSync(): VtSnapshot {
      return buildSnapshot()
    },
    dispose(): void {
      if (disposed) {
        return
      }
      disposed = true
      pendingWrites = 0
      resolveFlushWaiters()
      titleDisposable.dispose()
      serializeAddon.dispose()
      terminal.dispose()
    }
  }
}
