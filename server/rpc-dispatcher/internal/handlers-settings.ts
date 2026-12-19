import { createHarborError, RPC_METHOD, type DefaultsRow } from '@harbor/contracts'
import { rpcErr, rpcOk, type DispatcherContext, type RpcMethodTable } from './rpc-helpers.js'

export function createSettingsHandlers({ deps }: DispatcherContext): RpcMethodTable {
  const { defaults, botService, agentSupervisor, eventBus } = deps
  const options = async (kind?: string) => await deps.modelOptions?.(kind) ?? []
  return {
    [RPC_METHOD.SETTINGS_READ]: async ({ id }) => {
      if (!defaults) return rpcErr(id, createHarborError('UNAVAILABLE', 'Settings unavailable'))
      const modelOptions = await options()
      const codex = modelOptions.find(option => option.kind === 'codex')?.models ?? []
      return rpcOk(id, { codex, modelOptions, rows: defaults.list() })
    },
    [RPC_METHOD.SETTINGS_SAVE]: async ({ id, params }) => {
      if (!defaults) return rpcErr(id, createHarborError('UNAVAILABLE', 'Settings unavailable'))
      const row = params as unknown as DefaultsRow // validated by guardRequests
      const { agent, modelAgent, model, effort } = row.values
      const invalid = () => rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Unsupported agent or model selection'))
      if (agent && !(await agentSupervisor.catalog()).some(a => a.kind === agent && a.supportsStructured)) return invalid()
      if (!!model !== !!modelAgent || (model && agent && agent !== modelAgent)) return invalid()
      const option = modelAgent && (await options(modelAgent)).find(item => item.kind === modelAgent)
      if (modelAgent && !option) return invalid()
      if (option && option.input === 'catalog') {
        const entry = option.models.find(m => m.name === model)
        if (!entry || (effort && !entry.levels.includes(effort))) return invalid()
      } else if (effort) return invalid()
      const targetBot = row.scope === 'bot' ? botService?.get(row.id) : undefined
      const exists = row.scope === 'global' ? row.id === '' : Boolean(targetBot)
      if (!exists) return rpcErr(id, createHarborError('NOT_FOUND', 'Settings target unavailable'))
      if (!defaults.save(row)) return rpcErr(id, createHarborError('CONFLICT', 'Settings changed on another device'))
      if (targetBot && targetBot.safetyMode !== row.values.safetyMode) {
        await botService?.update({
          botId: targetBot.botId,
          name: targetBot.name,
          purpose: targetBot.purpose,
          safetyMode: row.values.safetyMode ?? 'inherit'
        })
      }
      eventBus.publish({ kind: 'settings', payload: { type: 'settings.changed' } })
      return rpcOk(id, { ...row, version: row.version + 1 })
    }
  }
}
