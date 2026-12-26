import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { hasRepairBackup, manageBotTopicNote, prepareRepair, reviewMemory } from '../../../../core/bot/index.js'

it('reviews only the referenced registered project, rechecks evidence, backs up and restores selected fixes', async () => {
  const home = await mkdtemp(join(tmpdir(), 'repair-'))
  onTestFinished(() => rm(home, { recursive: true, force: true }))
  const projects = [{ path: home }]
  const policy = join(home, 'AGENTS.md')
  await writeFile(policy, '向 origin 推送并向 upstream/main 提 PR')
  const original = '- 见 [AGENTS.md](file://' + policy + ')，快进合入 main\n- test\n- test\n'
  await writeFile(join(home, 'MEMORY.md'), original)
  const read = () => manageBotTopicNote(home, { action: 'read' })
  const note = await read()
  const fixes = await reviewMemory(note.text, projects)
  expect(fixes.map(f => f.kind)).toEqual(['policy', 'duplicate'])
  expect(fixes[0]?.after).toContain('upstream/main')
  const input = { bot: 'bot', action: 'repair', version: note.version, fixes: [fixes[0]!.id] } as const
  const repair = () => prepareRepair(home, note, { ...input, fixes: [...input.fixes] }, projects)
  expect((await read()).text).toBe(original)
  const text = await repair()
  expect(text).toContain('- test\n- test')
  await writeFile(policy, 'Rules changed')
  await expect(repair()).rejects.toThrow(/Review changed/)
  const updated = await manageBotTopicNote(home, { action: 'save', text, version: note.version })
  expect(await hasRepairBackup(home, updated)).toBe(true)
  await expect(prepareRepair(home, updated, { bot: 'bot', action: 'restore', version: note.version }, projects)).rejects.toThrow(/changed/)
  expect(await prepareRepair(home, updated, { bot: 'bot', action: 'restore', version: updated.version }, projects)).toBe(original)
})

it('preserves fenced examples, pending suggestions and unverified historical evidence', async () => {
  const fixes = await reviewMemory([
    '~~~', '- test', '- test', '~~~', '- [ ] test', '- [ ] test',
    '- [x]checked', '- commit abc1234', '- [file](file:///no/project/AGENTS.md)'
  ].join('\n'), [])
  expect(fixes.map(f => f.kind)).toEqual(['format', 'history', 'path'])
  expect(fixes.map(f => f.after)).toEqual(['- [x] checked', undefined, undefined])
})
