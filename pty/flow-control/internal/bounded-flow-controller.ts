export const DEFAULT_MAX_BUFFERED_BYTES = 4 * 1024 * 1024
export const DEFAULT_AUTO_RESUME_TIMEOUT_MS = 5_000

export interface FlowBackpressureEvent {
  readonly bufferedBytes: number
  readonly maxBufferedBytes: number
  readonly droppedBytes: number
  readonly droppedChunks: number
}

export interface FlowPushResult {
  readonly delivered: boolean
  readonly queued: boolean
  readonly bufferedBytes: number
  readonly droppedBytes: number
  readonly droppedChunks: number
}

export interface FlowControllerOptions<T = Uint8Array> {
  readonly onDeliver: (item: T) => void
  readonly maxBufferedBytes?: number
  readonly autoResumeTimeoutMs?: number
  readonly getByteLength?: (item: T) => number
  readonly onBackpressure?: (event: FlowBackpressureEvent) => void
  readonly onAutoResume?: () => void
}

interface QueuedEntry<T> {
  readonly item: T
  readonly bytes: number
}

function defaultByteLength(item: unknown): number {
  if (item instanceof Uint8Array) {
    return item.byteLength
  }
  return 0
}

export class BoundedFlowController<T = Uint8Array> {
  readonly maxBufferedBytes: number
  readonly autoResumeTimeoutMs: number

  private readonly onDeliver: (item: T) => void
  private readonly getByteLength: (item: T) => number
  private readonly onBackpressure?: (event: FlowBackpressureEvent) => void
  private readonly onAutoResume?: () => void

  private queue: Array<QueuedEntry<T> | undefined> = []
  private head = 0
  private _paused = false
  private _bufferedBytes = 0
  private _totalDroppedBytes = 0
  private _totalDroppedChunks = 0
  private _disposed = false
  private autoResumeTimer: ReturnType<typeof setTimeout> | null = null

  constructor(options: FlowControllerOptions<T>) {
    this.onDeliver = options.onDeliver
    this.maxBufferedBytes = Math.max(
      1,
      Math.floor(options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES)
    )
    this.autoResumeTimeoutMs = Math.max(
      1,
      Math.floor(options.autoResumeTimeoutMs ?? DEFAULT_AUTO_RESUME_TIMEOUT_MS)
    )
    this.getByteLength = options.getByteLength ?? defaultByteLength
    this.onBackpressure = options.onBackpressure
    this.onAutoResume = options.onAutoResume
  }

  get isPaused(): boolean {
    return this._paused
  }

  get bufferedBytes(): number {
    return this._bufferedBytes
  }

  get queuedCount(): number {
    return this.queue.length - this.head
  }

  get totalDroppedBytes(): number {
    return this._totalDroppedBytes
  }

  get totalDroppedChunks(): number {
    return this._totalDroppedChunks
  }

  pause(): void {
    if (this._disposed || this._paused) {
      return
    }
    this._paused = true
    this.armAutoResumeTimer()
  }

  resume(): void {
    if (this._disposed) {
      return
    }
    this.clearAutoResumeTimer()
    if (!this._paused && this.queuedCount === 0) {
      return
    }
    this._paused = false
    this.drain()
  }

  push(item: T): FlowPushResult {
    if (this._disposed) {
      return {
        delivered: false,
        queued: false,
        bufferedBytes: 0,
        droppedBytes: 0,
        droppedChunks: 0
      }
    }

    if (!this._paused && this.queuedCount === 0) {
      this.onDeliver(item)
      return {
        delivered: true,
        queued: false,
        bufferedBytes: 0,
        droppedBytes: 0,
        droppedChunks: 0
      }
    }

    const bytes = Math.max(0, this.getByteLength(item))
    let droppedBytes = 0
    let droppedChunks = 0

    // If a single chunk exceeds the entire buffer capacity, clear old queue and drop the oversized chunk
    if (bytes > this.maxBufferedBytes) {
      while (this.head < this.queue.length) {
        const entry = this.shiftEntry()
        if (entry) {
          droppedBytes += entry.bytes
          droppedChunks += 1
        }
      }
      droppedBytes += bytes
      droppedChunks += 1
      this._totalDroppedBytes += droppedBytes
      this._totalDroppedChunks += droppedChunks
      this.onBackpressure?.({
        bufferedBytes: this._bufferedBytes,
        maxBufferedBytes: this.maxBufferedBytes,
        droppedBytes,
        droppedChunks
      })
      return {
        delivered: false,
        queued: false,
        bufferedBytes: this._bufferedBytes,
        droppedBytes,
        droppedChunks
      }
    }

    while (this._bufferedBytes + bytes > this.maxBufferedBytes && this.head < this.queue.length) {
      const oldest = this.shiftEntry()
      if (oldest) {
        droppedBytes += oldest.bytes
        droppedChunks += 1
      }
    }

    this.queue.push({ item, bytes })
    this._bufferedBytes += bytes

    if (droppedChunks > 0) {
      this._totalDroppedBytes += droppedBytes
      this._totalDroppedChunks += droppedChunks
      this.onBackpressure?.({
        bufferedBytes: this._bufferedBytes,
        maxBufferedBytes: this.maxBufferedBytes,
        droppedBytes,
        droppedChunks
      })
    }

    return {
      delivered: false,
      queued: true,
      bufferedBytes: this._bufferedBytes,
      droppedBytes,
      droppedChunks
    }
  }

  clear(): void {
    this.queue = []
    this.head = 0
    this._bufferedBytes = 0
  }

  dispose(): void {
    if (this._disposed) {
      return
    }
    this._disposed = true
    this._paused = false
    this.clearAutoResumeTimer()
    this.clear()
  }

  private drain(): void {
    while (!this._paused && !this._disposed && this.head < this.queue.length) {
      const entry = this.shiftEntry()
      if (entry) {
        this.onDeliver(entry.item)
      }
    }
  }

  private shiftEntry(): QueuedEntry<T> | undefined {
    if (this.head >= this.queue.length) {
      return undefined
    }
    const entry = this.queue[this.head]
    this.queue[this.head] = undefined
    this.head += 1
    if (entry) {
      this._bufferedBytes = Math.max(0, this._bufferedBytes - entry.bytes)
    }
    if (this.head === this.queue.length) {
      this.queue = []
      this.head = 0
    } else if (this.head > 64 && this.head * 2 >= this.queue.length) {
      this.queue = this.queue.slice(this.head)
      this.head = 0
    }
    return entry
  }

  private armAutoResumeTimer(): void {
    this.clearAutoResumeTimer()
    this.autoResumeTimer = setTimeout(() => {
      this.autoResumeTimer = null
      if (!this._disposed && this._paused) {
        this.onAutoResume?.()
        this.resume()
      }
    }, this.autoResumeTimeoutMs)
    this.autoResumeTimer.unref?.()
  }

  private clearAutoResumeTimer(): void {
    if (this.autoResumeTimer !== null) {
      clearTimeout(this.autoResumeTimer)
      this.autoResumeTimer = null
    }
  }
}
