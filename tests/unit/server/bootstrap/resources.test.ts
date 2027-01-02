import { once } from 'node:events'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { isSensitiveResourcePath, type AgentEventEnvelope, type SessionRecord } from '@harbor/contracts'
import {
  createResources,
  normalizeResourceRoots, sharedSessionRoots,
  type ResourceError
} from '../../../../server/bootstrap/internal/resources.js'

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

it('uses the same boundaries for localized paths, titles, code and local actions', async () => {
  const { cwd, set, load, reader } = fixture()
  const path = join(cwd, 'a.txt')
  writeFileSync(path, 'abc')
  for (const file of ['a (1).pdf', 'two words.glb', 'script.sh', 'README']) writeFileSync(join(cwd, file), 'abc')
  symlinkSync(path, join(cwd, 'linked.txt'))
  set('文件：' + path + ' [报告](./a (1).pdf "说明") `./two words.glb` ./script.sh ./linked.txt [说明](README)')
  for (const ref of [path, './a (1).pdf', './two words.glb', 'README']) expect((await load(ref)).size).toBe(3)
  const query = {sessionId:'s', turnId:'t', path, offset:0}
  expect(await reader.localFile(query, 'reveal')).toBe(path)
  expect(await reader.localFile({...query, path:'./two words.glb'}, 'open')).toBe(join(cwd, 'two words.glb'))
  await expect(reader.localFile({...query, path:'./script.sh'}, 'open')).rejects.toThrow()
  await expect(reader.localFile({...query, path:'./linked.txt'}, 'reveal')).rejects.toThrow()
  await expect(reader.localFile({...query, path:'./unmentioned.txt'}, 'reveal')).rejects.toThrow(/引用/)
})

it('keeps external URLs out of the resource quota, blocks zero-click autoInline outside workspace, and allows explicit click preview without snapshotting', async () => {
  const { root, cwd, set, load, reader } = fixture()
  const outsideDir = join(root, 'outside-media')
  mkdirSync(outsideDir, { recursive: true })
  const outsideFile = join(outsideDir, 'sample.md')
  writeFileSync(join(cwd, 'ok.txt'), 'ok')
  writeFileSync(outsideFile, '# outside-content')
  set(Array.from({ length: 260 }, (_, i) => '[site](https://example.com/' + i + ') ').join('') + `./ok.txt ${outsideFile}`)
  expect((await load('./ok.txt')).size).toBe(2)

  // Zero-click inline load outside workspace is blocked with OUTSIDE_WORKSPACE
  await expect(
    reader.load({ sessionId: 's', turnId: 't', path: outsideFile, offset: 0, autoInline: true })
  ).rejects.toMatchObject({
    name: 'ResourceError',
    resourceCode: 'OUTSIDE_WORKSPACE'
  })

  // Background observe() does NOT snapshot outside-workspace files into conversation-assets
  reader.observe({
    sessionId: 's',
    workspaceId: 'ws',
    seq: 1,
    timestampMs: 1,
    event: { type: 'message.delta', turnId: 't', messageId: 'm', role: 'assistant', delta: outsideFile }
  })
  reader.observe({
    sessionId: 's',
    workspaceId: 'ws',
    seq: 2,
    timestampMs: 2,
    event: { type: 'turn.finished', turnId: 't', outcome: 'completed' }
  })
  await new Promise((r) => setImmediate(r))

  // Explicit user click preview succeeds directly without configuring resourceRoots
  const loaded = await load(outsideFile)
  expect(Buffer.from(loaded.data, 'base64').toString()).toBe('# outside-content')

  // Deleting the outside file proves no background snapshot was copied
  rmSync(outsideFile)
  await expect(load(outsideFile)).rejects.toThrow(/ENOENT/)
})

