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
  expect(fixes[0]?.evidence).toContain('upstream/main')
  expect(fixes[0]?.after).toBeUndefined()
  const negative = await reviewMemory(original.replace('快进', '禁止快进'), projects)
  expect(negative[0]).toMatchObject({ kind: 'policy', after: undefined })
  const input = { bot: 'bot', action: 'repair', version: note.version, fixes: [fixes[1]!.id] } as const
  const repair = () => prepareRepair(home, note, { ...input, fixes: [...input.fixes] }, projects)
  expect((await read()).text).toBe(original)
  const text = await repair()
  expect(text).toBe(original.replace('- test\n- test', '- test'))
  await writeFile(policy, 'Rules changed')
  await expect(prepareRepair(home, note, { ...input, fixes: [fixes[0]!.id] }, projects)).rejects.toThrow(/Review changed/)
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

it('can undo two successive repairs, including after revisiting a previously repaired version', async () => {
  const home = await mkdtemp(join(tmpdir(), 'repair-'))
  onTestFinished(() => rm(home, { recursive: true, force: true }))
  const original = '- a\n- a\n- b\n- b\n'
  await writeFile(join(home, 'MEMORY.md'), original)
  let note = await manageBotTopicNote(home, { action: 'read' })
  const apply = async (action: 'repair' | 'restore') => {
    const fixes = (await reviewMemory(note.text, [])).slice(0, 1).map(f => f.id)
    const text = await prepareRepair(home, note, { bot: 'b', action, version: note.version, fixes }, [])
    note = await manageBotTopicNote(home, { action: 'save', text, version: note.version })
    return text
  }
  const intermediate = await apply('repair')
  expect(await apply('repair')).toBe('- a\n- b\n')
  expect(await apply('restore')).toBe(intermediate)
  expect(await apply('restore')).toBe(original)
  expect(await hasRepairBackup(home, note)).toBe(false)
  expect(await apply('repair')).toBe(intermediate)
})
