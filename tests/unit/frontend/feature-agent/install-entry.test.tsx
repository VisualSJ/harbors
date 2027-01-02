// @vitest-environment happy-dom
import { ok, type AgentPluginsResult } from '@harbor/contracts'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { setLocale, t } from '../../../../frontend/design-system/index.js'
import { AgentAdaptersPage, usagePlugin } from '../../../../frontend/feature-agent/index.js'
import { sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'
import { useAgentsStore } from '../../../../frontend/state-agents/index.js'

const View = usagePlugin.page.View
const snapshot: AgentPluginsResult = {
  catalog: [], rejected: [], agentsDir: '', linkedDirs: [], hostApiVersion: '1.0',
  harborVersion: '0.1.0', canManageLocal: false
}
let root: ReturnType<typeof createRoot>
const setPlugins = (data: AgentPluginsResult, error: string | null = null) =>
  useAgentsStore.setState({ pluginsByHost: { '': { snapshot: data, loading: false, error } } })

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  setLocale('zh')
  root = createRoot(document.body.appendChild(document.createElement('div')))
  useAgentsStore.getState().reset()
  vi.spyOn(sharedProtocolClient, 'call').mockResolvedValue(ok({ quotas: [] }))
  vi.spyOn(useAgentsStore.getState(), 'loadPlugins').mockResolvedValue()
})
afterEach(() => {
  act(() => root.unmount())
  vi.restoreAllMocks()
  useAgentsStore.getState().reset()
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

it('explains where to install and keeps the full workbench install entry available', async () => {
  setPlugins(snapshot)
  await act(async () => root.render(<View active />))
  expect(document.body.textContent).toContain('尚未安装 Agent 插件')
  expect(document.body.textContent).toContain('目标主机的完整工作台')
  expect(document.body.textContent).not.toContain('管理员')
  expect(document.querySelector('[aria-label="安装 Agent"]')).toBeNull()
  await act(async () => setPlugins({ ...snapshot, canManageLocal: true }))
  expect(document.querySelector('[aria-label="安装 Agent"]')).toBeTruthy()
  expect(document.body.textContent).not.toContain('完整工作台')
})

it('offers retry instead of treating a failed list read as an empty catalog', async () => {
  setPlugins(snapshot, '读取超时')
  await act(async () => root.render(<View active />))
  expect(document.body.textContent).toContain('读取超时')
  expect(document.body.textContent).not.toMatch(/尚未安装 Agent 插件|完整工作台/)
  const retry = [...document.querySelectorAll('v-button')].find(b => b.textContent.trim() === '重试')
  await act(async () => retry!.click())
  expect(useAgentsStore.getState().loadPlugins).toHaveBeenCalledTimes(2)
  expect(useAgentsStore.getState().loadPlugins).toHaveBeenLastCalledWith('')
})

it('distinguishes an unavailable installer from a scan failure in the dialog', async () => {
  setPlugins(snapshot)
  await act(async () => root.render(<AgentAdaptersPage installOnly target="" close={() => {}} status={() => {}} />))
  expect(document.body.textContent).toContain('目标主机的完整工作台')
  await act(async () => setPlugins(snapshot, '扫描超时'))
  expect(document.body.textContent).toContain('扫描超时')
  expect(document.body.textContent).not.toMatch(/完整工作台|没有匹配的 Agent/)
  await act(async () => document.querySelector<HTMLElement>('.hb-agent-shop__check')!.click())
  expect(useAgentsStore.getState().loadPlugins).toHaveBeenLastCalledWith('', { reload: false })
})

it('explains CLI installation without offering a local install action', async () => {
  setPlugins({ ...snapshot, catalog: [{
    kind: 'codex', displayName: 'Codex', description: '', defaultCommand: 'codex',
    supportsStructured: true, supportsPty: true, installed: false, resolvedBinaryPath: null, source: 'plugin'
  }] })
  await act(async () => root.render(<View active />))
  expect(document.body.textContent).toContain('当前入口不支持安装 CLI')
  expect([...document.querySelectorAll('v-button')].some(b => b.textContent.trim() === t('agent.install'))).toBe(false)
})

it('keeps the marketplace distinct from a failed read and a restricted entry', async () => {
  const available = { ...snapshot, canManageLocal: true }
  const check = vi.spyOn(useAgentsStore.getState(), 'checkPluginUpdates').mockResolvedValue(ok(available))
  setPlugins(available)
  await act(async () => root.render(<View active />))
  await act(async () => document.querySelector<HTMLElement>('[aria-label="安装 Agent"]')!.click())
  expect(document.querySelector('.hb-agent-shop')).toBeTruthy()
  await act(async () => setPlugins(snapshot, '无法读取目录'))
  expect(document.body.textContent).toContain('无法读取目录')
  expect(document.body.textContent).not.toMatch(/完整工作台|尚未安装 Agent 插件/)
  await act(async () => setPlugins(snapshot))
  expect(document.body.textContent).toContain('目标主机的完整工作台')
  expect(document.querySelector('.hb-agent-shop')).toBeNull()
  expect(check).toHaveBeenCalledExactlyOnceWith('')
})
