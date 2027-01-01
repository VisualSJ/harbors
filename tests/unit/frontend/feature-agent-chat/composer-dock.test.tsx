import { sessionPermissions } from '../../../../frontend/feature-agent-chat/internal/session-permissions.js'
import type { AgentConfigOption, SessionRecord } from '@harbor/contracts'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  ComposerDock,
  localizeConfigChoiceLabel,
  shouldSubmitComposerKey,
  type ComposerDockProps
} from '../../../../frontend/feature-agent-chat/internal/ComposerDock.js'

const SAMPLE_CONFIG_OPTIONS: readonly AgentConfigOption[] = [
  {
    id: 'model',
    type: 'select',
    name: 'Model',
    category: 'model',
    currentValue: 'claude-sonnet-4',
    options: [
      { value: 'claude-sonnet-4', name: 'Claude Sonnet 4' },
      { value: 'claude-opus-4', name: 'Claude Opus 4' }
    ]
  },
  {
    id: 'thought_level',
    type: 'select',
    name: 'Thinking',
    category: 'thought_level',
    currentValue: 'medium',
    options: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' }
    ]
  }
]

function makeProps(overrides: Partial<ComposerDockProps> = {}): ComposerDockProps {
  return {
    visible: true,
    focused: true,
    draft: '',
    placeholder: 'Ask agent...',
    busy: false,
    canSend: true,
    canInterrupt: false,
    canConfigure: true,
    canApprove: true,
    isExited: false,
    updatingConfig: false,
    configOptions: SAMPLE_CONFIG_OPTIONS,
    agentModeLabel: 'structured',
    workspaceName: 'harbors',
    pendingApprovals: [],
    sessionError: null,
    outcomeUnknown: false,
    statusErrorReason: null,
    onDraftChange: vi.fn(),
    onSubmit: vi.fn(),
    onStop: vi.fn(),
    onApprove: vi.fn(),
    onConfigChange: vi.fn(),
    onDismissError: vi.fn(),
    ...overrides
  }
}

it('keeps ended sessions read-only even with stale send capabilities', () => {
  const html = renderToStaticMarkup(<ComposerDock {...makeProps({ isExited: true, canSend: true })} />)
  expect(html).toMatch(/当前会话已结束|This session has ended/)
  expect(html).not.toMatch(/hb-chat__composer-wrap|<textarea|<v-button/)
})

describe('session permission sources', () => {
  const mode: AgentConfigOption = {
    id: 'mode', type: 'select', name: 'Mode', currentValue: 'plan',
    options: [{ value: 'plan', name: 'Plan' }, { value: 'default', name: 'Request Review' }]
  }
  const record: SessionRecord = {
    sessionId: 'a', workspaceId: 'w', cwd: '/', title: 'a', agentMode: 'structured', agentKind: 'codex',
    status: 'dormant', resumable: true, externalSessionId: 'thread', cols: 80, rows: 24,
    createdAtMs: 1, updatedAtMs: 1, launch: { safetyMode: 'plan', switchedAtSeq: 40, lastActiveSeq: 12 }
  }
  const input: Parameters<typeof sessionPermissions>[0] = {
    record, kind: 'codex', offline: false, unavailable: false, running: false, configurable: true,
    firstTurn: false, syncing: false, failed: false, launchMode: mode, runtime: [],
    t: (key, params) => params?.name ? key + ' ' + params.name : key
  }
  const turbo = { ...mode, currentValue: 'bypass', options: [{ value: 'bypass', name: 'Turbo' }] }
  it('hides stale permissions until confirmed and exposes a saved handoff selection without old choices', () => {
    const pending = sessionPermissions({ ...input, syncing: true, runtime: [turbo] })
    expect(pending.mode.options).toEqual([])
    expect(pending.mode.currentValue).toBe('chat.modeSync')
    expect(sessionPermissions({ ...input, syncing: true, failed: true }).reason).toBe('chat.modeSyncFailed')
    expect(sessionPermissions(input)).toMatchObject({ mode: { currentValue: 'plan', options: mode.options } })
    expect(sessionPermissions(input).reason).toBeUndefined()
    expect(sessionPermissions({ ...input, offline: true, runtime: [turbo] }).mode.currentValue).toBe('chat.modeSaved Plan')
    expect(sessionPermissions({ ...input, runtime: [turbo] }).mode.currentValue).toBe('chat.modeSaved Plan')
  })
  it('distinguishes a fixed runtime mode from temporary restrictions and a side chat', () => {
    const live = { ...input, kind: 'antigravity', runtime: [turbo], record: { ...record, status: 'idle' as const } }
    expect(sessionPermissions(live).reason).toBe('chat.modeTurboLaunch')
    expect(sessionPermissions({ ...live, running: true }).reason).toBe('chat.modeRunning')
    expect(sessionPermissions({ ...live, unavailable: true }).reason).toBe('chat.modeUnavailable')
    expect(sessionPermissions({ ...live, record: { ...record, sideOfSessionId: 'parent' } }).mode.currentValue).toBe('plan')
    const html = renderToStaticMarkup(<ComposerDock {...makeProps({
      draft: 'hello', inlineConfig: true, configOptions: [turbo], permissionReason: 'Launch only'
    })} />)
    expect(html).toContain('hb-chat__permission-info')
    expect(html).toContain('Launch only')
    expect(html).not.toContain('role="combobox"')
  })
})

