import { createHarborError, err, ok, RPC_METHOD } from '@harbor/contracts'
import { afterEach, expect, it, vi } from 'vitest'
import { sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'
import { useBotsStore } from '../../../../frontend/state-bots/index.js'

afterEach(() => {
  vi.restoreAllMocks()
  useBotsStore.getState().reset()
})

const bot = {
  botId: 'a', name: 'A', purpose: '', homePath: '/a', agentKind: 'generic',
  createdAtMs: 1, updatedAtMs: 1
}

it('saves only profile fields and merges the response into a pending list without changing focus', async () => {
  const other = { ...bot, botId: 'b', mainSessionId: 's2' }
  const updated = { ...bot, name: 'Second', purpose: 'New role', updatedAtMs: 2 }
  useBotsStore.setState({ bots: [bot, other], activeBotId: other.botId })
  const call = vi.spyOn(sharedProtocolClient, 'call')
    .mockResolvedValueOnce(ok(updated))
    .mockResolvedValueOnce(ok([bot, other]))
  const { updateBot, loadBots } = useBotsStore.getState()
  const editing = updateBot(updated)
  const loading = loadBots()
  expect(call).toHaveBeenCalledWith(RPC_METHOD.BOT_UPDATE, { botId: bot.botId, name: 'Second', purpose: 'New role' })
  expect(useBotsStore.getState().updatingByBot[bot.botId]).toBe(true)
  expect(await editing).toEqual(updated)
  expect(await loading).toBe(true)
  expect(useBotsStore.getState()).toMatchObject({
    bots: [updated, other], activeBotId: other.botId, updatingByBot: { a: false }
  })
})

it('does not let late profile or memory responses undo newer broadcasts or resurrect a removed Bot', async () => {
  const newer = { ...bot, name: 'Remote change', updatedAtMs: 5 }
  const memory = { botId: bot.botId, soulMarkdown: '', memoryMarkdown: 'text', noteFiles: [] }
  useBotsStore.setState({ bots: [bot], activeBotId: bot.botId })
  vi.spyOn(sharedProtocolClient, 'call')
    .mockResolvedValueOnce(ok(bot))
    .mockResolvedValueOnce(ok(newer))
    .mockResolvedValueOnce(ok(memory))
    .mockResolvedValueOnce(ok(memory))
  const { updateBot, loadMemory, saveMemory, applyBotEvent } = useBotsStore.getState()
  const stale = updateBot(bot)
  applyBotEvent({ type: 'bot.updated', bot: newer })
  await stale
  expect(useBotsStore.getState().bots).toEqual([newer])
  const late = [updateBot(newer), loadMemory(bot.botId), saveMemory({ botId: bot.botId, memoryMarkdown: 'text' })]
  applyBotEvent({ type: 'bot.removed', botId: bot.botId })
  expect(await Promise.all(late)).toEqual([null, null, null])
  expect(useBotsStore.getState()).toMatchObject({ bots: [], activeBotId: null, memoryByBot: {} })
})

it('rejects failed or mismatched saves and ignores the previous connection after reconnect', async () => {
  useBotsStore.setState({ bots: [bot] })
  vi.spyOn(sharedProtocolClient, 'call')
    .mockResolvedValueOnce(err(createHarborError('INVALID_ARGUMENT', 'Name missing')))
    .mockResolvedValueOnce(ok({ ...bot, botId: 'other' }))
    .mockResolvedValueOnce(ok({ ...bot, name: 'Old connection' }))
  const { updateBot } = useBotsStore.getState()
  expect(await updateBot(bot)).toBeNull()
  expect(useBotsStore.getState().error).toBe('Name missing')
  expect(await updateBot(bot)).toBeNull()
  expect(useBotsStore.getState().error).toContain('bot.update')
  const late = updateBot(bot)
  const snapshot = sharedProtocolClient.getConnectionSnapshot()
  vi.spyOn(sharedProtocolClient, 'getConnectionSnapshot').mockReturnValue({ ...snapshot })
  expect(await late).toBeNull()
  expect(useBotsStore.getState()).toMatchObject({ bots: [bot], updatingByBot: { a: false } })
})

it('merges newer bot updates and removals with the winning list response', async () => {
  const latest = { ...bot, name: 'Renamed' }
  vi.spyOn(sharedProtocolClient, 'call')
    .mockResolvedValueOnce(ok([]))
    .mockResolvedValueOnce(ok({ bots: [bot, { ...bot, botId: 'b', mainSessionId: 's2' }] }))
  const { loadBots, applyBotEvent } = useBotsStore.getState()
  const old = loadBots()
  const current = loadBots()
  applyBotEvent({ type: 'bot.updated', bot: latest })
  applyBotEvent({ type: 'bot.removed', botId: 'b' })
  expect(await old).toBe(false)
  expect(await current).toBe(true)
  expect(useBotsStore.getState()).toMatchObject({ bots: [latest], loadingBots: false })
})

it('rejects incomplete bot records and ignores a previous connection after reconnect', async () => {
  useBotsStore.setState({ bots: [bot] })
  vi.spyOn(sharedProtocolClient, 'call')
    .mockResolvedValueOnce(ok([{ ...bot, agentKind: null }]))
    .mockResolvedValueOnce(ok([]))
  const { loadBots } = useBotsStore.getState()
  expect(await loadBots()).toBe(false)
  const old = loadBots()
  const snapshot = sharedProtocolClient.getConnectionSnapshot()
  vi.spyOn(sharedProtocolClient, 'getConnectionSnapshot').mockReturnValue({ ...snapshot })
  expect(await old).toBe(false)
  expect(useBotsStore.getState()).toMatchObject({ bots: [bot], loadingBots: false })
})

it('parses memory hashes and overriddenInstructionFiles, sends only dirty fields, and tracks BOT_MEMORY_CONFLICT', async () => {
  const snapshot = {
    botId: bot.botId,
    soulMarkdown: '# Soul',
    memoryMarkdown: '# Memory',
    soulHash: 'hash_soul_1',
    memoryHash: 'hash_mem_1',
    overriddenInstructionFiles: ['GEMINI.md'],
    noteFiles: ['arch.md'],
    noteSummaries: [{ fileName: 'arch.md', title: 'Architecture', updatedAtMs: 1234 }]
  }
  const updatedSnapshot = {
    ...snapshot,
    memoryMarkdown: '# Memory v2',
    memoryHash: 'hash_mem_2'
  }
  const call = vi.spyOn(sharedProtocolClient, 'call')
    .mockResolvedValueOnce(ok(snapshot))
    .mockResolvedValueOnce(
      err(
        createHarborError('BOT_MEMORY_CONFLICT', 'Bot memory changed on disk (memory)', {
          botId: bot.botId,
          conflictedFields: ['memory'],
          currentSoulHash: 'hash_soul_1',
          currentMemoryHash: 'hash_mem_disk'
        })
      )
    )
    .mockResolvedValueOnce(ok(updatedSnapshot))

  const { loadMemory, saveMemory, applyBotEvent } = useBotsStore.getState()
  const loaded = await loadMemory(bot.botId)
  expect(loaded).toEqual(snapshot)
  expect(useBotsStore.getState().memoryByBot[bot.botId]).toEqual(snapshot)

  // Save only dirty MEMORY.md with expectedMemoryHash -> triggers BOT_MEMORY_CONFLICT
  const conflictSave = await saveMemory({
    botId: bot.botId,
    memoryMarkdown: '# Memory v2',
    expectedMemoryHash: 'hash_mem_1'
  })
  expect(conflictSave).toBeNull()
  expect(call).toHaveBeenNthCalledWith(2, RPC_METHOD.BOT_SET_MEMORY, {
    botId: bot.botId,
    memoryMarkdown: '# Memory v2',
    expectedMemoryHash: 'hash_mem_1'
  })
  expect(useBotsStore.getState().error).toBeNull()
  expect(useBotsStore.getState().memoryConflictByBot[bot.botId]).toEqual({
    botId: bot.botId,
    message: 'Bot memory changed on disk (memory)',
    conflictedFields: ['memory'],
    currentSoulHash: 'hash_soul_1',
    currentMemoryHash: 'hash_mem_disk'
  })

  // Explicit overwrite with updated hash succeeds and clears conflict
  const forced = await saveMemory({
    botId: bot.botId,
    memoryMarkdown: '# Memory v2',
    expectedMemoryHash: 'hash_mem_disk'
  })
  expect(forced).toEqual(updatedSnapshot)
  expect(useBotsStore.getState().memoryConflictByBot[bot.botId]).toBeNull()

  // Removing bot also clears conflict state cleanly
  useBotsStore.setState({
    memoryConflictByBot: {
      [bot.botId]: { botId: bot.botId, message: 'conflict', conflictedFields: ['soul'] }
    }
  })
  applyBotEvent({ type: 'bot.removed', botId: bot.botId })
  expect(useBotsStore.getState().memoryConflictByBot[bot.botId]).toBeUndefined()
})

it('does not infer plugin state from catalog error messages', async () => {
  useBotsStore.setState({ bots: [bot], activeBotId: bot.botId })
  vi.spyOn(sharedProtocolClient, 'call')
    .mockResolvedValueOnce(err(createHarborError('UNAVAILABLE', 'Disconnected')))
    .mockResolvedValueOnce(err(createHarborError('UNAVAILABLE', 'Orchestration unavailable. No work queued.')))
  const { loadBots } = useBotsStore.getState()
  expect(await loadBots()).toBe(false)
  expect(await loadBots()).toBe(false)
  expect(useBotsStore.getState()).toMatchObject({ bots: [bot], error: 'Orchestration unavailable. No work queued.' })
})
