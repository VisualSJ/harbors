import { tmpdir } from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import type { ProcessExitInfo, SpawnedPtyProcess } from '../../../../pty/process-spawn/index.js'
import { createPtyRuntime } from '../../../../pty/session-runtime/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()

function createMockPtyProcess(initialFgPgid: number): {
  process: SpawnedPtyProcess
  writes: string[]
  setFgPgid: (pgid: number) => void
  emitOutput: (text: string) => void
  triggerExit: (info?: ProcessExitInfo) => void
} {
  let fgPgid = initialFgPgid
  const writes: string[] = []
  const dataListeners = new Set<(chunk: Uint8Array) => void>()
  const exitListeners = new Set<(info: ProcessExitInfo) => void>()

  const triggerExit = (info: ProcessExitInfo = { exitCode: 0, signal: null }): void => {
    for (const listener of exitListeners) {
      listener(info)
    }
  }

  const process: SpawnedPtyProcess = {
    pid: initialFgPgid,
    isPty: true,
    write(data: Uint8Array): void {
      writes.push(dec.decode(data))
    },
    resize(): void {},
    kill(signal = 'SIGTERM'): void {
      triggerExit({ exitCode: null, signal })
    },
    getFgPgid(): number {
      return fgPgid
    },
    onData(listener: (chunk: Uint8Array) => void): () => void {
      dataListeners.add(listener)
      return () => {
        dataListeners.delete(listener)
      }
    },
    onExit(listener: (info: ProcessExitInfo) => void): () => void {
      exitListeners.add(listener)
      return () => {
        exitListeners.delete(listener)
      }
    }
  }

  return {
    process,
    writes,
    setFgPgid: (next: number) => {
      fgPgid = next
    },
    emitOutput: (text: string) => {
      const bytes = enc.encode(text)
      for (const listener of dataListeners) {
        listener(bytes)
      }
    },
    triggerExit
  }
}

