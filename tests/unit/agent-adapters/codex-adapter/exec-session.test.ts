import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { AgentEvent, IStructuredAgentSession } from '@harbor/contracts'
import { createCodexAdapter } from '../../../../agent-adapters/codex-adapter/index.js'

let live: IStructuredAgentSession | undefined
let dir: string
afterEach(async () => {
  await live?.stop()
  live = undefined
  rmSync(dir, { recursive: true, force: true })
})

async function fixture(initialPrompt?: string, models?: unknown[], isBotHome = false, defaults?: { model?: string; effort?: string; attachmentDir?: string }) {
  dir = mkdtempSync(join(tmpdir(), 'harbor-exec-'))
  if (models) writeFileSync(join(dir, 'models_cache.json'), JSON.stringify({ models }))
  const command = join(dir, 'codex')
  writeFileSync(command, '#!' + process.execPath + '\n' + `
if (process.argv.includes('--version')) { console.log('codex-cli 0.109.0'); process.exit(0) }
const fs = require('fs')
fs.appendFileSync('started', JSON.stringify(process.argv.slice(2))+'\\n')
const prompt = fs.readFileSync(0, 'utf8')
const emit = value => console.log(JSON.stringify(value))
console.error('Reading prompt from stdin...')
if (prompt === 'fail') { console.error('offline failure'); process.exit(2) }
emit({type:'thread.started',thread_id:'thread-42'})
emit({type:'turn.started'})
if (prompt === 'hang') setInterval(() => {}, 1000)
else {
  emit({type:'item.completed',item:{type:'agent_message',id:'repeat',text:prompt}})
  emit({type:'turn.completed',usage:{input_tokens:1,output_tokens:2}})
}
`, { mode: 0o700 })
  const result = await createCodexAdapter().spawnStructured({
    ...defaults, commandOverride: command, isBotHome, env: { CODEX_HOME: dir }, sessionId: 's', workspaceId: 'w', cwd: dir, initialPrompt
  })
  if (!result.ok) throw new Error(result.error.message)
  live = result.value
  const events: AgentEvent[] = []
  live.onEvent(e => events.push(e))
  const finished = () => events.filter(e => e.type === 'turn.finished')
  const wait = (n: number) => vi.waitFor(() => expect(finished()).toHaveLength(n), { timeout: 3500 })
  return { session: live, events, finished, wait }
}

