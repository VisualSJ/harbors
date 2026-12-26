import { createHarborError, RPC_METHOD, type DefaultsRow } from '@harbor/contracts'
import { recheckAuthorization } from './requests.js'
import {
  auditSubjectForConn,
  rpcErr,
  rpcOk,
  withRequiredDep,
  type DispatcherContext,
  type RpcMethodTable
} from './rpc-helpers.js'

export function createSettingsHandlers({ deps }: DispatcherContext): RpcMethodTable {
  const { defaults, botService, agentSupervisor, eventBus, securityAudit } = deps
  const options = async (kind?: string) => (await deps.modelOptions?.(kind)) ?? []
  return {
    [RPC_METHOD.SETTINGS_READ]: withRequiredDep(
      () => defaults,
      'Settings unavailable',
      async (store, { id, params }) => {
        const discover = (params as { discoverModels?: string } | undefined)?.discoverModels
        const modelOptions = await options()
        if (discover) {
          const index = modelOptions.findIndex(
            (item) => item.kind === discover && item.onDemand && item.input === 'catalog'
          )
          if (index >= 0 && !modelOptions[index]!.models.length) {
            const found = (await options(discover)).find((item) => item.kind === discover)
            if (found) modelOptions[index] = found
          }
        }
        const codex = modelOptions.find((option) => option.kind === 'codex')?.models ?? []
        return rpcOk(id, { codex, modelOptions, rows: store.list() })
      }
    ),
    [RPC_METHOD.SETTINGS_SAVE]: withRequiredDep(
      () => defaults,
      'Settings unavailable',
      async (store, { id, params, conn }) => {
        const row = params as unknown as DefaultsRow // validated by guardRequests
        const { agent, modelAgent, model, effort } = row.values
        const invalid = () => rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Unsupported agent or model selection'))
        if (agent && !(await agentSupervisor.catalog()).some((a) => a.kind === agent && a.supportsStructured))
          return invalid()
        if (!!model !== !!modelAgent || (model && agent && agent !== modelAgent)) return invalid()
        const option = modelAgent && (await options(modelAgent)).find((item) => item.kind === modelAgent)
        if (modelAgent && !option) return invalid()
        if (option && option.input === 'catalog') {
          const entry = option.models.find((m) => m.name === model)
          if (!entry || (effort && !entry.levels.includes(effort))) return invalid()
        } else if (effort) return invalid()
        const targetBot = row.scope === 'bot' ? botService?.get(row.id) : undefined
        const exists = row.scope === 'global' ? row.id === '' : Boolean(targetBot)
        if (!exists) return rpcErr(id, createHarborError('NOT_FOUND', 'Settings target unavailable'))
        const native = row.values.nativeLaunchMode
        if (native) {
          if (
            row.values.safetyMode ||
            (agent && native.agent !== agent) ||
            (targetBot && !agent && native.agent !== targetBot.agentKind)
          )
            return invalid()
          const target = (await agentSupervisor.catalog()).find((item) => item.kind === native.agent)
          if (!target?.nativeLaunchModes?.some((mode) => mode.value === native.value && !mode.disabled)) {
            return rpcErr(
              id,
              createHarborError('INVALID_ARGUMENT', '该引擎未声明支持此启动模式，请在运行时选择')
            )
          }
        }
        const prevRow = store.list().find((r) => r.scope === row.scope && r.id === row.id)
        const isEnablingBypass = row.values.safetyMode === 'bypass'
        const isLeavingBypass = prevRow?.values.safetyMode === 'bypass' && !isEnablingBypass
        if (isEnablingBypass && securityAudit) {
          await securityAudit.record({
            actionClass: 'privilege_increase',
            category: 'settings',
            action: 'settings.save.bypass',
            outcome: 'allowed',
            subject: auditSubjectForConn(conn),
            target: row.scope === 'global' ? 'settings:global' : `bot:${row.id}`,
            meta: {
              scope: row.scope,
              safetyMode: row.values.safetyMode,
              version: row.version
            }
          })
          const denied = recheckAuthorization(conn, RPC_METHOD.SETTINGS_SAVE, params, deps)
          if (denied) return rpcErr(id, denied)
        }
        if (!store.save(row)) return rpcErr(id, createHarborError('CONFLICT', 'Settings changed on another device'))
        if (targetBot && targetBot.safetyMode !== row.values.safetyMode) {
          await botService?.update({
            botId: targetBot.botId,
            name: targetBot.name,
            purpose: targetBot.purpose,
            safetyMode: row.values.safetyMode ?? 'inherit'
          })
        }
        if (!isEnablingBypass && securityAudit) {
          await securityAudit.record({
            actionClass: isLeavingBypass ? 'privilege_reduction' : 'informational',
            category: 'settings',
            action: 'settings.save',
            outcome: 'allowed',
            subject: auditSubjectForConn(conn),
            target: row.scope === 'global' ? 'settings:global' : `bot:${row.id}`,
            meta: {
              scope: row.scope,
              safetyMode: row.values.safetyMode ?? null,
              agent: row.values.agent ?? null,
              version: row.version
            }
          })
        }
        eventBus.publish({ kind: 'settings', payload: { type: 'settings.changed' } })
        return rpcOk(id, { ...row, version: row.version + 1 })
      }
    )
  }
}
