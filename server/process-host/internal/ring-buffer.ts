import type { HostedProcessChunk, HostedProcessStream } from '@harbor/contracts'

export const DEFAULT_RING_BUFFER_MAX_BYTES = 4 * 1024 * 1024

export class ProcessOutputRingBuffer {
  private readonly chunks: HostedProcessChunk[] = []
  private totalBytes = 0
  private nextSeq = 1
  private evictedThroughSeq = 0

  constructor(private readonly maxBytes = DEFAULT_RING_BUFFER_MAX_BYTES) {}

  get headSeq(): number {
    return this.evictedThroughSeq
  }

  get tailSeq(): number {
    return this.nextSeq - 1
  }

  get sizeBytes(): number {
    return this.totalBytes
  }

  push(stream: HostedProcessStream, data: Uint8Array): HostedProcessChunk {
    const copy = new Uint8Array(data.byteLength)
    copy.set(data)
    const entry: HostedProcessChunk = {
      seq: this.nextSeq++,
      stream,
      data: copy
    }
    this.chunks.push(entry)
    this.totalBytes += copy.byteLength

    while (this.chunks.length > 0 && this.totalBytes > this.maxBytes) {
      const removed = this.chunks.shift()!
      this.totalBytes -= removed.data.byteLength
      this.evictedThroughSeq = removed.seq
    }
    return entry
  }

  since(afterSeq = 0): readonly HostedProcessChunk[] {
    if (afterSeq >= this.tailSeq) return []
    const out: HostedProcessChunk[] = []
    for (const chunk of this.chunks) {
      if (chunk.seq > afterSeq) {
        out.push(chunk)
      }
    }
    return out
  }

  clear(): void {
    this.chunks.length = 0
    this.totalBytes = 0
  }
}

/**
 * Split pipe output at newline boundaries without holding back any trailing
 * partial segment. Complete lines receive independent monotonic `seq` values
 * so controllers can checkpoint `ackSeq` right after parsing each line.
 */
export function splitPipeSegments(chunk: Uint8Array): readonly Uint8Array[] {
  if (chunk.byteLength === 0) return []
  const segments: Uint8Array[] = []
  let start = 0
  for (let i = 0; i < chunk.byteLength; i++) {
    if (chunk[i] === 0x0a) {
      segments.push(chunk.subarray(start, i + 1))
      start = i + 1
    }
  }
  if (start < chunk.byteLength) {
    segments.push(chunk.subarray(start))
  }
  return segments
}