it('normalizes and expands workspace roots while hardening harborHome and system keychain sensitive paths', () => {
  const home = '/Users/tester'
  const harborHome = '/Users/tester/.harbor-custom'
  expect(
    normalizeResourceRoots(['  ~/assets ', '/opt/media/', '~/assets/', 'relative/bad', '', '/', '/opt/media'], home)
  ).toEqual(['/Users/tester/assets', '/opt/media'])

  // Hardened Harbor internal state & system keychains MUST be blocked
  for (const blocked of [
    `${harborHome}/config/hub.json`,
    `${harborHome}/run/daemon.token`,
    `${harborHome}/data/devices.db`,
    `${harborHome}/data/state.db`,
    `${harborHome}/data/nodes/state.json`,
    `${harborHome}/secrets.json`,
    `${harborHome}/bots/helper/.env`,
    `${home}/.harbor/data/devices.db`,
    `${home}/Library/Keychains/login.keychain-db`,
    `${home}/.local/share/keyrings/login.keyring`
  ]) {
    expect(isSensitiveResourcePath(blocked, { harborHome })).toBe(true)
  }

  // Non-sensitive Harbor workspace/bot/chat-asset paths remain readable
  for (const allowed of [
    `${harborHome}/bots/helper/README.md`,
    `${harborHome}/worktrees/wt-1/notes.md`,
    `${harborHome}/data/chat-inputs/s1/diagram.png`,
    `${harborHome}/data/chat-attachments/s1/photo.png`,
    `${harborHome}/data/conversation-assets/s1/snap.png`
  ]) {
    expect(isSensitiveResourcePath(allowed, { harborHome })).toBe(false)
  }
})

it('distinguishes per-session cwd for zero-click autoInline while allowing explicit click on referenced files and blocking harborHome internal files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hb-res-cwd-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const harborHome = join(root, 'harbor-home')
  const projectDir = join(root, 'main-project')
  const worktreeDir = join(root, 'harbors-bot-empty-alignment')
  const outsideDir = join(root, 'unrelated')
  for (const dir of [
    join(harborHome, 'config'),
    join(harborHome, 'data'),
    join(harborHome, 'bots', 'steward'),
    projectDir,
    join(worktreeDir, 'screenshots'),
    outsideDir
  ]) {
    mkdirSync(dir, { recursive: true })
  }
  const shot = join(worktreeDir, 'screenshots', 'before.png')
  const other = join(outsideDir, 'clip.mp4')
  const internalDb = join(harborHome, 'data', 'devices.db')
  const botDoc = join(harborHome, 'bots', 'steward', 'guide.md')
  writeFileSync(shot, 'png-bytes')
  writeFileSync(other, 'mp4-bytes')
  writeFileSync(internalDb, 'sqlite-secret')
  writeFileSync(botDoc, '# Bot Guide')

  const reader = createResources({
    dir: join(harborHome, 'data'),
    harborHome,
    roots: () => [projectDir],
    session: (id) =>
      id === 's-wt'
        ? ({ cwd: worktreeDir } as SessionRecord)
        : id === 's-main'
          ? ({ cwd: projectDir } as SessionRecord)
          : undefined,
    history: (id) => [
      {
        sessionId: id,
        event: {
          type: 'message.delta',
          turnId: 't',
          messageId: 'm',
          role: 'assistant',
          delta: `${shot} ${other} ${internalDb} ${botDoc}`
        }
      } as AgentEventEnvelope
    ]
  })

  // Worktree session can zero-click autoInline its own cwd screenshot
  expect(
    (await reader.load({ sessionId: 's-wt', turnId: 't', path: shot, offset: 0, autoInline: true })).mime
  ).toBe('image/png')
  // Another session running in projectDir is blocked from zero-click autoInline on worktreeDir
  await expect(
    reader.load({ sessionId: 's-main', turnId: 't', path: shot, offset: 0, autoInline: true })
  ).rejects.toMatchObject({
    name: 'ResourceError',
    resourceCode: 'OUTSIDE_WORKSPACE'
  })
  // Outside directory is blocked from zero-click autoInline, but succeeds on explicit user click
  await expect(
    reader.load({ sessionId: 's-wt', turnId: 't', path: other, offset: 0, autoInline: true })
  ).rejects.toMatchObject({
    name: 'ResourceError',
    resourceCode: 'OUTSIDE_WORKSPACE'
  })
  expect((await reader.load({ sessionId: 's-wt', turnId: 't', path: other, offset: 0 })).mime).toBe('video/mp4')

  // Bot home docs under harborHome are inherent safe roots, whereas harborHome/data/devices.db is SENSITIVE_FILE
  expect(
    (await reader.load({ sessionId: 's-main', turnId: 't', path: botDoc, offset: 0, autoInline: true })).kind
  ).toBe('text')
  await expect(
    reader.load({ sessionId: 's-main', turnId: 't', path: internalDb, offset: 0 })
  ).rejects.toMatchObject({
    name: 'ResourceError',
    resourceCode: 'SENSITIVE_FILE'
  })
})

