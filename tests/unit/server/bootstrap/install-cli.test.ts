import { expect, it, vi } from 'vitest'
import { AgentPluginsParamsSchema, type AgentPluginsResult } from '@harbor/contracts'
import { installAgentCli } from '../../../../server/bootstrap/internal/install-cli.js'

it('requires confirmation and trusted management, accepts only fixed CLI packages and detects again', async () => {
  const request = { action: 'installCli', pluginId: 'codex', confirmCli: true } as const
  expect(AgentPluginsParamsSchema.safeParse(request).success).toBe(true)
  for (const patch of [{ pluginId: 'unknown' }, { confirmCli: undefined }, { registryUrl: 'https://example.org' }]) {
    expect(AgentPluginsParamsSchema.safeParse({ ...request, ...patch }).success).toBe(false)
  }
  const run = vi.fn(async (_args: string[]) => {})
  const detect = vi.fn(async () => ({ catalog: [] }) as unknown as AgentPluginsResult)
  expect((await installAgentCli(request, false, detect, run)).ok).toBe(false)
  expect(run).not.toHaveBeenCalled()
  expect((await installAgentCli(request, true, detect, run)).ok).toBe(true)
  expect(run).toHaveBeenCalledWith(['install', '-g', '@openai/codex', '--registry=https://registry.npmjs.org'])
  expect(detect).toHaveBeenCalledOnce()
  run.mockRejectedValueOnce({ code: 'ENOENT' })
  expect((await installAgentCli(request, true, detect, run)).ok).toBe(false)
  expect(detect).toHaveBeenCalledOnce()
})
