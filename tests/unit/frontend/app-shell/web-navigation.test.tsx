// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  claimOverlayFrameForNavigation,
  consumeOverlayPopstate,
  hasActiveOverlays,
  resetOverlayHistoryForTest,
  setTheme,
  syncThemeColorMeta,
  useOverlayHistory
} from '../../../../frontend/design-system/index.js'
import {
  buildDocumentTitle,
  formatRouteHash,
  parseRouteHash
} from '../../../../frontend/app-shell/internal/hash-route.js'
import { projectMenu } from '../../../../frontend/app-shell/internal/ProjectTree.js'
import { t } from '../../../../frontend/design-system/index.js'
import { settingsPlugin } from '../../../../frontend/feature-settings/index.js'
import { readInitialConnectionConfig } from '../../../../frontend/protocol-client/internal/client.js'

const mount = () => createRoot(document.body.appendChild(document.createElement('div')))
let root: ReturnType<typeof mount>

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  resetOverlayHistoryForTest()
  window.history.replaceState(null, '', '/')
  root = mount()
})

afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  document.head.querySelectorAll('meta[name="harbor-local"], meta[name="theme-color"]').forEach((n) => n.remove())
  resetOverlayHistoryForTest()
  localStorage.clear()
  sessionStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('encodes and decodes credential-free URL hash routes across plugins, Bots, projects and remote IDs', () => {
  const remoteBot = `@${'a'.repeat(64)}/bot_1`
  const remoteSess = `@${'a'.repeat(64)}/sess_2`
  const cases = [
    { kind: 'plugin', pluginId: 'harbor.tasks' } as const,
    { kind: 'bot', botId: 'bot_1' } as const,
    { kind: 'bot', botId: remoteBot, sessionId: remoteSess } as const,
    { kind: 'project', workspaceId: 'ws_demo' } as const,
    { kind: 'project', workspaceId: 'ws_demo', sessionId: 'sess_99' } as const
  ]
  for (const route of cases) {
    const hash = formatRouteHash(route)
    expect(hash).toMatch(/^#\//)
    expect(hash).not.toContain('token')
    expect(parseRouteHash(hash)).toEqual(route)
  }
  expect(parseRouteHash('')).toBeNull()
  expect(parseRouteHash('#/unknown/x')).toBeNull()
  expect(parseRouteHash('#/bot/%E0%A4%A')).toBeNull()
  expect(formatRouteHash(null)).toBe('')
})

it('offers selectable project paths when the Hub sandbox prevents clipboard writes', () => {
  vi.stubGlobal('__harborSession', {})
  const menu = projectMenu('ws', {
    onAgent: vi.fn(), onTerminal: vi.fn(), canCreateAgent: true, canCreateTerminal: true
  }, t, '/repo/example')
  menu.find(item => item.id === 'copy-path')!.onSelect()
  const field = document.querySelector<HTMLTextAreaElement>('dialog textarea')!
  expect(field.value).toBe('/repo/example')
  expect(field.selectionEnd).toBe(field.value.length)
  document.querySelector<HTMLButtonElement>('dialog button')!.click()
})
it('formats connection host names with pending approval badge in Chinese and English', () => {
  expect(buildDocumentTitle({ pendingCount: 0, hostName: ' Mac mini ', locale: 'zh' })).toBe('Mac mini · Harbors')
  expect(buildDocumentTitle({ pendingCount: 2, hostName: ' Mac mini ', locale: 'zh' })).toBe('(2 待处理) Mac mini · Harbors')
  expect(buildDocumentTitle({ pendingCount: 3, hostName: ' Mac mini ', locale: 'en' })).toBe('(3 pending) Mac mini · Harbors')
  expect(buildDocumentTitle({ pendingCount: 0, hostName: '   ', locale: 'zh' })).toBe('Harbors')
  expect(buildDocumentTitle({ pendingCount: 1, hostName: undefined, locale: 'en' })).toBe('(1 pending) Harbors')
})

it('closes stacked overlays in LIFO order on popstate, guards dirty overlays, unwinds programmatic close, and claims frames on route jump', () => {
  const backSpy = vi.spyOn(window.history, 'back').mockImplementation(() => {})
  const pushSpy = vi.spyOn(window.history, 'pushState')

  let closeA: () => void = () => {}
  let closeB: () => void = () => {}
  let dirtyA = false
  const states: { a: boolean; b: boolean; confirmShown: boolean } = { a: true, b: true, confirmShown: false }

  function Harness() {
    const [a, setA] = useState(true)
    const [b, setB] = useState(true)
    closeA = () => setA(false)
    closeB = () => setB(false)
    states.a = a
    states.b = b
    useOverlayHistory(a, () => {
      if (dirtyA) {
        states.confirmShown = true
        return false
      }
      setA(false)
      return true
    })
    useOverlayHistory(b, () => {
      setB(false)
      return true
    })
    return null
  }

  act(() => root.render(<Harness />))
  expect(hasActiveOverlays()).toBe(true)
  expect(pushSpy).toHaveBeenCalledTimes(2)

  // 1st popstate closes top overlay B first.
  act(() => {
    expect(consumeOverlayPopstate()).toBe(true)
  })
  expect(states.b).toBe(false)
  expect(states.a).toBe(true)
  expect(backSpy).not.toHaveBeenCalled()

  // Make A dirty: popstate must refuse close, show confirm, and re-push guard frame.
  dirtyA = true
  const pushesBeforeDirty = pushSpy.mock.calls.length
  act(() => {
    expect(consumeOverlayPopstate()).toBe(true)
  })
  expect(states.confirmShown).toBe(true)
  expect(states.a).toBe(true)
  expect(pushSpy.mock.calls.length).toBe(pushesBeforeDirty + 1)

  // Programmatic close (e.g. clicking "Discard" or X): unwinds temporary history entry without leaving ghost frame.
  act(() => closeA())
  expect(backSpy).toHaveBeenCalledTimes(1)
  expect(hasActiveOverlays()).toBe(false)
  // The suppressed popstate from history.back() is consumed cleanly.
  expect(consumeOverlayPopstate()).toBe(true)
  // Next popstate falls through to route history!
  expect(consumeOverlayPopstate()).toBe(false)

  // Claiming overlay frame on navigation (e.g. selecting a session) prevents history.back() race.
  backSpy.mockClear()
  act(() => root.unmount())
  root = mount()
  let dismissSearch = () => {}
  function SearchHarness() {
    const [open, setOpen] = useState(true)
    dismissSearch = () => setOpen(false)
    useOverlayHistory(open, () => {
      setOpen(false)
      return true
    })
    return null
  }
  act(() => root.render(<SearchHarness />))
  expect(claimOverlayFrameForNavigation()).toBe(true)
  act(() => dismissSearch())
  expect(backSpy).not.toHaveBeenCalled()
  void closeB
})

it('guards Settings drafts on Back and reports dirty state for beforeunload', () => {
  const onClose = vi.fn()
  const onDirtyChange = vi.fn()
  let makeDirty: (dirty: boolean) => void = () => {}

  function FakeDirtyPage({ status }: { status?: (dirty: boolean, busy: boolean) => void }) {
    useEffect(() => {
      makeDirty = (d) => status?.(d, false)
    }, [status])
    return <div>Fake Settings Content</div>
  }

  act(() =>
    root.render(
      <settingsPlugin.Center
        initial={{ section: 'fake' }}
        onClose={onClose}
        onDirtyChange={onDirtyChange}
        conn={{ state: 'connected', wsUrl: 'ws://127.0.0.1:4310/ws', error: null, serverInfo: null }}
        sources={{}}
        sections={[
          {
            id: 'fake',
            group: 'device',
            label: 'settings.appearance',
            offline: true,
            Page: FakeDirtyPage
          }
        ]}
      />
    )
  )

  // Mark dirty -> reported to parent for beforeunload protection.
  act(() => makeDirty(true))
  expect(onDirtyChange).toHaveBeenLastCalledWith(true)

  act(() => {
    expect(consumeOverlayPopstate()).toBe(true)
  })
  expect(onClose).not.toHaveBeenCalled()
  expect(document.body.textContent).toMatch(/放弃|Discard/)
})

it('preserves URL hash when readInitialConnectionConfig strips a one-time local workbench ticket', () => {
  const meta = document.createElement('meta')
  meta.name = 'harbor-local'
  meta.content = 'ephemeral-grant'
  document.head.appendChild(meta)
  window.history.replaceState(null, '', '/open/ticket123#/bot/bot_9/session/sess_7')

  readInitialConnectionConfig()
  expect(window.location.pathname).toBe('/')
  expect(window.location.hash).toBe('#/bot/bot_9/session/sess_7')
})

it('syncs theme-color meta from --bg-app token without hardcoded colors and ships valid PWA manifest + root overscroll guard', () => {
  document.documentElement.style.setProperty('--bg-app', 'rgb(25, 25, 28)')
  setTheme('dark')
  expect(document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.content).toBe('rgb(25, 25, 28)')

  document.documentElement.style.setProperty('--bg-app', 'rgb(236, 238, 242)')
  setTheme('warm')
  expect(syncThemeColorMeta()).toBe('rgb(236, 238, 242)')
  expect(document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.content).toBe('rgb(236, 238, 242)')

  const manifest = JSON.parse(
    readFileSync(resolve(process.cwd(), 'frontend/public/manifest.webmanifest'), 'utf8')
  )
  expect(manifest).toMatchObject({
    name: 'Harbors',
    short_name: 'Harbors',
    start_url: '/',
    display: 'standalone'
  })
  expect(Array.isArray(manifest.icons) && manifest.icons.length > 0).toBe(true)

  const indexHtml = readFileSync(resolve(process.cwd(), 'frontend/index.html'), 'utf8')
  expect(indexHtml).toContain('manifest.webmanifest')
  expect(indexHtml).toContain('viewport-fit=cover')
  expect(indexHtml).toContain('name="color-scheme" content="dark"')
  expect(indexHtml).toContain('name="theme-color" content="#19191c"')
  expect(indexHtml).toContain('apple-mobile-web-app-capable')

  const tokensCss = readFileSync(resolve(process.cwd(), 'frontend/design-system/internal/tokens.css'), 'utf8')
  expect(tokensCss).toContain('color-scheme: light only;')
  expect(tokensCss).toContain('overscroll-behavior: none;')
  expect(tokensCss).toContain('overflow: hidden;')
})