describe('ComposerDock unified pill layout & keyboard handling', () => {
  it('renders unified pill composer with config popover trigger, single-row textarea, primary button, and no inline composer-meta', () => {
    const html = renderToStaticMarkup(<ComposerDock {...makeProps()} />)

    expect(html).toContain('hb-chat__composer-card')
    expect(html).toContain('hb-chat__config-btn')
    expect(html).toContain('<textarea rows="1"')
    expect(html).toContain('class="hb-chat__textarea"')
    expect(html).toContain('hb-chat__primary-btn hb-chat__primary-btn--send')

    // Redundant wide-screen inline meta toolbar & mobile-only wrapper must be gone
    expect(html).not.toContain('hb-chat__composer-meta')
    expect(html).not.toContain('hb-chat__mobile-config')
  })

  it('hides the config button when there are no options, reset handler, mode label, or workspace name', () => {
    const emptyHtml = renderToStaticMarkup(
      <ComposerDock
        {...makeProps({
          configOptions: [],
          agentModeLabel: '',
          workspaceName: undefined,
          onResetConfig: undefined
        })}
      />
    )
    expect(emptyHtml).not.toContain('hb-chat__config-btn')

    const infoOnlyHtml = renderToStaticMarkup(
      <ComposerDock
        {...makeProps({
          configOptions: [],
          agentModeLabel: 'pty',
          workspaceName: 'harbors'
        })}
      />
    )
    expect(infoOnlyHtml).toContain('hb-chat__config-btn')
  })

  it('renders stop button when interrupting an active non-sendable turn', () => {
    const html = renderToStaticMarkup(
      <ComposerDock {...makeProps({ canSend: false, canInterrupt: true })} />
    )
    expect(html).toContain('hb-chat__primary-btn--stop')
    expect(html).not.toContain('hb-chat__primary-btn--send')
  })

  it('submits on plain Enter in desktop mode, requires Cmd/Ctrl+Enter in touch mode, allows newline on Shift+Enter, and ignores IME composition Enter', () => {
    // Desktop mode (default)
    expect(
      shouldSubmitComposerKey({ key: 'Enter', shiftKey: false, nativeEvent: { isComposing: false } })
    ).toBe(true)
    expect(
      shouldSubmitComposerKey({ key: 'Enter', shiftKey: true, nativeEvent: { isComposing: false } })
    ).toBe(false)
    expect(
      shouldSubmitComposerKey({ key: 'Enter', shiftKey: false, nativeEvent: { isComposing: true } })
    ).toBe(false)
    expect(
      shouldSubmitComposerKey({ key: 'a', shiftKey: false, nativeEvent: { isComposing: false } })
    ).toBe(false)

    // Touch mode: plain Enter inserts native newline (false); Cmd/Ctrl+Enter submits (true)
    expect(
      shouldSubmitComposerKey(
        { key: 'Enter', shiftKey: false, metaKey: false, ctrlKey: false, nativeEvent: { isComposing: false } },
        { touchMode: true }
      )
    ).toBe(false)
    expect(
      shouldSubmitComposerKey(
        { key: 'Enter', shiftKey: false, metaKey: true, nativeEvent: { isComposing: false } },
        { touchMode: true }
      )
    ).toBe(true)
    expect(
      shouldSubmitComposerKey(
        { key: 'Enter', shiftKey: false, ctrlKey: true, nativeEvent: { isComposing: false } },
        { touchMode: true }
      )
    ).toBe(true)
    expect(
      shouldSubmitComposerKey(
        { key: 'Enter', shiftKey: true, metaKey: true, nativeEvent: { isComposing: false } },
        { touchMode: true }
      )
    ).toBe(false)
    expect(
      shouldSubmitComposerKey(
        { key: 'Enter', shiftKey: false, metaKey: true, nativeEvent: { isComposing: true } },
        { touchMode: true }
      )
    ).toBe(false)
  })

  it('renders composerPerch inside .hb-chat__composer-wrap--with-perch only in main chat (never in minimalSideChat)', () => {
    const mainHtml = renderToStaticMarkup(
      <ComposerDock
        {...makeProps({
          composerPerch: <button className="test-mascot-perch">3</button>
        })}
      />
    )
    expect(mainHtml).toContain('hb-chat__composer-wrap--with-perch')
    expect(mainHtml).toContain('test-mascot-perch')

    const sideHtml = renderToStaticMarkup(
      <ComposerDock
        {...makeProps({
          minimalSideChat: true,
          composerPerch: <button className="test-mascot-perch">3</button>
        })}
      />
    )
    expect(sideHtml).not.toContain('hb-chat__composer-wrap--with-perch')
    expect(sideHtml).not.toContain('test-mascot-perch')
  })

  it('renders engine-native mode labels and a visual hint for bypass', () => {
    const modeChoices = [
      { value: 'plan', name: 'Plan' },
      { value: 'default', name: 'Request Review' },
      { value: 'accept-edits', name: 'Accept Edits' },
      { value: 'auto', name: 'Auto' },
      { value: 'bypass', name: 'Turbo' }
    ]
    const turboHtml = renderToStaticMarkup(
      <ComposerDock
        {...makeProps({
          inlineConfig: true,
          configOptions: [
            ...SAMPLE_CONFIG_OPTIONS,
            {
              id: 'mode',
              type: 'select',
              name: 'Mode',
              category: 'mode',
              currentValue: 'bypass',
              options: modeChoices
            }
          ]
        })}
      />
    )
    expect(turboHtml).toContain('data-tone="warning"')
    expect(turboHtml).toContain('Turbo')

    const autoHtml = renderToStaticMarkup(
      <ComposerDock
        {...makeProps({
          inlineConfig: true,
          configOptions: [
            {
              id: 'mode',
              type: 'select',
              name: 'Mode',
              category: 'mode',
              currentValue: 'auto',
              options: modeChoices
            }
          ]
        })}
      />
    )
    expect(autoHtml).not.toContain('data-tone="warning"')

    const t: Parameters<typeof localizeConfigChoiceLabel>[2] = (key) => key
    const modeOpt = {
      id: 'mode',
      type: 'select' as const,
      name: 'Mode',
      category: 'mode' as const,
      currentValue: 'bypass',
      options: modeChoices
    }
    expect(localizeConfigChoiceLabel(modeOpt, { value: 'bypass', name: 'Turbo' }, t)).toBe('Turbo')
    expect(
      localizeConfigChoiceLabel(modeOpt, { value: 'bypass', name: 'Bypass Permissions' }, t)
    ).toBe('Bypass Permissions')
    expect(
      localizeConfigChoiceLabel(modeOpt, { value: 'bypass', name: 'Full Access (Turbo)' }, t)
    ).toBe('Full Access (Turbo)')
    expect(
      localizeConfigChoiceLabel(modeOpt, { value: 'default', name: 'Request Review' }, t)
    ).toBe('Request Review')
    expect(localizeConfigChoiceLabel(modeOpt, { value: 'bypass', name: 'bypass' }, t)).toBe('bypass')
  })

  it('places config controls and send/stop button in the bottom footer row below the textarea row when expanded', () => {
    const html = renderToStaticMarkup(
      <ComposerDock
        {...makeProps({
          inlineConfig: true,
          draft: 'hello'
        })}
      />
    )
    const inputRowIdx = html.indexOf('class="hb-chat__input-row"')
    const footerIdx = html.indexOf('class="hb-chat__composer-footer"')
    const textareaIdx = html.indexOf('class="hb-chat__textarea"')
    const configBarIdx = html.indexOf('class="hb-chat__config-bar"')
    const sendBtnIdx = html.indexOf('hb-chat__primary-btn hb-chat__primary-btn--send')

    expect(html).toContain('hb-chat__composer-card--expanded')
    expect(inputRowIdx).toBeGreaterThan(-1)
    expect(footerIdx).toBeGreaterThan(inputRowIdx)
    expect(textareaIdx).toBeGreaterThan(inputRowIdx)
    expect(textareaIdx).toBeLessThan(footerIdx)
    expect(configBarIdx).toBeGreaterThan(footerIdx)
    expect(sendBtnIdx).toBeGreaterThan(configBarIdx)
  })

  it('keeps configuration and primary action in the footer when empty and unfocused', () => {
    const html = renderToStaticMarkup(
      <ComposerDock
        {...makeProps({
          inlineConfig: true,
          configOptions: [
            ...SAMPLE_CONFIG_OPTIONS,
            {
              id: 'mode',
              type: 'select',
              name: 'Mode',
              category: 'mode',
              currentValue: 'auto',
              options: [{ value: 'auto', name: 'Auto' }]
            }
          ]
        })}
      />
    )
    expect(html).toContain('hb-chat__composer-card--compact')
    expect(html).not.toContain('hb-chat__composer-compact-actions')
    expect(html).not.toContain('hb-chat__compact-mode')
    expect(html).toContain('hb-chat__config-bar')
    expect(html).toContain('hb-chat__composer-actions')
  })

  it('keeps composer footer controls on a single elastic row without multi-line wrapping', () => {
    const css = readFileSync(
      resolve(process.cwd(), 'frontend/feature-agent-chat/internal/agent-chat.css'),
      'utf8'
    )
    const footerLeftRule = css.match(/\.hb-chat__composer-footer-left\s*\{[^}]*\}/)?.[0] ?? ''
    const configBarRule = css.match(/\.hb-chat__config-bar\s*\{[^}]*\}/)?.[0] ?? ''
    expect(footerLeftRule).toContain('flex-wrap: nowrap;')
    expect(configBarRule).toContain('flex-wrap: nowrap;')
    expect(css).toMatch(/\.hb-chat__config-bar\s+\.hb-select\s*\{[^}]*min-width:\s*60px/)
  })

  it('renders loadingModels status pill in the model slot inside .hb-chat__config-bar and modelsFailed banner inside .hb-chat__dock-inner', () => {
    const botLoadingHtml = renderToStaticMarkup(
      <ComposerDock
        {...makeProps({
          inlineConfig: true,
          draft: 'hi',
          loadingModels: true,
          configOptions: [
            {
              id: 'mode',
              type: 'select',
              name: 'Mode',
              category: 'mode',
              currentValue: 'bypass',
              options: [{ value: 'bypass', name: 'Turbo' }]
            }
          ]
        })}
      />
    )
    const configBarIdx = botLoadingHtml.indexOf('class="hb-chat__config-bar"')
    const loadingPillIdx = botLoadingHtml.indexOf('hb-chat__config-loading-pill')
    const turboPillIdx = botLoadingHtml.indexOf('data-tone="warning"', configBarIdx)
    expect(configBarIdx).toBeGreaterThan(-1)
    expect(loadingPillIdx).toBeGreaterThan(configBarIdx)
    expect(turboPillIdx).toBeGreaterThan(loadingPillIdx)
    expect(botLoadingHtml).toContain('role="status"')
    expect(botLoadingHtml).toContain('aria-live="polite"')

    // In project chats with an agent selector, loading pill sits between agent and mode pills
    const projectLoadingHtml = renderToStaticMarkup(
      <ComposerDock
        {...makeProps({
          inlineConfig: true,
          draft: 'hi',
          loadingModels: true,
          configOptions: [
            {
              id: 'agent',
              type: 'select',
              name: 'Agent',
              category: 'other',
              currentValue: 'antigravity',
              options: [{ value: 'antigravity', name: 'Antigravity' }]
            },
            {
              id: 'mode',
              type: 'select',
              name: 'Mode',
              category: 'mode',
              currentValue: 'bypass',
              options: [{ value: 'bypass', name: 'Turbo' }]
            }
          ]
        })}
      />
    )
    const projBarIdx = projectLoadingHtml.indexOf('class="hb-chat__config-bar"')
    const agyIdx = projectLoadingHtml.indexOf('hb-select--pill', projBarIdx)
    const projLoadingIdx = projectLoadingHtml.indexOf('hb-chat__config-loading-pill', projBarIdx)
    const projTurboIdx = projectLoadingHtml.indexOf('data-tone="warning"', projBarIdx)
    expect(agyIdx).toBeGreaterThan(-1)
    expect(projLoadingIdx).toBeGreaterThan(agyIdx)
    expect(projTurboIdx).toBeGreaterThan(projLoadingIdx)

    // Failure banner renders inside centered .hb-chat__dock-inner with retry button
    const failedHtml = renderToStaticMarkup(
      <ComposerDock
        {...makeProps({
          inlineConfig: true,
          modelsFailed: true,
          onReloadModels: vi.fn(),
          configOptions: []
        })}
      />
    )
    const dockInnerIdx = failedHtml.indexOf('class="hb-chat__dock-inner"')
    const bannerIdx = failedHtml.indexOf('hb-banner--danger')
    expect(dockInnerIdx).toBeGreaterThan(-1)
    expect(bannerIdx).toBeGreaterThan(dockInnerIdx)
  })
})
