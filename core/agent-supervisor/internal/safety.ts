import { createHarborError, err, ok, type BotRecord, type Result, type SessionRecord } from '@harbor/contracts'
import type { ActiveStructuredHandle } from './types.js'

export function safetyMode(bot: BotRecord | undefined, session: Pick<SessionRecord, 'agentKind' | 'createdByBotId' | 'botId' | 'launch'>) {
  if (!session.createdByBotId && !session.botId) return
  if (session.createdByBotId && session.launch?.restrictWorker) return 'default'
  if (!bot) return session.agentKind === 'antigravity' ? 'default' : undefined
  const worker = session.createdByBotId && bot.workerSafetyMode
  const mode = worker && worker !== 'inherit' ? worker : bot.safetyMode
  if (mode === 'default' || mode === 'auto') return mode
  // Legacy Bot sessions used Antigravity Auto. Other adapters keep native permissions.
  return session.agentKind === 'antigravity' ? 'auto' : undefined
}

export async function applySafety(handle: ActiveStructuredHandle, mode: ReturnType<typeof safetyMode>): Promise<Result<void>> {
  if (!mode || handle.appliedMode === mode) return ok(undefined)
  const live = handle.liveSession
  const failure = (detail: string) => err(createHarborError('CONFLICT',
    `${live.agentKind} 无法应用执行权限 ${mode}，请检查 Bot 设置。 ${detail}`))
  if (!live.setConfigOption) return failure('Agent 不支持切换模式')
  try {
    const result = await live.setConfigOption('mode', mode)
    if (!result.ok) return failure(result.error.message)
    if (!result.value.some(o => o.id === 'mode' && o.currentValue === mode))
      return failure('Agent 未确认该模式')
    handle.appliedMode = mode
    return ok(undefined)
  } catch (error) {
    return failure(String(error))
  }
}
