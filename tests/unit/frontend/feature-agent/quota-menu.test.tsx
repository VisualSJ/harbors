// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ok, RPC_METHOD, type AgentQuotaSnapshot } from '@harbor/contracts'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ScopeRail } from '../../../../frontend/app-shell/internal/ScopeRail.js'
import { setLocale } from '../../../../frontend/design-system/index.js'
import {
  QUOTA_RING_CIRCUMFERENCE,
  usagePlugin,
  computeQuotaAlertTone,
  computeQuotaRingMetrics
} from '../../../../frontend/feature-agent/index.js'
import { sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'
import { useAgentsStore } from '../../../../frontend/state-agents/index.js'

const mount = () => createRoot(document.body.appendChild(document.createElement('div')))
let root: ReturnType<typeof mount>

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  setLocale('zh')
  useAgentsStore.getState().reset()
  root = mount()
})

afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Agents page, quota windows and rail entry', () => {
  it('distinguishes a failed quota read from a successful empty response', async () => {
    vi.spyOn(useAgentsStore.getState(), 'loadPlugins').mockResolvedValue(undefined)
    vi.spyOn(useAgentsStore.getState(), 'loadQuotas').mockResolvedValue(undefined)
    const empty = { items: [], loading: false, refreshingKind: null }
    useAgentsStore.setState({
      catalog: [{
        kind: 'local-cli', displayName: 'Local CLI', description: 'Local', defaultCommand: 'local',
        source: 'builtin', installed: true, supportsStructured: true, supportsPty: false, resolvedBinaryPath: null
      }],
      quotasByHost: { '': { ...empty, error: 'READ_FAILED' } }
    })
    const View = usagePlugin.page.View
    await act(async () => root.render(<View active />))
    expect(document.body.textContent).toContain('READ_FAILED')
    expect(document.body.textContent).not.toContain('该 Agent 未提供余量信息')
    act(() => useAgentsStore.setState({ quotasByHost: { '': { ...empty, error: null } } }))
    expect(document.body.textContent).not.toContain('READ_FAILED')
    expect(document.body.textContent).toContain('该 Agent 未提供余量信息')
  })

  it('computes accurate SVG stroke-dashoffset metrics with 0..100 clamping', () => {
    expect(QUOTA_RING_CIRCUMFERENCE).toBeCloseTo(94.25, 2)
    expect(computeQuotaRingMetrics(100)).toEqual({
      clampedPercent: 100,
      circumference: QUOTA_RING_CIRCUMFERENCE,
      dashOffset: 0
    })
    expect(computeQuotaRingMetrics(84)).toEqual({
      clampedPercent: 84,
      circumference: QUOTA_RING_CIRCUMFERENCE,
      dashOffset: Number((QUOTA_RING_CIRCUMFERENCE * 0.16).toFixed(2))
    })
    expect(computeQuotaRingMetrics(0)).toEqual({
      clampedPercent: 0,
      circumference: QUOTA_RING_CIRCUMFERENCE,
      dashOffset: QUOTA_RING_CIRCUMFERENCE
    })
    expect(computeQuotaRingMetrics(-15).clampedPercent).toBe(0)
    expect(computeQuotaRingMetrics(135).clampedPercent).toBe(100)
  })

  it('loads quotas on page activation (zero polling before open), renders single-group & multi-group compact ring rows, and degrades percentage-less windows cleanly', async () => {
    const now = Date.now()
    const snapshots: AgentQuotaSnapshot[] = [
      {
        agentKind: 'codex',
        displayName: 'Codex',
        source: 'active',
        supportsActiveRefresh: true,
        status: 'available',
        planLabel: 'Pro',
        windows: [
          {
            id: '5h',
            label: '5h',
            remainingPercent: 84,
            usedPercent: 16,
            state: 'ok',
            resetsAtMs: now + 8_100_000
          },
          {
            id: '7d',
            label: '7d',
            remainingPercent: 62,
            usedPercent: 38,
            state: 'ok',
            resetsAtMs: now + 388_800_000
          }
        ],
        credits: [{ label: 'Credits', balanceText: '$18.40' }],
        updatedAtMs: now
      },
      {
        agentKind: 'custom-acme',
        displayName: 'Acme Agent',
        source: 'active',
        supportsActiveRefresh: true,
        status: 'available',
        planLabel: 'Team',
        windows: [
          {
            id: 'g1:5h',
            group: 'Primary Models',
            label: '5h',
            remainingPercent: 82,
            usedPercent: 18,
            state: 'ok',
            resetsAtMs: now + 3_600_000
          },
          {
            id: 'g1:7d',
            group: 'Primary Models',
            label: '7d',
            remainingPercent: 10,
            usedPercent: 90,
            state: 'warning'
          },
          {
            id: 'g2:24h',
            group: 'Flash Pool',
            label: '24h',
            state: 'warning'
          }
        ],
        credits: [{ label: 'Credits', balanceText: '500' }],
        updatedAtMs: now
      },
      {
        agentKind: 'passive-cli',
        displayName: 'Passive CLI',
        source: 'passive',
        supportsActiveRefresh: false,
        status: 'awaiting_turn',
        windows: [],
        updatedAtMs: now
      }
    ]

    const callSpy = vi
      .spyOn(sharedProtocolClient, 'call')
      .mockResolvedValue(ok({ quotas: snapshots }))

    vi.spyOn(useAgentsStore.getState(), 'loadPlugins').mockResolvedValue(undefined)
    const View = usagePlugin.page.View
    await act(async () => root.render(<View active={false} />))
    expect(callSpy).not.toHaveBeenCalled()
    await act(async () => root.render(<View active />))
    const select = async (name: string) => {
      const row = Array.from(document.querySelectorAll<HTMLElement>('.hb-navigation-tree .hb-tree-row'))
        .find(el => el.textContent?.includes(name))!
      await act(async () => row.click())
    }
    expect(document.querySelector('.hb-navigation-tree')?.textContent).toContain('62%')
    expect(callSpy).toHaveBeenCalledWith(RPC_METHOD.AGENT_QUOTA, {})

    const codexCard = document.querySelector<HTMLElement>(
      '.hb-quota__card[data-agent-kind="codex"]'
    )!
    expect(codexCard.classList.contains('hb-quota__card--single')).toBe(true)
    expect(codexCard.querySelectorAll('.hb-quota__row')).toHaveLength(1)
    expect(document.querySelector('.hb-agent-preview h2')?.textContent).toContain('Codex')
    expect(codexCard.textContent).toContain('Pro')
    expect(codexCard.textContent).toContain('5h:')
    expect(codexCard.textContent).toContain('7d:')
    expect(codexCard.textContent).toContain('Credits $18.40')
    const codexRings = codexCard.querySelectorAll<HTMLElement>('.hb-quota__ring')
    expect(codexRings).toHaveLength(2)
    expect(codexRings[0]?.querySelector('.hb-quota__ring-value')?.textContent).toBe('84%')
    expect(codexRings[0]?.getAttribute('aria-label')).toContain('剩余 84%')
    expect(
      Number(
        codexRings[0]
          ?.querySelector('.hb-quota__ring-fill')
          ?.getAttribute('stroke-dashoffset')
      )
    ).toBeCloseTo(computeQuotaRingMetrics(84).dashOffset, 2)
    expect(codexRings[1]?.querySelector('.hb-quota__ring-value')?.textContent).toBe('62%')

    await select('Acme Agent')
    expect(document.querySelectorAll('.hb-quota__card')).toHaveLength(1)
    const acmeCard = document.querySelector<HTMLElement>(
      '.hb-quota__card[data-agent-kind="custom-acme"]'
    )!
    expect(acmeCard.classList.contains('hb-quota__card--grouped')).toBe(true)
    expect(acmeCard.querySelectorAll('.hb-quota__group')).toHaveLength(2)
    expect(acmeCard.textContent).toContain('Primary Models')
    expect(acmeCard.textContent).toContain('Flash Pool')
    expect(acmeCard.textContent).toContain('Credits 500')
    const acmeRings = acmeCard.querySelectorAll<HTMLElement>('.hb-quota__ring')
    expect(acmeRings).toHaveLength(3)
    expect(acmeRings[0]?.querySelector('.hb-quota__ring-value')?.textContent).toBe('82%')
    expect(acmeRings[1]?.querySelector('.hb-quota__ring-value')?.textContent).toBe('10%')
    expect(acmeRings[1]?.getAttribute('data-state')).toBe('warning')
    expect(acmeRings[1]?.getAttribute('aria-label')).toContain('剩余 10%')
    expect(acmeRings[2]?.getAttribute('data-has-percent')).toBe('false')
    expect(acmeRings[2]?.querySelector('.hb-quota__ring-value')?.textContent).toBe('!')
    expect(acmeRings[2]?.getAttribute('aria-label')).toContain('余量偏低')

    await select('Passive CLI')
    const passiveCard = document.querySelector<HTMLElement>(
      '.hb-quota__card[data-agent-kind="passive-cli"]'
    )!
    expect(passiveCard.classList.contains('hb-quota__card--empty')).toBe(true)
    expect(document.querySelector('.hb-agent-preview h2')?.textContent).toContain('Passive CLI')
    expect(passiveCard.textContent).toContain('发送一次对话后自动获取')

    expect(computeQuotaAlertTone(useAgentsStore.getState().quotasByHost, '')).toBe('warning')


    expect(document.querySelector<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)[aria-label="刷新 Passive CLI"]')).toBeNull()

    await select('Acme Agent')
    await act(async () => {
      document.querySelector<HTMLButtonElement>(':is(button, v-button)[aria-label="刷新 Acme Agent"]')!.click()
      await Promise.resolve()
    })
    expect(callSpy).toHaveBeenCalledWith(RPC_METHOD.AGENT_QUOTA, {
      agentKind: 'custom-acme',
      refresh: true
    })
  })

  it('shows catalog entries without quota and avoids local data on an offline peer', async () => {
    const snapshot = { ...sharedProtocolClient.getConnectionSnapshot(), state: 'connected' as const }
    const connection = vi.spyOn(sharedProtocolClient, 'getConnectionSnapshot').mockReturnValue(snapshot)
    const load = vi.spyOn(useAgentsStore.getState(), 'loadQuotas').mockResolvedValue(undefined)
    vi.spyOn(useAgentsStore.getState(), 'loadPlugins').mockResolvedValue(undefined)
    const usage = vi.spyOn(sharedProtocolClient, 'call').mockImplementation(async method => method === 'agent.usage'
      ? ok({ sessions: 17, deferredSessions: 0, backfilling: false, rows: [{
          agentKind: 'local-cli', day: Math.floor(Date.now() / 86400000), input: 210, output: 11, cache: 90, unknown: 0, turns: 2
        }] }) : ok({ rows: [] }))
    useAgentsStore.setState({ catalog: [{
      kind: 'local-cli', displayName: 'Local CLI', description: 'On this host', defaultCommand: 'local',
      source: 'builtin', installed: true, supportsStructured: true, supportsPty: false, resolvedBinaryPath: null
    }] })
    const View = usagePlugin.page.View
    await act(async () => root.render(<View active
      hosts={[{ id: 'peer', name: 'Peer', offline: true }]} />))
    expect(document.querySelector('.hb-agent-preview h2')?.textContent).toBe('Local CLI')
    expect(document.querySelector('.hb-agent-preview')?.textContent).toContain('该 Agent 未提供余量信息')
    await act(async () => document.querySelector<HTMLElement>('.hb-agent-preview__defaults v-button')!.click())
    expect(document.querySelector('.hb-modal .hb-adapter-card__name')?.textContent).toBe('Local CLI')
    expect(document.querySelector('.hb-modal .hb-adapters-toolbar')).toBeNull()
    await act(async () => document.querySelector<HTMLElement>('.hb-modal [aria-label="关闭"]')?.click())
    await act(async () => {
      document.querySelectorAll<HTMLElement>('.hb-navigation-tree [aria-expanded]')[1]!.click()
    })
    expect(document.querySelector('.hb-agent-preview h2')?.textContent).toBe('Local CLI')
    const names = document.querySelectorAll<HTMLElement>('.hb-agent-host__name')
    await act(async () => names[0]!.click())
    expect(document.querySelector('.hb-agent-preview h2')?.textContent).toBe('本机')
    expect(document.querySelectorAll('button.hb-usage__day')).toHaveLength(365)
    expect(usage).toHaveBeenCalledWith('agent.usage', expect.objectContaining({ days: 365 }), undefined, expect.anything())
    const reads = () => usage.mock.calls.filter(([method]) => method === 'agent.usage').length
    const initial = reads()
    connection.mockReturnValue({ ...snapshot, state: 'disconnected' })
    await act(async () => { window.dispatchEvent(new Event('online')) })
    expect(reads()).toEqual(initial)
    connection.mockReturnValue(snapshot)
    await act(async () => {
      window.dispatchEvent(new Event('online'))
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(reads()).toEqual(initial + 1)
    expect(document.querySelector('.hb-usage__stats strong')?.textContent).toBe('221')
    expect(document.querySelectorAll('.hb-usage__stats strong')[1]?.textContent).toBe('17')
    await act(async () => document.querySelector<HTMLElement>('.hb-usage__agents v-button')!.click())
    expect(document.querySelector('.hb-agent-preview h2')?.textContent).toBe('Local CLI')
    await act(async () => names[1]!.click())
    expect(document.querySelector('.hb-usage')).toBeNull()
    expect(document.querySelector('.hb-agent-preview')?.textContent).toContain('当前主机离线')
    expect(document.querySelector('.hb-agent-preview')?.textContent).not.toContain('Local CLI')
    expect(load).toHaveBeenCalledExactlyOnceWith('')
  })

  it('keeps quota alerts and opens Agents from the rail footer', async () => {
    const callHostSpy = vi.spyOn(sharedProtocolClient, 'callHost').mockResolvedValue(
      ok({
        quotas: [
          {
            agentKind: 'remote-agent',
            displayName: 'Remote Agent',
            source: 'active',
            supportsActiveRefresh: true,
            status: 'available',
            windows: [{ id: 'w1', label: '5h', remainingPercent: 0, state: 'exhausted' }],
            updatedAtMs: Date.now()
          }
        ]
      })
    )

    await useAgentsStore.getState().loadQuotas('node-remote-1')
    expect(callHostSpy).toHaveBeenCalledWith('node-remote-1', RPC_METHOD.AGENT_QUOTA, {})
    expect(computeQuotaAlertTone(useAgentsStore.getState().quotasByHost, 'node-remote-1')).toBe(
      'error'
    )

    useAgentsStore.getState().applyQuotaEvent({
      type: 'quota.updated',
      hostId: 'node-remote-1',
      snapshot: {
        agentKind: 'claude',
        displayName: 'Claude Code',
        source: 'passive',
        supportsActiveRefresh: false,
        status: 'available',
        windows: [{ id: 'five_hour', label: '5h', state: 'ok' }],
        updatedAtMs: Date.now()
      }
    })
    expect(
      useAgentsStore.getState().quotasByHost['node-remote-1']?.items.map((i) => i.agentKind)
    ).toEqual(['remote-agent', 'claude'])

    expect(usagePlugin.page.placement).toBe('footer')
    const Entry = usagePlugin.page.Entry
    const open = vi.fn()
    act(() => root.render(
      <ScopeRail entries={[]} extraFooterActions={<Entry active={false} onSelect={open} />} />
    ))
    const button = document.querySelector<HTMLElement>('.hb-rail-footer .hb-quota-trigger')!
    expect(button.getAttribute('aria-label')).toBe('Agents')
    expect(button.closest('v-popup')?.querySelector('[role=tooltip]')?.textContent).toBe('Agents')
    await act(async () => button.click())
    expect(open).toHaveBeenCalledOnce()
  })

  it('uses scrollable page content and design tokens', () => {
    const pageCss = readFileSync(resolve(process.cwd(), 'frontend/feature-agent/internal/agents-page.css'), 'utf8')
    expect(pageCss).toContain('overscroll-behavior-y: contain;')
    const quotaCss = readFileSync(
      resolve(process.cwd(), 'frontend/feature-agent/internal/quota-menu.css'),
      'utf8'
    )
    const quotaTsx = readFileSync(
      resolve(process.cwd(), 'frontend/feature-agent/internal/QuotaMenu.tsx'),
      'utf8'
    )
    const colorLiteralPattern = /#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\(/
    expect(pageCss).not.toMatch(colorLiteralPattern)
    expect(quotaCss).not.toMatch(colorLiteralPattern)
    expect(quotaTsx).not.toMatch(colorLiteralPattern)
  })
})
