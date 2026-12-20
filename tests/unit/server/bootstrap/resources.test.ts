import { once } from 'node:events'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import type { AgentEventEnvelope, SessionRecord } from '@harbor/contracts'
import { createResources } from '../../../../server/bootstrap/internal/resources.js'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'hb-res-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const cwd = join(root, 'repo')
  const brain = join(root, '.gemini/antigravity-cli/brain')
  const scratch = join(brain, 'ff45babe-fd93-4278-86af-f56206efc1b0/scratch')
  for (const dir of [cwd, scratch]) mkdirSync(dir, { recursive: true })
  let reply = ''
  const events = () =>
    [reply.slice(0, 14), reply.slice(14)].map(
      (delta) =>
        ({
          sessionId: 's',
          event: { type: 'message.delta', turnId: 't', messageId: 'm', role: 'assistant', delta }
        }) as AgentEventEnvelope
    )
  const reader = createResources({
    dir: join(root, 'data'),
    brain,
    roots: () => [cwd],
    session: (id) => (id === 's' ? ({ cwd } as SessionRecord) : undefined),
    history: events
  })
  return {
    root,
    cwd,
    scratch,
    reader,
    set: (s: string) => {
      reply = s
    },
    load: (path: string, parent?: string) =>
      reader.load({
        sessionId: 's',
        turnId: 't',
        path,
        parent,
        offset: 0
      })
  }
}

it('reads historical split messages, preserves images and resolves a report relative to its own folder', async () => {
  const { scratch, set, load, reader } = fixture()
  const img = join(scratch, 'a b.png'),
    md = join(scratch, 'plan.md')
  writeFileSync(img, 'original')
  writeFileSync(md, '![sample](./a%20b.png)')
  set('[screenshot](file://' + img.replace(' ', '%20') + ') [report](file://' + md + ')')
  expect((await load(img)).mime).toBe('image/png')
  expect((await load(md)).mime).toBe('text/plain')
  expect((await load('./a b.png', md)).name).toBe('a b.png')
  rmSync(img)
  rmSync(md)
  expect(Buffer.from((await load(img)).data, 'base64').toString()).toBe('original')
  expect(Buffer.from((await load('./a b.png', md)).data, 'base64').toString()).toBe('original')
  await expect(reader.load({ sessionId: 's', turnId: 'other', path: img, offset: 0 })).rejects.toThrow()
  await expect(load('../other.png', md)).rejects.toThrow()
})

it('does not expose another file, private configuration, traversal or symlinks', async () => {
  const { root, cwd, load, set } = fixture()
  writeFileSync(join(cwd, 'unlinked.txt'), 'x')
  writeFileSync(join(cwd, 'secrets.json'), 'x')
  writeFileSync(join(root, 'out.txt'), 'x')
  symlinkSync(join(root, 'out.txt'), join(cwd, 'link.txt'))
  const links = ['./secrets.json', '../out.txt', './link.txt', './missing.txt']
  set(links.map((path) => '[ref](' + path + ')').join('\n'))
  for (const path of [...links, './unlinked.txt']) await expect(load(path)).rejects.toThrow()
})

it('binds task images to an actual attachment and transfers binary files without mixing revisions', async () => {
  const { cwd, load, set, reader } = fixture()
  const path = join(cwd, 'large.glb')
  writeFileSync(path, Buffer.alloc(4200000, 3))
  writeFileSync(join(cwd, 'test.png'), 'image')
  set('[model](./large.glb)')
  const first = await load('./large.glb')
  expect(first.size).toBe(4200000)
  expect(first.data.length).toBeLessThan(300000)
  const next = {
    sessionId: 's',
    turnId: 't',
    path: './large.glb',
    offset: 192 * 1024,
    revision: first.revision
  }
  expect((await reader.load(next)).data).toBe(first.data)
  writeFileSync(path, 'changed')
  await expect(reader.load(next)).rejects.toThrow()
})

it('previews only a referenced loopback page with same-origin assets and no redirects', async () => {
  const { load, set } = fixture()
  const seen: string[] = []
  const server = createServer((req, res) => {
    seen.push(req.url!)
    if (req.url === '/redirect') return res.writeHead(302, { Location: '/private' }).end()
    if (req.url === '/app.css') return res.writeHead(200, { 'Content-Type': 'text/css' }).end('p{margin:1px}')
    res
      .writeHead(200, { 'Content-Type': 'text/html' })
      .end('<link href="/app.css"><img src="http://localhost:4311/file.png"><p>source</p>')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(() => {
    server.close()
    server.closeAllConnections()
  })
  const url = 'http://localhost:' + (server.address() as { port: number }).port
  set('[app](' + url + '/page) [redirect](' + url + '/redirect) [other](http://localhost:4311/)')
  const result = await load(url + '/page')
  expect(Buffer.from(result.data, 'base64').toString()).toContain('data:text/css;base64,')
  await expect(load(url + '/other')).rejects.toThrow()
  await expect(load(url + '/redirect')).rejects.toThrow()
  await expect(load('http://localhost:4311/')).rejects.toThrow()
  expect(seen).toEqual(['/page', '/app.css', '/redirect'])
})

it('blocks dynamically configured daemon/workbench/LAN-Hub ports and cross-port 302 redirects in previewPage', async () => {
  const secretServer = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end('<p>internal-daemon</p>')
  })
  secretServer.listen(0, '127.0.0.1')
  await once(secretServer, 'listening')
  const secretPort = (secretServer.address() as { port: number }).port

  const redirectorHits: string[] = []
  const redirector = createServer((req, res) => {
    redirectorHits.push(req.url ?? '')
    res.writeHead(302, { Location: `http://127.0.0.1:${secretPort}/secret` }).end()
  })
  redirector.listen(0, '127.0.0.1')
  await once(redirector, 'listening')
  const redirectorPort = (redirector.address() as { port: number }).port

  onTestFinished(() => {
    secretServer.close()
    secretServer.closeAllConnections()
    redirector.close()
    redirector.closeAllConnections()
  })

  const root = mkdtempSync(join(tmpdir(), 'hb-ssrf-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const cwd = join(root, 'repo')
  mkdirSync(cwd, { recursive: true })
  const secretUrl = `http://127.0.0.1:${secretPort}/secret`
  const redirectUrl = `http://127.0.0.1:${redirectorPort}/bounce`
  const reader = createResources({
    dir: join(root, 'data'),
    roots: () => [cwd],
    blockedPorts: () => [secretPort],
    session: (id) => (id === 's' ? ({ cwd } as SessionRecord) : undefined),
    history: () => [
      {
        sessionId: 's',
        event: {
          type: 'message.delta',
          turnId: 't',
          messageId: 'm',
          role: 'assistant',
          delta: `[internal](${secretUrl}) [bounce](${redirectUrl})`
        }
      } as AgentEventEnvelope
    ]
  })

  await expect(reader.load({ sessionId: 's', turnId: 't', path: secretUrl, offset: 0 })).rejects.toThrow()
  await expect(reader.load({ sessionId: 's', turnId: 't', path: redirectUrl, offset: 0 })).rejects.toThrow('重定向')
  expect(redirectorHits).toEqual(['/bounce'])
})