it('allows benign dot directories (.worktrees, .output) and internal symlinks while blocking sensitive files and symlink escapes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hb-res-dots-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const realWorkspace = join(root, 'real-ws')
  const aliasWorkspace = join(root, 'alias-ws')
  const outsideDir = join(root, 'outside')
  for (const dir of [
    join(realWorkspace, '.worktrees', 'feat'),
    join(realWorkspace, '.output'),
    join(realWorkspace, '.ssh'),
    join(realWorkspace, '.git'),
    join(realWorkspace, '.aws'),
    outsideDir
  ]) {
    mkdirSync(dir, { recursive: true })
  }
  symlinkSync(realWorkspace, aliasWorkspace)

  const okWorktreeFile = join(realWorkspace, '.worktrees', 'feat', 'report.md')
  const okOutputFile = join(realWorkspace, '.output', 'demo.mp4')
  const internalLink = join(realWorkspace, 'alias-report.md')
  const escapeLink = join(realWorkspace, 'escape.txt')
  const sshKey = join(realWorkspace, '.ssh', 'id_rsa')
  const envFile = join(realWorkspace, '.env.local')
  const gitConfig = join(realWorkspace, '.git', 'config')
  const awsCreds = join(realWorkspace, '.aws', 'credentials')
  const npmrc = join(realWorkspace, '.npmrc')

  writeFileSync(okWorktreeFile, '# ok')
  writeFileSync(okOutputFile, 'video-bytes')
  writeFileSync(join(outsideDir, 'outside-note.txt'), 'nope')
  symlinkSync(okWorktreeFile, internalLink)
  symlinkSync(join(outsideDir, 'outside-note.txt'), escapeLink)
  writeFileSync(sshKey, 'PRIVATE')
  writeFileSync(envFile, 'API_KEY=1')
  writeFileSync(gitConfig, '[core]')
  writeFileSync(awsCreds, 'aws_secret')
  writeFileSync(npmrc, '//registry/:_authToken=1')

  const refs = [
    okWorktreeFile,
    okOutputFile,
    internalLink,
    escapeLink,
    sshKey,
    envFile,
    gitConfig,
    awsCreds,
    npmrc,
    join(aliasWorkspace, '.output', 'demo.mp4')
  ]
  const reader = createResources({
    dir: join(root, 'data'),
    roots: () => [aliasWorkspace],
    session: (id) => (id === 's' ? ({ cwd: realWorkspace } as SessionRecord) : undefined),
    history: () => [
      {
        sessionId: 's',
        event: {
          type: 'message.delta',
          turnId: 't',
          messageId: 'm',
          role: 'assistant',
          delta: refs.map((p) => `[f](${p})`).join(' ')
        }
      } as AgentEventEnvelope
    ]
  })
  const load = (p: string) => reader.load({ sessionId: 's', turnId: 't', path: p, offset: 0 })

  // Benign dot dirs + root symlink alias + internal symlink inside authorized root succeed
  expect((await load(okWorktreeFile)).kind).toBe('text')
  expect((await load(okOutputFile)).kind).toBe('video')
  expect((await load(join(aliasWorkspace, '.output', 'demo.mp4'))).mime).toBe('video/mp4')
  expect((await load(internalLink)).kind).toBe('text')

  // Symlink escaping outside authorized root is explicitly classified as SYMLINK_ESCAPE
  await expect(load(escapeLink)).rejects.toMatchObject({
    name: 'ResourceError',
    resourceCode: 'SYMLINK_ESCAPE'
  })

  // High-risk sensitive dotfiles and configs are explicitly classified as SENSITIVE_FILE
  for (const sensitive of [sshKey, envFile, gitConfig, awsCreds, npmrc]) {
    await expect(load(sensitive)).rejects.toMatchObject({
      name: 'ResourceError',
      resourceCode: 'SENSITIVE_FILE'
    } satisfies Partial<ResourceError>)
  }
})

