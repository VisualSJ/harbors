// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ok,
  resolveDefaults,
  type AgentCatalogEntry,
  type DefaultsRow,
  type SessionRecord
} from '@harbor/contracts'
import {
  lastProjectLaunch,
  rememberProjectLaunch
} from '../../../../frontend/app-shell/internal/project-launch.js'
import { t } from '../../../../frontend/design-system/index.js'
import { CreateBotModal } from '../../../../frontend/feature-bot/internal/BotModals.js'
import { TaskCenter } from '../../../../frontend/feature-task/internal/TaskCenter.js'
import { sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'
import { useBotsStore } from '../../../../frontend/state-bots/index.js'
import { createTaskService } from '../../../../core/dist/index.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const STRUCTURED_CATALOG: readonly AgentCatalogEntry[] = [
  {
    kind: 'claude',
    displayName: 'Claude Code',
    description: 'Claude',
    defaultCommand: 'claude',
    supportsStructured: true,
    supportsPty: true,
    installed: true,
    resolvedBinaryPath: '/usr/local/bin/claude',
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    source: 'builtin'
  },
  {
    kind: 'codex',
    displayName: 'Codex CLI',
    description: 'Codex',
    defaultCommand: 'codex',
    supportsStructured: true,
    supportsPty: true,
    installed: true,
    resolvedBinaryPath: '/usr/local/bin/codex',
    source: 'builtin'
  }
]

