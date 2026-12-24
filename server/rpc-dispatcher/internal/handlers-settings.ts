import { homedir } from 'node:os'
import { isAbsolute, parse, resolve } from 'node:path'
import { createHarborError, RPC_METHOD, type DefaultsRow } from '@harbor/contracts'
import { endpoint, recheckAuthorization } from './requests.js'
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
  const options = async (kind?: string) => await deps.modelOptions?.(kind) ?? []
  return {
    [RPC_METHOD.SETTINGS_READ]: withRequiredDep(
      () => defaults,
      'Settings unavailable',
      async (store, { id, params }) => {
        const discover = (params as { discoverModels?: string } | undefined)?.discoverModels
        const modelOptions = await options()
        if (discover) {
          const index = modelOptions.findIndex(item => item.kind === discover && item.onDemand && item.input === 'catalog')
          if (index >= 0 && !modelOptions[index]!.models.length) {
            const found = (await options(discover)).find(item => item.kind === discover)
            if (found) modelOptions[index] = found
          }
        }
        const codex = modelOptions.find(option => option.kind === 'codex')?.models ?? []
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
      let cleanedResourceRoots: string[] | undefined
      if (row.values.resourceRoots !== undefined) {
        if (row.scope !== 'global') {
          return rpcErr(id, createHarborError('INVALID_ARGUMENT', '授权资源目录仅支持全局配置'))
        }
        const seenRoots = new Set<string>()
        cleanedResourceRoots = []
        for (const entry of row.values.resourceRoots) {
          const trimmed = entry.trim()
          if (!trimmed || trimmed.includes('\0')) {
            return rpcErr(id, createHarborError('INVALID_ARGUMENT', '授权资源目录路径无效'))
          }
          const expanded = trimmed === '~' || trimmed.startsWith('~/')
            ? homedir() + trimmed.slice(1) : trimmed
          const resolved = resolve(expanded)
          if (!isAbsolute(expanded) || resolved === parse(resolved).root) {
            return rpcErr(id, createHarborError('INVALID_ARGUMENT', `请选择有效的绝对目录或 ~/ 路径，不能授权文件系统根目录：${trimmed}`))
          }
          if (!seenRoots.has(trimmed)) {
            seenRoots.add(trimmed)
            cleanedResourceRoots.push(trimmed)
          }
        }
      }
      const normalizedRow: DefaultsRow = cleanedResourceRoots !== undefined
        ? {
            ...row,
            values: cleanedResourceRoots.length > 0
              ? { ...row.values, resourceRoots: cleanedResourceRoots }
              : (() => {
                  const rest = { ...row.values }
                  delete rest.resourceRoots
                  return rest
                })()
          }
        : row
      const native = normalizedRow.values.nativeLaunchMode
      if (native) {
        if (normalizedRow.values.safetyMode || (agent && native.agent !== agent) ||
            (targetBot && !agent && native.agent !== targetBot.agentKind)) return invalid()
        const target = (await agentSupervisor.catalog()).find(item => item.kind === native.agent)
        if (!target?.nativeLaunchModes?.some(mode => mode.value === native.value && !mode.disabled)) {
          return rpcErr(id, createHarborError('INVALID_ARGUMENT', '该引擎未声明支持此启动模式，请在运行时选择'))
        }
      }
      const prevRow = store.list().find(r => r.scope === normalizedRow.scope && r.id === normalizedRow.id)
      const prevRoots = prevRow?.values.resourceRoots ?? []
      const nextRoots = normalizedRow.values.resourceRoots ?? []
      const resourceRootsChanged =
        prevRoots.length !== nextRoots.length || prevRoots.some((r, idx) => r !== nextRoots[idx])
      const isAddingResourceRoots = nextRoots.some((r) => !prevRoots.includes(r))
      const isEnablingBypass = normalizedRow.values.safetyMode === 'bypass'
      const isLeavingBypass = prevRow?.values.safetyMode === 'bypass' && !isEnablingBypass
      if (isEnablingBypass) {
        if (endpoint(conn) === 'device' && !conn.fullTrust) {
          return rpcErr(id, createHarborError('UNAUTHORIZED', 'Remote devices cannot enable bypass mode'))
        }
      }
      if (resourceRootsChanged && endpoint(conn) === 'device' && !conn.fullTrust) {
        return rpcErr(id, createHarborError('UNAUTHORIZED', 'Remote devices cannot modify authorized resource roots'))
      }
      if ((isEnablingBypass || isAddingResourceRoots) && securityAudit) {
        await securityAudit.record({
          actionClass: 'privilege_increase',
          category: 'settings',
          action: isEnablingBypass ? 'settings.save.bypass' : 'settings.save.resource_roots',
          outcome: 'allowed',
          subject: auditSubjectForConn(conn),
          target: normalizedRow.scope === 'global' ? 'settings:global' : `bot:${normalizedRow.id}`,
          meta: {
            scope: normalizedRow.scope,
            ...(isEnablingBypass ? { safetyMode: normalizedRow.values.safetyMode } : {}),
            ...(resourceRootsChanged ? { resourceRootsCount: nextRoots.length } : {}),
            version: normalizedRow.version
          }
        })
        const denied = recheckAuthorization(conn, RPC_METHOD.SETTINGS_SAVE, params, deps)
        if (denied) return rpcErr(id, denied)
      }
      if (!store.save(normalizedRow)) return rpcErr(id, createHarborError('CONFLICT', 'Settings changed on another device'))
      if (targetBot && targetBot.safetyMode !== normalizedRow.values.safetyMode) {
        await botService?.update({
          botId: targetBot.botId,
          name: targetBot.name,
          purpose: targetBot.purpose,
          safetyMode: normalizedRow.values.safetyMode ?? 'inherit'
        })
      }
      if (!isEnablingBypass && !isAddingResourceRoots && securityAudit) {
        await securityAudit.record({
          actionClass: isLeavingBypass ? 'privilege_reduction' : 'informational',
          category: 'settings',
          action: 'settings.save',
          outcome: 'allowed',
          subject: auditSubjectForConn(conn),
          target: normalizedRow.scope === 'global' ? 'settings:global' : `bot:${normalizedRow.id}`,
          meta: {
            scope: normalizedRow.scope,
            safetyMode: normalizedRow.values.safetyMode ?? null,
            agent: normalizedRow.values.agent ?? null,
            ...(resourceRootsChanged ? { resourceRootsCount: nextRoots.length } : {}),
            version: normalizedRow.version
          }
        })
      }
      eventBus.publish({ kind: 'settings', payload: { type: 'settings.changed' } })
      return rpcOk(id, { ...normalizedRow, version: normalizedRow.version + 1 })
      }
    )
  }
}