it('decouples local reveal/open from roots() while blocking executables, app bundles, sensitive files and symlinks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hb-res-local-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const workspace = join(root, 'ws')
  const outside = join(root, 'external-exports')
  const appBundle = join(outside, 'Evil.app')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(appBundle, { recursive: true })

  const externalVideo = join(outside, 'A.mp4')
  const externalCmd = join(outside, 'run.command')
  const externalDmg = join(outside, 'installer.dmg')
  const externalEnv = join(outside, '.env')
  const externalExecUnknown = join(outside, 'custom-tool.foo')
  const externalLink = join(outside, 'link.mp4')
  const missingFile = join(outside, 'missing.mp4')

  writeFileSync(externalVideo, 'mp4')
  writeFileSync(externalCmd, '#!/bin/sh\necho hi')
  writeFileSync(externalDmg, 'dmg')
  writeFileSync(externalEnv, 'SECRET=1')
  writeFileSync(externalExecUnknown, '#!/bin/sh\necho hi')
  chmodSync(externalExecUnknown, 0o755)
  symlinkSync(externalVideo, externalLink)

  const allPaths = [
    externalVideo,
    externalCmd,
    externalDmg,
    externalEnv,
    externalExecUnknown,
    externalLink,
    appBundle,
    missingFile
  ]
  const reader = createResources({
    dir: join(root, 'data'),
    roots: () => [workspace],
    session: (id) => (id === 's' ? ({ cwd: workspace } as SessionRecord) : undefined),
    history: () => [
      {
        sessionId: 's',
        event: {
          type: 'message.delta',
          turnId: 't',
          messageId: 'm',
          role: 'assistant',
          delta: allPaths.map((p) => `[f](${p})`).join(' ')
        }
      } as AgentEventEnvelope
    ]
  })
  const q = (p: string) => ({ sessionId: 's', turnId: 't', path: p, offset: 0 })

  // Zero-click autoInline on outside directory is rejected, while explicit user click preview succeeds
  await expect(reader.load({ ...q(externalVideo), autoInline: true })).rejects.toMatchObject({
    resourceCode: 'OUTSIDE_WORKSPACE'
  })
  expect((await reader.load(q(externalVideo))).mime).toBe('video/mp4')

  // Local reveal & safe open succeed even though outside is not in roots()
  expect(await reader.localFile(q(externalVideo), 'reveal')).toBe(externalVideo)
  expect(await reader.localFile(q(externalVideo), 'open')).toBe(externalVideo)
  expect(await reader.localFile(q(externalCmd), 'reveal')).toBe(externalCmd)

  // Local open strictly blocks executables, scripts, installers, .app bundles, sensitive files, and +x unknown files
  await expect(reader.localFile(q(externalCmd), 'open')).rejects.toMatchObject({ resourceCode: 'BLOCKED_OPEN' })
  await expect(reader.localFile(q(externalDmg), 'open')).rejects.toMatchObject({ resourceCode: 'BLOCKED_OPEN' })
  await expect(reader.localFile(q(appBundle), 'open')).rejects.toMatchObject({ resourceCode: 'BLOCKED_OPEN' })
  await expect(reader.localFile(q(externalExecUnknown), 'open')).rejects.toMatchObject({ resourceCode: 'BLOCKED_OPEN' })
  await expect(reader.localFile(q(externalEnv), 'open')).rejects.toMatchObject({ resourceCode: 'SENSITIVE_FILE' })

  // Symlinks and missing files are clearly classified
  await expect(reader.localFile(q(externalLink), 'reveal')).rejects.toMatchObject({ resourceCode: 'SYMLINK_ESCAPE' })
  await expect(reader.localFile(q(missingFile), 'reveal')).rejects.toMatchObject({ resourceCode: 'NOT_FOUND' })
})

