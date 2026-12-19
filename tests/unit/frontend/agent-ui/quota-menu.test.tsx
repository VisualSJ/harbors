// @vitest-environment happy-dom
import { ok, RPC_METHOD, type AgentQuotaSnapshot } from '@harbor/contracts'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { QuotaMenu, computeQuotaAlertTone } from '../../../../frontend/agent-ui/index.js'
import { ScopeRail } from '../../../../frontend/app-shell/internal/ScopeRail.js'
import { TooltipProvider, setLocale } from '../../../../frontend/design-system/index.js'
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

describe('QuotaMenu & quota store', () => {
  it('loads quotas on popover open (zero polling before open), renders remaining %, and handles custom plugins without hardcoding', async () => {
    const snapshots: AgentQuotaSnapshot[] = [
      {
        agentKind: 'custom-acme',
        displayName: 'Acme Agent',
        source: 'active',
        supportsActiveRefresh: true,
        status: 'available',
        planLabel: 'Pro',
        windows: [
          { id: 'g1:5h', group: 'Primary Models', label: '5h', remainingPercent: 82, usedPercent: 18, state: 'ok', resetsAtMs: Date.now() + 3_600_000 },
          { id: 'g1:7d', group: 'Primary Models', label: '7d', remainingPercent: 10, usedPercent: 90, state: 'warning' }
        ],
        credits: [{ label: 'Credits', balanceText: '500' }],
        updatedAtMs: Date.now()
      },
      {
        agentKind: 'passive-cli',
        displayName: 'Passive CLI',
        source: 'passive',
        supportsActiveRefresh: false,
        status: 'awaiting_turn',
        windows: [],
        updatedAtMs: Date.now()
      }
    ]

    const callSpy = vi.spyOn(sharedProtocolClient, 'call').mockResolvedValue(ok({ quotas: snapshots }))

    act(() => {
      root.render(
        <TooltipProvider>
          <QuotaMenu hosts={[{ id: '', name: '本机' }]} />
        </TooltipProvider>
      )
    })

    // No RPC call before user clicks trigger
    expect(callSpy).not.toHaveBeenCalled()

    const trigger = document.querySelector<HTMLButtonElement>('.hb-quota-trigger')!
    expect(trigger).not.toBeNull()
    expect(trigger.querySelector('.hb-status-dot')).toBeNull()

    await act(async () => {
      trigger.click()
      await Promise.resolve()
    })

    expect(callSpy).toHaveBeenCalledWith(RPC_METHOD.AGENT_QUOTA, {})
    const text = document.body.textContent ?? ''
    expect(text).toContain('Acme Agent')
    expect(text).toContain('Pro')
    expect(text).toContain('Primary Models')
    expect(text).toContain('剩余 82%')
    expect(text).toContain('剩余 10%')
    expect(text).toContain('500')
    expect(text).toContain('Passive CLI')
    expect(text).toContain('发送一次对话后自动获取')

    // Warning dot appears on trigger after loading low-quota window
    expect(computeQuotaAlertTone(useAgentsStore.getState().quotasByHost, '')).toBe('warning')

    // Per-agent refresh button only rendered for supportsActiveRefresh === true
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

  it('applies live passive quota events for local and remote hosts and renders quotaAction in ScopeRail footer', async () => {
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
    expect(computeQuotaAlertTone(useAgentsStore.getState().quotasByHost, 'node-remote-1')).toBe('error')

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
    expect(useAgentsStore.getState().quotasByHost['node-remote-1']?.items.map((i) => i.agentKind)).toEqual([
      'remote-agent',
      'claude'
    ])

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
            quotaAction={<QuotaMenu hosts={[{ id: '', name: '本机' }]} compact />}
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
})