it('starts blank sessions lazily, sends exactly one raw prompt through EOF and resumes the bound thread', async () => {
  const { session, events, wait } = await fixture()
  expect(existsSync(join(dir, 'started'))).toBe(false)
  const prompt = '--leading flag\n中文 and "quotes"'
  const first = session.sendTurn(prompt)
  expect((await session.sendTurn('duplicate')).ok).toBe(false)
  expect((await first).ok).toBe(true)
  await wait(1)
  expect((await session.sendTurn('next')).ok).toBe(true)
  await wait(2)
  const commands = readFileSync(join(dir, 'started'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(commands).toEqual([['exec', '--json', '-'], ['exec', 'resume', '--json', '--', 'thread-42', '-']])
  expect(events.filter(e => e.type === 'turn.started').map(e => e.userPrompt)).toEqual([prompt, 'next'])
  expect(events.filter(e => e.type === 'message.delta').map(e => e.delta)).toEqual([prompt, 'next'])
  expect(events.filter(e => e.type === 'agent.exited')).toHaveLength(0)
  expect(events.at(-1)).toMatchObject({ type: 'session.status', status: 'idle' })
})

it('finishes early exits and interrupts without an endless pending turn or an automatic retry', async () => {
  const { session, wait, finished } = await fixture('fail')
  await wait(1)
  expect(finished()[0]).toMatchObject({ outcome: 'failed', errorMessage: expect.stringContaining('offline failure') })
  expect((await session.sendTurn('hang')).ok).toBe(true)
  expect((await session.sendTurn('', { interrupt: true })).ok).toBe(true)
  await wait(2)
  expect(finished()[1]).toMatchObject({ outcome: 'interrupted' })
  expect((await session.sendTurn('after-interrupt')).ok).toBe(true)
  await wait(3)
  expect(finished()[2]).toMatchObject({ outcome: 'completed' })
  await session.stop()
  expect((await session.sendTurn('after-stop')).ok).toBe(false)
})

it('applies catalog choices on exec and resume, resetting incompatible effort on model change', async () => {
  const { session, events, wait } = await fixture(undefined, [
    { slug: 'first', visibility: 'list', supported_reasoning_levels: [{ effort: 'high' }] },
    { slug: 'second', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }] },
    { slug: 'private', visibility: 'hide' }
  ])
  expect(events.find(e => e.type === 'config.updated')).toBeDefined()
  const set = session.setConfigOption!
  expect((await set('model', 'private')).ok).toBe(false)
  expect((await set('model', 'first')).ok).toBe(true)
  expect((await set('thought_level', 'high')).ok).toBe(true)
  await session.sendTurn('one')
  expect((await set('model', 'second')).ok).toBe(false)
  await wait(1)
  await session.sendTurn('two')
  await wait(2)
  expect((await set('model', 'second')).ok).toBe(true)
  expect((await set('thought_level', 'high')).ok).toBe(false)
  await session.sendTurn('three')
  await wait(3)
  const calls = readFileSync(join(dir, 'started'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const flags = ['--model', 'first', '--effort', 'high']
  expect(calls).toEqual([
    ['exec', '--json', ...flags, '-'],
    ['exec', 'resume', '--json', ...flags, '--', 'thread-42', '-'],
    ['exec', 'resume', '--json', '--model', 'second', '--', 'thread-42', '-']
  ])
})

it('allows the managed bot home outside Git for both initial and resumed turns', async () => {
  const { session, wait } = await fixture(undefined, undefined, true)
  await session.sendTurn('first')
  await wait(1)
  await session.sendTurn('second')
  await wait(2)
  const calls = readFileSync(join(dir, 'started'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(calls).toEqual([
    ['exec', '--json', '--skip-git-repo-check', '-'],
    ['exec', 'resume', '--json', '--skip-git-repo-check', '--', 'thread-42', '-']
  ])
})

it('applies the configured model and reasoning level before the first prompt', async () => {
  const { wait } = await fixture('first', [
    { slug: 'chosen', visibility: 'list', supported_reasoning_levels: [{ effort: 'high' }] }
  ], false, { model: 'chosen', effort: 'high' })
  await wait(1)
  expect(JSON.parse(readFileSync(join(dir, 'started'), 'utf8'))).toEqual([
    'exec', '--json', '--model', 'chosen', '--effort', 'high', '-'
  ])
})

it('passes per-turn images to lazy exec and resume, keeping attachment prompts private', async () => {
  const { session, events, wait } = await fixture(undefined, undefined, false, { attachmentDir: '/session/files' })
  expect(existsSync(join(dir, 'started'))).toBe(false)
  expect(events.find(e => e.type === 'agent.detected')?.attachmentCapabilities).toEqual({ images: true, files: true })
  const image = { id: '1', kind: 'image' as const, name: 'a.png', mimeType: 'image/png', size: 3, path: join(dir, 'a.png') }
  const second = { ...image, id: '2', path: join(dir, 'b.png') }
  const file = { id: '3', kind: 'file' as const, name: 'a.md', mimeType: 'text/markdown', size: 6, path: join(dir, 'a.md') }
  writeFileSync(file.path, 'secret')
  const pdf = { ...file, id: '4', mimeType: 'application/pdf', path: join(dir, 'a.pdf') }
  const large = { ...file, id: '5', size: 300000, path: join(dir, 'large') }
  const attachments = [second, file, pdf, large]
  expect((await session.sendTurn('', { attachments: [image, second] })).ok).toBe(true)
  await wait(1)
  expect((await session.sendTurn(' inspect ', { attachments })).ok).toBe(true)
  await wait(2)
  const calls = readFileSync(join(dir, 'started'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(calls).toEqual([
    ['exec', '--json', '-i', image.path, '-i', second.path, '--', '-'],
    ['exec', 'resume', '--json', '-i', second.path, '--', 'thread-42', '-']
  ])
  const meta = [image, ...attachments].map(({ path, ...rest }) => rest)
  expect(events.filter(e => e.type === 'turn.started')).toStrictEqual([
    { type: 'turn.started', turnId: 'codex-turn-1', userPrompt: '', attachments: meta.slice(0, 2) },
    { type: 'turn.started', turnId: 'codex-turn-2', userPrompt: ' inspect ', attachments: meta.slice(1) }
  ])
  const prompts = events.filter(e => e.type === 'message.delta').map(e => e.delta)
  expect(prompts[0]).toMatch(/\S/)
  for (const part of [' inspect ', 'secret', pdf.path, large.path]) expect(prompts[1]).toContain(part)
  expect(prompts[1]).not.toContain(second.path)
})

it('restricts decision turns on both exec and resume without carrying the policy into later turns', async () => {
  const { session, wait } = await fixture()
  for (const [index, readOnly] of [true, true, false].entries()) {
    expect((await session.sendTurn('inspect', { readOnly })).ok).toBe(true)
    await wait(index + 1)
  }
  const commands = readFileSync(join(dir, 'started'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const policy = ['-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"']
  expect(commands).toEqual([
    ['exec', '--json', ...policy, '-'],
    ['exec', 'resume', '--json', ...policy, '--', 'thread-42', '-'],
    ['exec', 'resume', '--json', '--', 'thread-42', '-']
  ])
})

it('maps all 5 permission tiers to native Codex CLI sandbox and approval flags via setConfigOption', async () => {
  const { session, events, wait } = await fixture()
  const cfg = events.find(
    (e): e is Extract<AgentEvent, { type: 'config.updated' }> => e.type === 'config.updated'
  )
  const modeOpt = cfg?.options.find((o) => o.id === 'mode')
  expect(modeOpt?.options.map((c) => c.value)).toEqual([
    'plan',
    'default',
    'accept-edits',
    'auto',
    'bypass'
  ])

  const tiers = ['plan', 'default', 'accept-edits', 'auto', 'bypass'] as const
  for (const [idx, tier] of tiers.entries()) {
    expect((await session.setConfigOption!('mode', tier)).ok).toBe(true)
    expect((await session.sendTurn(`turn-${tier}`)).ok).toBe(true)
    await wait(idx + 1)
  }

  const commands = readFileSync(join(dir, 'started'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as string[])
  expect(commands).toEqual([
    ['exec', '--json', '-c', 'sandbox_mode="read-only"', '-'],
    ['exec', 'resume', '--json', '-c', 'approval_policy="on-request"', '--', 'thread-42', '-'],
    [
      'exec',
      'resume',
      '--json',
      '-c',
      'sandbox_mode="workspace-write"',
      '-c',
      'approval_policy="on-request"',
      '--',
      'thread-42',
      '-'
    ],
    [
      'exec',
      'resume',
      '--json',
      '-c',
      'sandbox_mode="workspace-write"',
      '-c',
      'approval_policy="never"',
      '--',
      'thread-42',
      '-'
    ],
    [
      'exec',
      'resume',
      '--json',
      '--dangerously-bypass-approvals-and-sandbox',
      '--',
      'thread-42',
      '-'
    ]
  ])
})