it('returns video mime types and kind="video" for supported video formats (.mp4, .webm, .mov, .m4v)', async () => {
  const { cwd, set, load } = fixture()
  const samples: Array<[string, string]> = [
    ['clip.mp4', 'video/mp4'],
    ['clip.webm', 'video/webm'],
    ['clip.mov', 'video/quicktime'],
    ['clip.m4v', 'video/mp4']
  ]
  for (const [name] of samples) writeFileSync(join(cwd, name), 'video-payload')
  set(samples.map(([name]) => `[v](./${name})`).join(' '))
  for (const [name, expectedMime] of samples) {
    const chunk = await load('./' + name)
    expect(chunk.mime).toBe(expectedMime)
    expect(chunk.kind).toBe('video')
  }
})

it('supports metaOnly zero-byte probing, PDF and audio MIME types, line-number suffixes, and prefix-less project paths', async () => {
  const { cwd, set, reader } = fixture()
  mkdirSync(join(cwd, 'src'), { recursive: true })
  writeFileSync(join(cwd, 'src', 'app.ts'), 'export const answer = 42\n')
  writeFileSync(join(cwd, 'manual.pdf'), '%PDF-1.7 sample')
  writeFileSync(join(cwd, 'note.mp3'), 'id3-audio')
  writeFileSync(join(cwd, 'archive.zip'), Buffer.alloc(4096, 7))

  set('Inspect `src/app.ts:1` and [pdf](./manual.pdf#L2) and `./note.mp3` plus [zip](./archive.zip)')

  // metaOnly returns empty data while reporting accurate size, revision, mime, and kind
  const zipMeta = await reader.load({
    sessionId: 's',
    turnId: 't',
    path: './archive.zip',
    offset: 0,
    metaOnly: true
  })
  expect(zipMeta).toMatchObject({
    data: '',
    size: 4096,
    mime: 'application/octet-stream',
    name: 'archive.zip',
    kind: 'binary'
  })
  expect(zipMeta.revision).toBeTruthy()

  const pdfChunk = await reader.load({
    sessionId: 's',
    turnId: 't',
    path: './manual.pdf#L2',
    offset: 0
  })
  expect(pdfChunk.mime).toBe('application/pdf')
  expect(pdfChunk.kind).toBe('pdf')

  const audioChunk = await reader.load({
    sessionId: 's',
    turnId: 't',
    path: './note.mp3',
    offset: 0
  })
  expect(audioChunk.mime).toBe('audio/mpeg')
  expect(audioChunk.kind).toBe('audio')

  const tsChunk = await reader.load({
    sessionId: 's',
    turnId: 't',
    path: 'src/app.ts:1:5',
    offset: 0
  })
  expect(tsChunk.kind).toBe('text')
  expect(Buffer.from(tsChunk.data, 'base64').toString()).toBe('export const answer = 42\n')
  expect(await reader.localFile({ sessionId: 's', turnId: 't', path: 'src/app.ts:1', offset: 0 }, 'reveal')).toBe(
    join(cwd, 'src', 'app.ts')
  )
})

