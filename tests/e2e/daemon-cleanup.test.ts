import { access, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { withTestHosts } from '../harnesses/daemon-harness.js'

it('releases the first daemon and temporary home when the second host cannot start', async () => {
  let directory = ''
  let port = 0
  const expectedErrorCode = process.platform === 'win32' ? /^(ENOTDIR|ENOENT|EEXIST)$/ : /^ENOTDIR$/
  await expect(withTestHosts('hb-partial-', async (root, boot) => {
    directory = root
    const first = await boot(join(root, 'first'))
    port = Number(new URL(first.daemon.metadata.wsUrl).port)
    const blocked = join(root, 'blocked')
    await writeFile(blocked, 'not a directory')
    await boot(join(blocked, 'second'))
  })).rejects.toMatchObject({ code: expect.stringMatching(expectedErrorCode) })
  expect(port).toBeGreaterThan(0)
  await expect(access(directory)).rejects.toMatchObject({ code: 'ENOENT' })
  const listener = createServer()
  try {
    listener.listen(port, '127.0.0.1')
    await once(listener, 'listening')
  } finally {
    listener.close()
  }
})
