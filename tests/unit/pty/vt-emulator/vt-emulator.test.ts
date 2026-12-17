import { describe, expect, it } from 'vitest'
import { createVtEmulator } from '../../../../pty/vt-emulator/index.js'

const enc = new TextEncoder()

describe('VtEmulator', () => {
  it('round-trips written screen content, seq, and OSC title/cwd into a serialized snapshot', async () => {
    const emu = createVtEmulator({ cols: 80, rows: 24, cwd: '/initial' })

    const seq1 = emu.write(enc.encode('\x1b]2;Harbor Shell\x07\x1b]7;file://localhost/tmp/project%20a\x07'))
    const seq2 = emu.write(enc.encode('hello harbor\r\n\x1b[32mgreen status\x1b[0m'))

    expect(seq1).toBe(1)
    expect(seq2).toBe(2)

    const snap = await emu.snapshot()
    expect(snap.seq).toBe(2)
    expect(snap.cols).toBe(80)
    expect(snap.rows).toBe(24)
    expect(snap.title).toBe('Harbor Shell')
    expect(snap.cwd).toBe('/tmp/project a')
    expect(snap.snapshotAnsi).toContain('hello harbor')
    expect(snap.snapshotAnsi).toContain('green status')

    // Replaying the serialized ANSI into a fresh emulator preserves screen content
    const restored = createVtEmulator({ cols: 80, rows: 24 })
    restored.write(enc.encode(snap.snapshotAnsi))
    const restoredSnap = await restored.snapshot()
    expect(restoredSnap.snapshotAnsi).toContain('hello harbor')
    expect(restoredSnap.snapshotAnsi).toContain('green status')

    emu.dispose()
    restored.dispose()
  })
})