it('authorizes user prompt @mentions/paths and file tool call paths for the same turn while still blocking sensitive or unreferenced files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hb-res-turn-refs-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const cwd = join(root, 'repo')
  mkdirSync(join(cwd, 'src'), { recursive: true })
  writeFileSync(join(cwd, 'src', 'from-user.ts'), 'const u = 1')
  writeFileSync(join(cwd, 'src', 'from-tool.ts'), 'const tool = 2')
  writeFileSync(join(cwd, 'src', 'unmentioned.ts'), 'const nope = 3')
  writeFileSync(join(cwd, 'secrets.json'), '{"key":"nope"}')
  writeFileSync(join(cwd, '.env'), 'SECRET=nope')

  const reader = createResources({
    dir: join(root, 'data'),
    roots: () => [cwd],
    session: (id) => (id === 's' ? ({ cwd } as SessionRecord) : undefined),
    history: () => [
      {
        sessionId: 's',
        event: {
          type: 'turn.started',
          turnId: 't1',
          userPrompt: 'Check @src/from-user.ts:1 and @secrets.json please'
        }
      } as AgentEventEnvelope,
      {
        sessionId: 's',
        event: {
          type: 'tool.started',
          turnId: 't1',
          toolCallId: 'tc1',
          toolName: 'read_file',
          input: { Path: join(cwd, 'src', 'from-tool.ts'), StartLine: 1, EndLine: 5 }
        }
      } as AgentEventEnvelope,
      {
        sessionId: 's',
        event: {
          type: 'tool.started',
          turnId: 't1',
          toolCallId: 'tc2',
          toolName: 'read_file',
          input: { Path: join(cwd, '.env') }
        }
      } as AgentEventEnvelope
    ]
  })

  expect(
    Buffer.from(
      (await reader.load({ sessionId: 's', turnId: 't1', path: 'src/from-user.ts', offset: 0 })).data,
      'base64'
    ).toString()
  ).toBe('const u = 1')
  expect(
    Buffer.from(
      (await reader.load({ sessionId: 's', turnId: 't1', path: join(cwd, 'src', 'from-tool.ts'), offset: 0 })).data,
      'base64'
    ).toString()
  ).toBe('const tool = 2')

  await expect(
    reader.load({ sessionId: 's', turnId: 't1', path: 'src/unmentioned.ts', offset: 0 })
  ).rejects.toMatchObject({ resourceCode: 'UNREFERENCED' })
  await expect(
    reader.load({ sessionId: 's', turnId: 't1', path: 'secrets.json', offset: 0 })
  ).rejects.toMatchObject({ resourceCode: 'SENSITIVE_FILE' })
  await expect(
    reader.load({ sessionId: 's', turnId: 't1', path: join(cwd, '.env'), offset: 0 })
  ).rejects.toMatchObject({ resourceCode: 'SENSITIVE_FILE' })
})

it('recognizes legacy local image references without authorizing unrelated files or URLs', async () => {
  const f = fixture()
  const file = join(f.cwd, 'local shot.png')
  const other = join(f.cwd, 'other.png')
  writeFileSync(file, 'png')
  writeFileSync(other, 'other')
  f.set('![shot](/api/local-image?path=' + encodeURIComponent(file) + ')\n' +
    '![bad](/api/local-image?path=' + encodeURIComponent(other) + '&path=duplicate)\n' +
    '![url](/api/local-image?path=http%3A%2F%2Flocalhost%3A9000%2Fa.png)')
  expect((await f.load(file)).data).toBe(Buffer.from('png').toString('base64'))
  for (const path of [other, 'http://localhost:9000/a.png']) {
    await expect(f.load(path)).rejects.toMatchObject({ resourceCode: 'UNREFERENCED' })
  }
})

it('keeps temporary directory grants out of other sessions’ automatic preview roots', () => {
  const sessions = [
    { sessionId: 'a', workspaceId: 'ws_temp_a', cwd: '/private/one' },
    { sessionId: 'b', workspaceId: 'registered', cwd: '/regular' },
    { sessionId: 'c', workspaceId: 'other', cwd: '/archived', management: 'archived' }
  ] as SessionRecord[]
  expect(sharedSessionRoots(sessions)).toEqual(['/regular'])
})