afterEach(() => {
  useBotsStore.getState().reset()
  localStorage.clear()
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('PR 2 project launch persistence, CreateBotModal zero-shadowing defaults, and Task manual session safety forwarding', () => {
  it('persists project localStorage { agent, model, effort } (including effort without model) while taking permission from target plugin defaults', () => {
    const rows: readonly DefaultsRow[] = [
      { scope: 'global', id: '', version: 1, values: { agent: 'codex' } },
      {
        scope: 'agent',
        id: 'codex',
        version: 1,
        values: { model: 'gpt-5-codex', effort: 'medium', safetyMode: 'accept-edits' }
      },
      {
        scope: 'agent',
        id: 'claude',
        version: 1,
        values: { effort: 'xhigh', safetyMode: 'auto' }
      }
    ]

    // Fresh project with no localStorage record uses host default Agent ('codex') + its plugin config
    expect(lastProjectLaunch('ws_fresh', STRUCTURED_CATALOG)).toBeUndefined()
    expect(resolveDefaults(rows, {})).toMatchObject({
      agent: 'codex',
      model: 'gpt-5-codex',
      effort: 'medium',
      safetyMode: 'accept-edits'
    })

    // Save Claude project launch with effort ONLY (blank CLI-default model) -> effort MUST be preserved!
    rememberProjectLaunch({
      sessionId: 'sess_1',
      workspaceId: 'ws_claude',
      cwd: '/tmp/ws',
      title: 'Claude Chat',
      agentMode: 'structured',
      runtimeKind: 'structured',
      sessionKind: 'agent',
      agentKind: 'claude',
      status: 'idle',
      botId: null,
      createdByBotId: null,
      launch: { effort: 'high', safetyMode: 'bypass' },
      cols: 80,
      rows: 24,
      createdAtMs: 1,
      updatedAtMs: 1
    })
    const remembered = lastProjectLaunch('ws_claude', STRUCTURED_CATALOG)
    expect(remembered).toEqual({
      agent: 'claude',
      effort: 'high'
    })
    // And target plugin's default permission ('auto') is used rather than remembering previous session's temporary bypass
    const pluginPref = resolveDefaults(rows, { selected: remembered!.agent })
    expect(pluginPref.safetyMode).toBe('auto')
  })

  it('submits CreateBotModal without shadowing overrides by default and supports full custom model + effort + safety overrides when customized', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const createBotSpy = vi.spyOn(useBotsStore.getState(), 'createBot').mockResolvedValue({
      botId: 'bot_new',
      name: 'Reviewer',
      purpose: '',
      agentKind: 'claude',
      homePath: '/tmp/bots/bot_new',
      createdAtMs: 1,
      updatedAtMs: 1
    })

    const defaultsRows: readonly DefaultsRow[] = [
      { scope: 'global', id: '', version: 1, values: { agent: 'claude' } },
      {
        scope: 'agent',
        id: 'claude',
        version: 1,
        values: { model: 'claude-sonnet-4-6', effort: 'high', safetyMode: 'auto' }
      }
    ]

    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          <>
            <CreateBotModal
              open
              preferred="claude"
              defaultsRows={defaultsRows}
              structuredCatalog={STRUCTURED_CATALOG}
              onClose={() => {}}
              onCreated={() => {}}
            />
          </>
        )
      })

      // 1. Shows clear plugin inheritance summary and writes zero shadowing fields when uncustomized
      expect(document.body.textContent).toContain('claude-sonnet-4-6 · high')
      const nameInput = document.querySelector<HTMLInputElement>('#hb-bot-name')!
      await act(async () => {
        const control = nameInput.shadowRoot?.querySelector('input') ?? nameInput
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(control), 'value')!.set!.call(control, 'CleanBot')
        control.dispatchEvent(new Event('input', { bubbles: true }))
      })
      const form = document.querySelector('form')!
      await act(async () => {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      })
      expect(createBotSpy).toHaveBeenLastCalledWith({
        host: undefined,
        name: 'CleanBot',
        purpose: undefined,
        icon: null,
        agentKind: 'claude'
      })

      // 2. Click [Customize run defaults] -> customize effort & safetyMode and submit!
      const customizeBtn = [...document.querySelectorAll<HTMLButtonElement>(':is(button, v-button)')].find((b) =>
        b.textContent?.includes(t('botModal.customizeDefaults'))
      )!
      await act(async () => {
        customizeBtn.click()
      })
      await act(async () => {
        const control = nameInput.shadowRoot?.querySelector('input') ?? nameInput
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(control), 'value')!.set!.call(control, 'CustomBot')
        control.dispatchEvent(new Event('input', { bubbles: true }))
      })

      const triggers = [
        ...document.querySelectorAll<HTMLButtonElement>('.hb-bot-inherit-overrides .hb-select')
      ]
      expect(triggers).toHaveLength(2) // Effort + Default permissions for Claude text engine
      await act(async () => {
        triggers[0]!.shadowRoot!.querySelector<HTMLElement>('[part=trigger]')!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, composed: true })
        )
      })
      expect(triggers[0]!.hasAttribute('open')).toBe(true)
      const maxOpt = [...triggers[0]!.shadowRoot!.querySelectorAll<HTMLElement>('[role="option"]')].find(
        (el) => el.textContent?.trim() === 'max'
      )!
      await act(async () => {
        maxOpt.click()
      })
      await vi.waitFor(() => {
        expect(document.querySelector('v-select[open]')).toBeNull()
      })

      await act(async () => {
        triggers[1]!.shadowRoot!.querySelector<HTMLElement>('[part=trigger]')!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, composed: true })
        )
      })
      expect(triggers[1]!.hasAttribute('open')).toBe(true)
      const planOpt = [...triggers[1]!.shadowRoot!.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
        el.textContent?.includes('Plan')
      )!
      await act(async () => {
        planOpt.click()
      })
      await vi.waitFor(() => {
        expect(document.querySelector('v-select[open]')).toBeNull()
      })

      await act(async () => {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      })
      expect(createBotSpy).toHaveBeenLastCalledWith({
        host: undefined,
        name: 'CustomBot',
        purpose: undefined,
        icon: null,
        agentKind: 'claude',
        effort: 'max',
        safetyMode: 'plan'
      })
    } finally {
      act(() => root.unmount())
    }
  })

  it('forwards Task launchSafetyMode when manually clicking "+ New session" for a Bot on a Task card', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const dir = mkdtempSync(join(tmpdir(), 'task-manual-safety-'))
    const db = createTaskService(join(dir, 'tasks.db'))
    const createdTask = db.command({
      action: 'create',
      fields: {
        title: 'Audit deployment pipeline',
        assigneeBotId: 'bot_claude',
        launchSafetyMode: 'plan'
      }
    })

    const connectedSnap = { state: 'connected' as const, wsUrl: '', error: null, serverInfo: null }
    vi.spyOn(sharedProtocolClient, 'getConnectionSnapshot').mockReturnValue(connectedSnap)
    vi.spyOn(sharedProtocolClient, 'onConnectionState').mockImplementation((cb) => {
      cb(connectedSnap)
      return () => {}
    })
    vi.spyOn(sharedProtocolClient, 'callHost').mockImplementation(async (_host, method, p: any) => {
      if (method === 'task.list') return { ok: true, value: structuredClone(db.list()) }
      if (method === 'task.change') return { ok: true, value: structuredClone(db.command(p)) }
      return { ok: true, value: {} }
    })

    useBotsStore.setState({
      bots: [
        {
          botId: 'bot_claude',
          name: 'DeployAuditor',
          purpose: 'Audit',
          agentKind: 'claude',
          homePath: '/tmp/bots/bot_claude',
          createdAtMs: 1,
          updatedAtMs: 1
        }
      ]
    })
    const rpcCallSpy = vi
      .spyOn(sharedProtocolClient, 'call')
      .mockResolvedValue({
        ok: true,
        value: {
          sessionId: 'sess_bot_plan_1',
          workspaceId: '__harbor_bots__',
          botId: 'bot_claude',
          cwd: '/tmp/bots/bot_claude',
          title: 'Audit deployment pipeline',
          agentKind: 'claude',
          agentMode: 'structured',
          runtimeKind: 'structured',
          sessionKind: 'agent',
          status: 'dormant',
          launch: { safetyMode: 'plan' },
          cols: 80,
          rows: 24,
          createdAtMs: 1,
          updatedAtMs: 1
        } satisfies SessionRecord
      })

    const capturedRequests: unknown[] = []
    const root = createRoot(document.body.appendChild(document.createElement('div')))
    try {
      await act(async () => {
        root.render(
          <>
            <TaskCenter
              active
              assignees={[
                {
                  id: 'bot_claude',
                  name: 'DeployAuditor',
                  host: ''
                }
              ]}
              onCreateSession={async (req) => {
                capturedRequests.push(req)
                const created = await useBotsStore
                  .getState()
                  .createConversation(req.targetId, req.title, {
                    ...(req.safetyMode ? { safetyMode: req.safetyMode } : {}),
                    ...(req.nativeLaunchMode ? { nativeLaunchMode: req.nativeLaunchMode } : {})
                  })
                return ok(created!)
              }}
            />
          </>
        )
      })

      // Select the task and click "+ New session" -> choose Bot "DeployAuditor"
      const taskRow = document.querySelector<HTMLButtonElement>(`[data-task-id=":${createdTask.id}"]`)!
      await act(async () => {
        taskRow.click()
      })
      const newSessBtn = document.querySelector<HTMLButtonElement>(
        ':is(button, v-button)[aria-label="新建会话"], :is(button, v-button)[aria-label="New session"]'
      )!
      await act(async () => {
        newSessBtn.click()
      })
      const botItem = [...document.querySelectorAll<HTMLButtonElement>('.task-new-session__item')].find(
        (b) => b.textContent?.includes('DeployAuditor')
      )!
      await act(async () => {
        botItem.click()
      })

      expect(capturedRequests).toHaveLength(1)
      expect(capturedRequests[0]).toMatchObject({
        targetType: 'bot',
        targetId: 'bot_claude',
        safetyMode: 'plan'
      })
      expect(rpcCallSpy).toHaveBeenCalledWith(
        'bot.createSession',
        expect.objectContaining({
          botId: 'bot_claude',
          title: 'Audit deployment pipeline',
          safetyMode: 'plan'
        })
      )
    } finally {
      act(() => root.unmount())
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
