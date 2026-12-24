// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ok, RPC_METHOD, type AgentQuotaSnapshot } from '@harbor/contracts'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ScopeRail } from '../../../../frontend/app-shell/internal/ScopeRail.js'
import { TooltipProvider, setLocale } from '../../../../frontend/design-system/index.js'
import {
  QUOTA_RING_CIRCUMFERENCE,
  QuotaMenu,
  agentPlugin,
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

describe('QuotaMenu compact dual-ring layout, SVG ring metrics & harbor.agent footer slot', () => {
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

  it('loads quotas on popover open (zero polling before open), renders single-group & multi-group compact ring rows, and degrades percentage-less windows cleanly', async () => {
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

    act(() => {
      root.render(
        <TooltipProvider>
          <QuotaMenu hosts={[{ id: '', name: '本机' }]} />
        </TooltipProvider>
      )
    })

    expect(callSpy).not.toHaveBeenCalled()

    const trigger = document.querySelector<HTMLButtonElement>('.hb-quota-trigger')!
    expect(trigger).not.toBeNull()
    expect(trigger.querySelector('.hb-status-dot')).toBeNull()

    await act(async () => {
      trigger.click()
      await Promise.resolve()
    })

    expect(callSpy).toHaveBeenCalledWith(RPC_METHOD.AGENT_QUOTA, {})

    const codexCard = document.querySelector<HTMLElement>(
      '.hb-quota__card[data-agent-kind="codex"]'
    )!
    expect(codexCard.classList.contains('hb-quota__card--single')).toBe(true)
    expect(codexCard.querySelectorAll('.hb-quota__row')).toHaveLength(1)
    expect(codexCard.textContent).toContain('Codex')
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

    const passiveCard = document.querySelector<HTMLElement>(
      '.hb-quota__card[data-agent-kind="passive-cli"]'
    )!
    expect(passiveCard.classList.contains('hb-quota__card--empty')).toBe(true)
    expect(passiveCard.textContent).toContain('Passive CLI')
    expect(passiveCard.textContent).toContain('发送一次对话后自动获取')

    expect(computeQuotaAlertTone(useAgentsStore.getState().quotasByHost, '')).toBe('warning')

    expect(document.querySelector('button[aria-label="刷新 Acme Agent"]')).not.toBeNull()
    expect(document.querySelector('button[aria-label="刷新 Passive CLI"]')).toBeNull()

    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[aria-label="刷新 Acme Agent"]')!.click()
      await Promise.resolve()
    })
    expect(callSpy).toHaveBeenCalledWith(RPC_METHOD.AGENT_QUOTA, {
      agentKind: 'custom-acme',
      refresh: true
    })
  })

  it('mounts QuotaMenu via agentPlugin.chromeWidgets (footer) in ScopeRail and hides before authentication', async () => {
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

    const footerWidget = agentPlugin.chromeWidgets[0]!
    expect(footerWidget.area).toBe('footer')
    expect(
      footerWidget.render({
        compact: true,
        connected: false,
        connectionKey: '',
        remote: false,
        localName: '本机',
        activeHost: '',
        hosts: [{ id: '', name: '本机' }],
        openSettings: () => {}
      })
    ).toBeNull()

    act(() => {
      root.render(
        <TooltipProvider>
          <ScopeRail
            bots={[]}
            showBots={false}
            workspaces={[]}
            activePageActive={false}
            activeBotId={null}
            activeWorkspaceId={null}
            getBotStatus={() => ({})}
            getWorkspaceStatus={() => ({})}
            extraFooterActions={footerWidget.render({
              compact: true,
              connected: true,
              connectionKey: 'boot-1',
              remote: false,
              localName: '本机',
              activeHost: '',
              hosts: [{ id: '', name: '本机' }],
              openSettings: () => {}
            })}
            onExpandSidebar={() => {}}
            onSearch={() => {}}
            onSelectBot={() => {}}
            onSelectWorkspace={() => {}}
            onOpenSettings={() => {}}
          />
        </TooltipProvider>
      )
    })

    const footer = document.querySelector('.hb-rail-footer')!
    expect(footer.querySelector('.hb-quota-trigger')).not.toBeNull()
  })

  it('uses Radix Popover available-height flex scrolling (preventing bottom clipping) and zero hardcoded color literals', () => {
    const primitivesCss = readFileSync(
      resolve(process.cwd(), 'frontend/design-system/internal/primitives.css'),
      'utf8'
    )
    const popoverBlock =
      primitivesCss.match(/\.hb-popover__content\s*\{\s*padding:\s*10px;[^}]*\}/)?.[0] ?? ''
    expect(popoverBlock).toContain('--radix-popover-content-available-height')

    const quotaCss = readFileSync(
      resolve(process.cwd(), 'frontend/feature-agent/internal/quota-menu.css'),
      'utf8'
    )
    expect(quotaCss).toContain('--radix-popover-content-available-height')
    expect(quotaCss).toContain('overscroll-behavior-y: contain;')
    expect(quotaCss).toContain('flex: 1 1 auto;')

    const quotaTsx = readFileSync(
      resolve(process.cwd(), 'frontend/feature-agent/internal/QuotaMenu.tsx'),
      'utf8'
    )
    const colorLiteralPattern = /#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\(/
    expect(quotaCss).not.toMatch(colorLiteralPattern)
    expect(quotaTsx).not.toMatch(colorLiteralPattern)
  })
})
