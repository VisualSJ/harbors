import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import type { AgentEvent, IStructuredAgentSession, ResolvedChatAttachment } from '@harbor/contracts'
import { createAcpAdapter } from '../../../agent-adapters/acp-adapter/index.js'
import { createAntigravityAdapter } from '../../../agent-adapters/antigravity-adapter/index.js'
import { createClaudeAdapter } from '../../../agent-adapters/claude-adapter/index.js'

let session: IStructuredAgentSession | undefined
let dir: string
afterEach(async () => {
  await session?.stop()
  session = undefined
  rmSync(dir, { recursive: true, force: true })
})

const adapters = {
  acp: createAcpAdapter,
  antigravity: createAntigravityAdapter,
  claude: createClaudeAdapter
}

async function fixture(kind: keyof typeof adapters, promptCapabilities?: object) {
  dir = mkdtempSync(join(tmpdir(), 'chat attachments-'))
  const command = join(dir, 'agent')
  writeFileSync(command, `#!${process.execPath}
const fs = require('node:fs')
fs.writeFileSync('args', JSON.stringify(process.argv.slice(2)))
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line)
  const reply = result => console.log(JSON.stringify({jsonrpc:'2.0', id:msg.id, result}))
  if (msg.method === 'initialize') reply({protocolVersion:1, agentCapabilities:{promptCapabilities:${JSON.stringify(promptCapabilities)}}})
  else if (msg.method === 'session/new') reply({sessionId:'external'})
  else {
    fs.appendFileSync('frames', line + '\\n')
    if (msg.method === 'session/prompt') {
      if (process.argv[2] === 'acp') console.log(JSON.stringify({
        jsonrpc:'2.0', method:'session/update', params:{sessionId:'external',
          update:{sessionUpdate:'user_message_chunk', content:msg.params.prompt.at(-1)}}
      }))
      reply({stopReason:'end_turn'})
    }
  }
})
`, { mode: 0o700 })
  const result = await adapters[kind]().spawnStructured({
    sessionId: 's', workspaceId: 'w', cwd: dir, commandOverride: command, attachmentDir: dir
  })
  if (!result.ok) throw new Error(result.error.message)
  session = result.value
  const events: AgentEvent[] = []
  session.onEvent(e => events.push(e))
  const image: ResolvedChatAttachment = {
    id: '1', name: 'a.png', mimeType: 'image/png', kind: 'image', size: 3, path: join(dir, '1')
  }
  writeFileSync(image.path, 'abc')
  return { live: session, events, image }
}

it.each(['acp', 'antigravity', 'claude'] as const)('%s delivers blocks and publishes only original text and metadata', async kind => {
  const embeddedContext = kind === 'antigravity'
  const { live, events, image } = await fixture(kind, { image: true, embeddedContext })
  expect(events.find(e => e.type === 'agent.detected')?.attachmentCapabilities).toEqual({ images: true, files: true })
  const file: ResolvedChatAttachment = {
    id: '2', name: 'src.ts', mimeType: 'text/typescript', kind: 'file', size: 6, path: join(dir, '2')
  }
  writeFileSync(file.path, '秘密')
  const pdf = { ...file, id: '3', name: 'a.pdf', path: join(dir, '3'), mimeType: 'application/pdf' }
  const large = { ...file, id: '4', path: join(dir, '4'), size: 300000 }
  const second = { ...image, id: '5', path: join(dir, '5') }
  writeFileSync(second.path, 'xyz')
  const attachments = [image, second, file, pdf, large]
  expect((await live.sendTurn('plain')).ok).toBe(true)
  expect((await live.sendTurn('', { attachments: [image] })).ok).toBe(true)
  expect((await live.sendTurn(' inspect ', { attachments })).ok).toBe(true)
  if (kind !== 'claude') {
    await vi.waitFor(() => expect(events.filter(e => e.type === 'turn.finished')).toHaveLength(3))
  }
  const meta = attachments.map(({ path, ...rest }) => rest)
  expect(events.filter(e => e.type === 'turn.started')).toStrictEqual([
    { type: 'turn.started', turnId: expect.any(String), userPrompt: 'plain' },
    { type: 'turn.started', turnId: expect.any(String), userPrompt: '', attachments: [meta[0]] },
    { type: 'turn.started', turnId: expect.any(String), userPrompt: ' inspect ', attachments: meta }
  ])
  const frames = () => readFileSync(join(dir, 'frames'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  await vi.waitFor(() => expect(frames()).toHaveLength(3))
  const [plain, only, mixed] = frames()
  const args = JSON.parse(readFileSync(join(dir, 'args'), 'utf8'))
  const guide = { type: 'text', text: expect.stringMatching(/\S/) }
  const text = { type: 'text', text: ' inspect ' }
  const inline = { type: 'text', text: 'File: src.ts (text/typescript)\n秘密' }
  if (kind === 'claude') {
    expect(args.slice(-2)).toEqual(['--add-dir', dir])
    expect(plain).toEqual({ type: 'user', message: { role: 'user', content: 'plain' } })
    const block = (data: string) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } })
    expect(only.message.content).toEqual([block('YWJj'), guide])
    expect(mixed.message.content).toEqual([
      block('YWJj'), block('eHl6'), inline,
      ...[pdf, large].map(a => ({ type: 'text', text: expect.stringContaining('Read tool to read ' + a.name + ' at: ' + a.path) })),
      text
    ])
  } else {
    expect(args).toEqual(embeddedContext ? ['acp', '--add-dir', dir] : [])
    expect(plain.params.prompt).toEqual([{ type: 'text', text: 'plain' }])
    const block = (data: string) => ({ type: 'image', mimeType: 'image/png', data })
    expect(only.params.prompt).toEqual([guide, block('YWJj')])
    expect(mixed.params.prompt).toEqual([
      text, block('YWJj'), block('eHl6'),
      embeddedContext ? { type: 'resource', resource: { uri: pathToFileURL(file.path).href, mimeType: file.mimeType, text: '秘密' } } : inline,
      ...[pdf, large].flatMap(a => [
        { type: 'resource_link', uri: pathToFileURL(a.path).href, name: a.name, mimeType: a.mimeType, size: a.size },
        { type: 'text', text: expect.stringContaining(a.path) }
      ])
    ])
  }
})

it.each(['acp', 'antigravity'] as const)('%s rejects images before starting a turn without image capability', async kind => {
  const { live, events, image } = await fixture(kind, kind === 'acp' ? { image: false } : undefined)
  expect(events.find(e => e.type === 'agent.detected')?.attachmentCapabilities).toEqual({ images: false, files: true })
  expect(await live.sendTurn('', { attachments: [image] })).toMatchObject({
    ok: false, error: { code: 'INVALID_ARGUMENT', message: expect.stringContaining('image') }
  })
  expect(events.some(e => e.type === 'turn.started')).toBe(false)
})