describe('PtyRuntime', () => {
  it('rejects fencedWrite with FENCE_MISMATCH when fgPgid differs and accepts matching fgPgid', async () => {
    const mock = createMockPtyProcess(4242)
    const runtime = createPtyRuntime({
      spawnProcess: async () => mock.process
    })

    const created = await runtime.create({
      sessionId: 'sess-fence',
      cwd: '/tmp',
      cols: 80,
      rows: 24
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    expect(created.value.fgPgid).toBe(4242)

    // Matching fgPgid succeeds
    const okWrite = runtime.fencedWrite('sess-fence', 4242, enc.encode('ls\n'))
    expect(okWrite.ok).toBe(true)
    expect(mock.writes).toEqual(['ls\n'])

    // Wrong fgPgid is rejected with FENCE_MISMATCH without writing
    const badWrite = runtime.fencedWrite('sess-fence', 9999, enc.encode('rm -rf /\n'))
    expect(badWrite.ok).toBe(false)
    if (!badWrite.ok) {
      expect(badWrite.error.code).toBe('FENCE_MISMATCH')
    }
    expect(mock.writes).toEqual(['ls\n'])

    // Once foreground process group transitions, old fgPgid is rejected and new one succeeds
    mock.setFgPgid(5555)
    const staleWrite = runtime.fencedWrite('sess-fence', 4242, enc.encode('stale\n'))
    expect(staleWrite.ok).toBe(false)
    if (!staleWrite.ok) {
      expect(staleWrite.error.code).toBe('FENCE_MISMATCH')
    }

    const updatedWrite = runtime.fencedWrite('sess-fence', 5555, enc.encode('y\n'))
    expect(updatedWrite.ok).toBe(true)
    expect(mock.writes).toEqual(['ls\n', 'y\n'])

    await runtime.dispose()
  })

  it.skipIf(process.platform === 'win32')('clears an actual PTY and restores ANSI output after reattaching', async () => {
    const sessionId = 'sess-clear'
    const runtime = createPtyRuntime()
    let received = ''
    const off = runtime.onData(chunk => { received += dec.decode(chunk.data) })
    vi.stubEnv('TERM', 'dumb')
    try {
      const created = await runtime.create({
        sessionId, cwd: tmpdir(), cols: 80, rows: 24, command: '/bin/sh',
        args: ['-c', String.raw`
          test -t 1 && printf 'PTY:%s:%s:%s\n' "$TERM" "$COLORTERM" "$$"
          read go
          clear
          printf 'CLEAR:%s\n' "$?"
          printf '\033[32mGREEN\033[0m \033[38;2;12;34;56mRGB\033[0m\n'
          printf 'AFTER:%s\n' "$$"
          read done
        `]
      })
      expect(created.ok).toBe(true)
      await vi.waitFor(() => expect(received).toContain('PTY:xterm-256color:truecolor:'), { timeout: 3000 })
      const pid = /PTY:xterm-256color:truecolor:(\d+)/.exec(received)?.[1]
      expect(pid).toBeTruthy()
      const initial = await runtime.attach(sessionId)
      if (!initial.ok) throw new Error(initial.error.message)
      expect(initial.value.snapshotAnsi).toContain('PTY:')
      expect(runtime.write(sessionId, enc.encode('go\n')).ok).toBe(true)
      await vi.waitFor(() => expect(received).toContain('AFTER:' + pid), { timeout: 3000 })
      expect(received).toContain('\x1b[2J')
      expect(received).toContain('CLEAR:0')
      runtime.detach(sessionId)
      const restored = await runtime.attach(sessionId)
      if (!restored.ok) throw new Error(restored.error.message)
      const { snapshotAnsi, seq } = restored.value
      expect(seq).toBeGreaterThan(initial.value.seq)
      expect(snapshotAnsi).not.toContain('PTY:')
      expect(snapshotAnsi).toContain('\x1b[32mGREEN')
      expect(snapshotAnsi).toContain('\x1b[38;2;12;34;56mRGB')
      expect(snapshotAnsi).toContain('AFTER:' + pid)
    } finally {
      vi.unstubAllEnvs()
      off()
      await runtime.dispose()
    }
  })

  it('spawns a real PTY session, streams output, enforces fence, and cleans up on kill', async () => {
    const runtime = createPtyRuntime()
    let received = ''
    const unsub = runtime.onData((chunk) => {
      if (chunk.sessionId === 'sess-real') {
        received += dec.decode(chunk.data)
      }
    })

    try {
      const created = await runtime.create({
        sessionId: 'sess-real',
        cwd: '/tmp',
        cols: 80,
        rows: 24,
        command: '/bin/sh',
        args: ['-c', 'read line; echo "ECHO:$line"; sleep 5']
      })
      expect(created.ok).toBe(true)
      if (!created.ok) return

      const fgPgid = created.value.fgPgid
      expect(fgPgid).toBeGreaterThan(0)

      // Mismatching fence must fail
      const mismatch = runtime.fencedWrite('sess-real', fgPgid + 1, enc.encode('nope\n'))
      expect(mismatch.ok).toBe(false)
      if (!mismatch.ok) {
        expect(mismatch.error.code).toBe('FENCE_MISMATCH')
      }

      // Matching fence delivers input to the real PTY
      const matched = runtime.fencedWrite('sess-real', fgPgid, enc.encode('harbor-ok\n'))
      expect(matched.ok).toBe(true)

      // Wait briefly for echoed output
      const deadline = Date.now() + 3000
      while (!received.includes('ECHO:harbor-ok') && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30))
      }
      expect(received).toContain('ECHO:harbor-ok')

      const fg = await runtime.inspectForeground('sess-real')
      expect(fg.ok).toBe(true)
      if (fg.ok) {
        expect(fg.value.fgPgid).toBeGreaterThan(0)
        expect(fg.value.processName.length).toBeGreaterThan(0)
      }

      const killed = await runtime.kill('sess-real')
      expect(killed.ok).toBe(true)
      expect(runtime.listSessionIds()).toEqual([])
    } finally {
      unsub()
      await runtime.dispose()
    }
  })

  it('supports incremental attach with afterSeq: empty delta, buffered delta, and overflow snapshot fallback', async () => {
    const mock = createMockPtyProcess(7777)
    const runtime = createPtyRuntime({
      spawnProcess: async () => mock.process,
      replayBufferMaxBytes: 32
    })
    const emitted: { seq: number; text: string }[] = []
    const unsub = runtime.onData((chunk) => {
      emitted.push({ seq: chunk.seq, text: dec.decode(chunk.data) })
    })

    try {
      const created = await runtime.create({
        sessionId: 'sess-delta',
        cwd: '/tmp',
        cols: 80,
        rows: 24
      })
      expect(created.ok).toBe(true)

      mock.emitOutput('line-1\r\n')
      mock.emitOutput('line-2\r\n')
      expect(emitted.map((c) => c.seq)).toEqual([1, 2])

      // 1. No afterSeq -> backward-compatible full snapshot
      const full = await runtime.attach('sess-delta', 80, 24)
      expect(full.ok).toBe(true)
      if (!full.ok) return
      expect(full.value.mode).toBe('snapshot')
      expect(full.value.seq).toBe(2)
      expect(full.value.snapshotAnsi).toContain('line-1')
      expect(full.value.snapshotAnsi).toContain('line-2')

      // 2. afterSeq === currentSeq -> empty delta
      const emptyDelta = await runtime.attach('sess-delta', 80, 24, 2)
      expect(emptyDelta.ok).toBe(true)
      if (!emptyDelta.ok) return
      expect(emptyDelta.value.mode).toBe('delta')
      expect(emptyDelta.value.seq).toBe(2)
      expect(emptyDelta.value.deltaBase64).toBe('')

      // 3. New output within replay buffer -> exact incremental delta
      mock.emitOutput('line-3\r\n')
      mock.emitOutput('line-4\r\n')
      const incDelta = await runtime.attach('sess-delta', 80, 24, 2)
      expect(incDelta.ok).toBe(true)
      if (!incDelta.ok) return
      expect(incDelta.value.mode).toBe('delta')
      expect(incDelta.value.seq).toBe(4)
      expect(Buffer.from(incDelta.value.deltaBase64 ?? '', 'base64').toString('utf8')).toBe('line-3\r\nline-4\r\n')

      // 4. Overflow replay buffer -> falls back to full snapshot
      mock.emitOutput('0123456789abcdef0123456789abcdef\r\n')
      mock.emitOutput('tail-after-overflow\r\n')
      const fallback = await runtime.attach('sess-delta', 80, 24, 2)
      expect(fallback.ok).toBe(true)
      if (!fallback.ok) return
      expect(fallback.value.mode).toBe('snapshot')
      expect(fallback.value.seq).toBe(6)
      expect(fallback.value.snapshotAnsi).toContain('tail-after-overflow')
    } finally {
      unsub()
      await runtime.dispose()
    }
  })
})
