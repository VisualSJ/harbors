import { createHarborError, RPC_METHOD, type DefaultsRow } from '@harbor/contracts'
import { rpcErr, rpcOk, type DispatcherContext, type RpcMethodTable } from './rpc-helpers.js'

export function createSettingsHandlers({ deps }: DispatcherContext): RpcMethodTable {
  const { defaults, workspaceService, botService, agentSupervisor, eventBus } = deps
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
      if (row.values.targetBranch && row.scope !== 'workspace')
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', '仅项目可设置交付目标分支'))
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
      const exists = row.scope === 'global' ? row.id === '' : row.scope === 'workspace'
        ? workspaceService.get(row.id) && row.id !== '__harbor_bots__' : botService?.get(row.id)
      if (!exists) return rpcErr(id, createHarborError('NOT_FOUND', 'Settings target unavailable'))
      if (!defaults.save(row)) return rpcErr(id, createHarborError('CONFLICT', 'Settings changed on another device'))
      eventBus.publish({ kind: 'settings', payload: { type: 'settings.changed' } })
      return rpcOk(id, { ...row, version: row.version + 1 })
    }
  }
}
