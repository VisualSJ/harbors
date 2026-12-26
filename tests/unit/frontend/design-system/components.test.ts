import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { getBannerRole } from '../../../../frontend/design-system/internal/Banner.js'
import { resolveCopyButtonLabel } from '../../../../frontend/design-system/internal/CopyButton.js'
import { getModalClassName } from '../../../../frontend/design-system/internal/Modal.js'
import { getNextSegmentedValue, type SegmentedOption } from '../../../../frontend/design-system/internal/SegmentedControl.js'

function hasNativeSelect(node: ts.Node): boolean {
  if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
    if (ts.isIdentifier(node.tagName) && node.tagName.text === 'select') return true
  }
  return ts.forEachChild(node, hasNativeSelect) ?? false
}

describe('design-system primitive helpers', () => {
  it('computes modal class names across sizes and default/security surfaces', () => {
    expect(getModalClassName()).toBe('hb-modal hb-modal--md')
    expect(getModalClassName('sm', 'default')).toBe('hb-modal hb-modal--sm')
    expect(getModalClassName('lg', 'security', 'extra-class')).toBe(
      'hb-modal hb-modal--lg hb-modal--security extra-class'
    )
  })

  it('assigns accessible live-region roles to Banner variants', () => {
    expect(getBannerRole('danger')).toBe('alert')
    expect(getBannerRole('warning')).toBe('alert')
    expect(getBannerRole('info')).toBe('status')
    expect(getBannerRole('success')).toBe('status')
  })

  it('navigates SegmentedControl options via keyboard while skipping disabled entries', () => {
    const options: readonly SegmentedOption<'agent' | 'terminal' | 'split' | 'diff'>[] = [
      { value: 'agent', label: 'Agent Chat' },
      { value: 'terminal', label: 'Terminal', disabled: true },
      { value: 'split', label: 'Split' },
      { value: 'diff', label: 'Diff' }
    ]

    expect(getNextSegmentedValue(options, 'agent', 'ArrowRight')).toBe('split')
    expect(getNextSegmentedValue(options, 'split', 'ArrowLeft')).toBe('agent')
    expect(getNextSegmentedValue(options, 'agent', 'ArrowLeft')).toBe('diff')
    expect(getNextSegmentedValue(options, 'diff', 'ArrowRight')).toBe('agent')
    expect(getNextSegmentedValue(options, 'split', 'Home')).toBe('agent')
    expect(getNextSegmentedValue(options, 'agent', 'End')).toBe('diff')
    expect(getNextSegmentedValue(options, 'agent', 'Enter')).toBeNull()
  })

  it('resolves CopyButton default and transient copied labels cleanly', () => {
    expect(resolveCopyButtonLabel(false)).toBe('Copy')
    expect(resolveCopyButtonLabel(true)).toBe('Copied')
    expect(resolveCopyButtonLabel(false, 'Copy response', 'Response copied')).toBe('Copy response')
    expect(resolveCopyButtonLabel(true, 'Copy response', 'Response copied')).toBe('Response copied')
  })

  it('exposes distinct field, toolbar and safety tones on direct v-select hosts', () => {
    const root = fileURLToPath(new URL('../../../../frontend/', import.meta.url))
    const css = readFileSync(path.join(root, 'design-system/internal/primitives.css'), 'utf8')
    expect(css).toMatch(/\.hb-select\s*\{[^}]*align-items: stretch;/)
    expect(css).toMatch(/v-select\.hb-select::part\(trigger\)\s*\{[^}]*padding-inline:/)
    expect(css).toMatch(/v-select\.hb-select::part\(base\)\s*\{[^}]*margin: -1px;/)
    expect(css).toContain('.hb-select--default {')
    expect(css).toContain('.hb-select--pill {')
    expect(css).toContain('.hb-select[data-tone="accent"] {')
    expect(css).toContain('.hb-select[data-tone="warning"] {')
    const composer = readFileSync(path.join(root, 'feature-agent-chat/internal/ComposerDock.tsx'), 'utf8')
    expect(composer).toMatch(/<v-select[^>]*hb-select--pill[^>]*data-tone=\{tone\}/)
    expect(composer).toContain('hb-chat__config-select--model')
  })

  it('detects paired and self-closing native tags without flagging Select or comments', () => {
    const check = (tsx: string) => hasNativeSelect(ts.createSourceFile('test.tsx', tsx, ts.ScriptTarget.Latest))
    expect(check('<div><select></select></div>')).toBe(true)
    expect(check('<Select><select/></Select>')).toBe(true)
    expect(check('<Select>{/* <select> */}</Select>')).toBe(false)
  })

  it('forbids native select elements throughout app-shell and feature modules', () => {
    const root = fileURLToPath(new URL('../../../../frontend/', import.meta.url))
    const features = readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.startsWith('feature-'))
      .map(entry => entry.name)
    expect(features.length).toBeGreaterThan(0)

    const offenders: string[] = []
    for (const name of ['app-shell', ...features]) {
      const dir = path.join(root, name, 'internal')
      const files = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.tsx'))
      expect(files.length, name).toBeGreaterThan(0)
      for (const file of files) {
        const fullPath = path.join(dir, file)
        const source = ts.createSourceFile(file, readFileSync(fullPath, 'utf8'), ts.ScriptTarget.Latest)
        if (hasNativeSelect(source)) offenders.push(path.relative(root, fullPath))
      }
    }
    expect(offenders).toEqual([])
  })

  it('locks root pull-to-refresh overscroll, contains vertical scrollers, blocks scrim touch bleed, and never blocks content touch-action', () => {
    const feRoot = fileURLToPath(new URL('../../../../frontend/', import.meta.url))
    const tokensCss = readFileSync(path.join(feRoot, 'design-system/internal/tokens.css'), 'utf8')
    const primitivesCss = readFileSync(
      path.join(feRoot, 'design-system/internal/primitives.css'),
      'utf8'
    )
    const appShellCss = readFileSync(path.join(feRoot, 'app-shell/internal/app-shell.css'), 'utf8')
    const lanCss = readFileSync(path.join(feRoot, 'feature-connection/internal/lan.css'), 'utf8')
    const agentChatCss = readFileSync(
      path.join(feRoot, 'feature-agent-chat/internal/agent-chat.css'),
      'utf8'
    )
    const terminalCss = readFileSync(
      path.join(feRoot, 'feature-terminal/internal/terminal.css'),
      'utf8'
    )

    const rootRule = tokensCss.match(/html,\s*body,\s*#root\s*\{[^}]*\}/)?.[0] ?? ''
    expect(rootRule).toContain('overscroll-behavior: none;')
    expect(rootRule).toContain('overflow: hidden;')

    const shellRule = appShellCss.match(/\.hb-shell\s*\{[^}]*\}/)?.[0] ?? ''
    expect(shellRule).toContain('overscroll-behavior: none;')

    // Internal vertical scroll containers contain overscroll-y
    expect(agentChatCss).toMatch(/\.hb-chat__feed\s*\{[^}]*overscroll-behavior-y:\s*contain;/)
    expect(agentChatCss).toMatch(/\.hb-chat__approval-preview\s*\{[^}]*overscroll-behavior-y:\s*contain;/)
    expect(agentChatCss).toMatch(/\.hb-turn-queue\s*\{[^}]*overscroll-behavior-y:\s*contain;/)
    expect(agentChatCss).toMatch(/\.hb-chat__autocomplete\s*\{[^}]*overscroll-behavior-y:\s*contain;/)
    expect(agentChatCss).toMatch(/\.hb-chat__textarea\s*\{[^}]*overscroll-behavior-y:\s*contain;/)
    expect(appShellCss).toMatch(/\.hb-rail-scroll\s*\{[^}]*overscroll-behavior-y:\s*contain;/)
    expect(appShellCss).toMatch(/\.hb-sidebar__list\s*\{[^}]*overscroll-behavior-y:\s*contain;/)
    expect(lanCss).toMatch(/\.hb-pair\s*\{[^}]*overscroll-behavior:\s*contain;/)
    // Coarse-pointer hit testing belongs to v-button. Never override its parts.
    expect(tokensCss).not.toMatch(/v-button::part\(base\)[^{]*\{[^}]*pointer-events:/)
    expect(tokensCss).toMatch(/v-button::part\(base\), v-button::part\(label\)\s*\{[^}]*display: contents;/)
    expect(primitivesCss).toMatch(/\.hb-column-resize\s*\{[^}]*height: auto;[^}]*align-self: stretch;[^}]*touch-action: none;/)
    expect(primitivesCss).toMatch(/\.hb-modal__body\s*\{[^}]*overscroll-behavior-y:\s*contain;/)
    expect(terminalCss).toMatch(
      /\.hb-terminal\s+\.xterm\s+\.xterm-viewport\s*\{[^}]*overscroll-behavior-y:\s*contain;/
    )
    expect(terminalCss).toMatch(
      /\.hb-terminal__canvas\[data-readonly="true"\]\s*\{[^}]*overscroll-behavior-y:\s*contain;/
    )

    // Pure backdrop scrims block touch bleed-through
    expect(primitivesCss).toMatch(/\.hb-modal-positioner::backdrop\s*\{[^}]*touch-action:\s*none;/)
    expect(appShellCss).toMatch(/\.hb-session-scrim\s*\{[^}]*touch-action:\s*none;/)
    expect(appShellCss).toMatch(/\.hb-sidebar-scrim\s*\{[^}]*touch-action:\s*none;/)
    expect(agentChatCss).toMatch(/\.hb-side-drawer__backdrop\s*\{[^}]*touch-action:\s*none;/)

    // Content containers must NOT disable touch-action
    const feedRule = agentChatCss.match(/\.hb-chat__feed\s*\{[^}]*\}/)?.[0] ?? ''
    expect(feedRule).not.toContain('touch-action: none')
  })

  it('defines dual-theme --mascot-* tokens in tokens.css and forbids hardcoded color literals in feature-bot', () => {
    const feRoot = fileURLToPath(new URL('../../../../frontend/', import.meta.url))
    const tokensCss = readFileSync(path.join(feRoot, 'design-system/internal/tokens.css'), 'utf8')
    const [darkSection = '', warmSection = ''] = tokensCss.split("[data-theme='warm']")

    for (const token of [
      '--mascot-idle-head',
      '--mascot-run-head',
      '--mascot-warn-head',
      '--mascot-error-head',
      '--mascot-child-head'
    ]) {
      expect(darkSection).toContain(token)
      expect(warmSection).toContain(token)
    }

    for (const rel of [
      'feature-bot/internal/bot.css',
      'feature-bot/internal/BotManagedPopover.tsx',
      'feature-bot/internal/BotRow.tsx'
    ]) {
      const content = readFileSync(path.join(feRoot, rel), 'utf8')
      expect(content, rel).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
      expect(content, rel).not.toMatch(/\brgba?\(/)
    }
  })

  it('defines 6 dual-theme --host-* identity token groups and allocates collision-free, order-invariant tones by nodeId', async () => {
    const feRoot = fileURLToPath(new URL('../../../../frontend/', import.meta.url))
    const tokensCss = readFileSync(path.join(feRoot, 'design-system/internal/tokens.css'), 'utf8')
    const [darkSection = '', warmSection = ''] = tokensCss.split("[data-theme='warm']")

    for (let slot = 0; slot < 6; slot++) {
      for (const suffix of ['bg', 'border', 'fg']) {
        const token = `--host-${slot}-${suffix}`
        expect(darkSection).toContain(token)
        expect(warmSection).toContain(token)
      }
    }

    const {
      HOST_TONE_COUNT,
      HostLabel,
      allocateHostTones,
      hashHostTone,
      resolveHostTone
    } = await import('../../../../frontend/design-system/index.js')
    const { createElement } = await import('react')
    const { renderToStaticMarkup } = await import('react-dom/server')

    expect(HOST_TONE_COUNT).toBe(6)

    // Deliberately pick 6 distinct 64-hex nodeIds that all collide onto the exact same raw hash slot
    const targetSlot = hashHostTone('a'.repeat(64))
    const collidingIds: string[] = []
    let candidate = 0
    while (collidingIds.length < 6) {
      const id = candidate.toString(16).padStart(64, '0')
      if (hashHostTone(id) === targetSlot) {
        collidingIds.push(id)
      }
      candidate += 1
    }

    const mapForward = allocateHostTones(collidingIds)
    const mapReversed = allocateHostTones([...collidingIds].reverse())

    // 1) Zero collisions across all 6 colliding nodeIds
    const assignedSet = new Set(collidingIds.map((id) => resolveHostTone(id, mapForward)))
    expect(assignedSet.size).toBe(6)

    // 2) Order-invariant across different device perspectives (Mac vs Mini vs Mobile Hub)
    for (const id of collidingIds) {
      expect(resolveHostTone(id, mapForward)).toBe(resolveHostTone(id, mapReversed))
    }

    // 3) Graceful deterministic fallback when > 6 hosts exist
    const seventhId = 'f'.repeat(64)
    const sevenMap = allocateHostTones([...collidingIds, seventhId])
    expect(resolveHostTone(seventhId, sevenMap)).toBe(hashHostTone(seventhId))

    // 4) HostLabel renders data-host-tone when online and falls back to data-offline="true" when offline
    const onlinePill = renderToStaticMarkup(
      createElement(HostLabel, { name: 'Mini', tone: 2, offline: false })
    )
    expect(onlinePill).toContain('class="hb-node-label"')
    expect(onlinePill).toContain('data-host-tone="2"')
    expect(onlinePill).not.toContain('data-offline')

    const offlinePill = renderToStaticMarkup(
      createElement(HostLabel, { name: 'Mini', tone: 2, offline: true })
    )
    expect(offlinePill).toContain('data-offline="true"')
    expect(offlinePill).not.toContain('data-host-tone')
  })

  it('keeps select lists, menus and popovers opaque even when backdrop blur is supported', () => {
    const css = readFileSync(new URL('../../../../frontend/design-system/internal/materials.css', import.meta.url), 'utf8')
    const surfaces = css.match(/\.hb-menu__content,\s*\.hb-popover__content,\s*v-select::part\(popup\)\s*\{([^}]*)\}/)?.[1]
    expect(surfaces).toMatch(/background:[^;]*var\(--overlay-fill\);/)
    // Include overrides in @supports and accessibility media queries.
    const fills = [...css.matchAll(/--overlay-fill:\s*([^;]+);/g)]
    expect(fills.length).toBeGreaterThan(0)
    for (const [, fill] of fills) expect(fill).toMatch(/^var\(--bg-(panel|elevated)\)$/)
  })

  it('binds DropdownMenu max-height to the viewport independently of the selection list and keeps desktop menu items compact (34px) while scaling coarse/mobile targets (42px)', () => {
    const feRoot = fileURLToPath(new URL('../../../../frontend/', import.meta.url))
    const primitivesCss = readFileSync(
      path.join(feRoot, 'design-system/internal/primitives.css'),
      'utf8'
    )
    const materialsCss = readFileSync(
      path.join(feRoot, 'design-system/internal/materials.css'),
      'utf8'
    )

    const sharedOverlayBlock = primitivesCss.match(
      /v-select::part\(popup\),\s*\.hb-menu__content,\s*\.hb-popover__content\s*\{[^}]*\}/
    )?.[0]
    expect(sharedOverlayBlock).toBeDefined()
    expect(sharedOverlayBlock).not.toContain('max-height')
    expect(sharedOverlayBlock).not.toContain('min-width')
    expect(primitivesCss).toMatch(/v-select::part\(listbox\)\s*\{[^}]*max-height:\s*min\(320px, 50dvh\)/)
    expect(primitivesCss).toMatch(/\.hb-menu__content\s*\{\s*max-height:\s*calc\(100dvh - 32px\);/)

    // Desktop fine-pointer .hb-menu__item uses compact 34px min-height, and coarse/narrow media query comes AFTER it
    const desktopMenuItemIdx = materialsCss.search(
      /\.hb-menu__item\s*\{\s*align-items:\s*center;\s*min-height:\s*34px;/
    )
    expect(desktopMenuItemIdx).toBeGreaterThan(-1)
    expect(materialsCss).not.toContain('min-height: 40px;')

    const coarseMediaMatch = materialsCss.match(
      /@media\s*\(pointer:\s*coarse\),\s*\(max-width:\s*720px\)\s*\{\s*\.hb-menu__item,\s*v-select::part\(option\)\s*\{\s*min-height:\s*42px;\s*\}\s*\}/
    )
    expect(coarseMediaMatch).not.toBeNull()
    expect(materialsCss.indexOf(coarseMediaMatch![0])).toBeGreaterThan(desktopMenuItemIdx)
  })

  it('tints StatusIcon only in running/warning/error states, preserves neutral icon color in idle/muted, protects primary buttons, and aligns --status-icon-surface', async () => {
    const feRoot = fileURLToPath(new URL('../../../../frontend/', import.meta.url))
    const tokensCss = readFileSync(path.join(feRoot, 'design-system/internal/tokens.css'), 'utf8')
    const appShellCss = readFileSync(path.join(feRoot, 'app-shell/internal/app-shell.css'), 'utf8')
    const tasksCss = readFileSync(path.join(feRoot, 'feature-task/internal/tasks.css'), 'utf8')
    const { ChatIcon, SessionKindIcon, StatusIcon } = await import(
      '../../../../frontend/design-system/index.js'
    )
    const { createElement } = await import('react')
    const { renderToStaticMarkup } = await import('react-dom/server')

    const runningHtml = renderToStaticMarkup(
      createElement(StatusIcon, {
        tone: 'running',
        pulse: true,
        title: 'Running',
        children: createElement(ChatIcon, { size: 16 })
      })
    )
    expect(runningHtml).toContain('data-tone="running"')
    expect(runningHtml).toContain('data-tint="true"')
    expect(runningHtml).toContain('hb-status-dot--running hb-status-dot--pulse')

    const untintedHtml = renderToStaticMarkup(
      createElement(StatusIcon, {
        tone: 'running',
        tintIcon: false,
        children: createElement(ChatIcon, { size: 16 })
      })
    )
    expect(untintedHtml).toContain('data-tone="running"')
    expect(untintedHtml).not.toContain('data-tint=')

    const emptyHtml = renderToStaticMarkup(
      createElement(StatusIcon, { children: createElement(ChatIcon, { size: 16 }) })
    )
    expect(emptyHtml).not.toContain('data-tone=')
    expect(emptyHtml).not.toContain('hb-status-dot')

    // Three-state tinting in tokens.css; idle and muted must NOT set color
    expect(tokensCss).toMatch(
      /\.hb-status-icon\[data-tint='true'\]\[data-tone='running'\]\s*\{\s*color:\s*var\(--success-fg\);/
    )
    expect(tokensCss).toMatch(
      /\.hb-status-icon\[data-tint='true'\]:is\(\[data-tone='warning'\],\s*\[data-tone='waiting'\]\)\s*\{\s*color:\s*var\(--warning-fg\);/
    )
    expect(tokensCss).toMatch(
      /\.hb-status-icon\[data-tint='true'\]\[data-tone='error'\]\s*\{\s*color:\s*var\(--danger-fg\);/
    )
    expect(tokensCss).not.toMatch(/\.hb-status-icon[^\n{]*data-tone=['"]idle['"]/)
    expect(tokensCss).not.toMatch(/\.hb-status-icon[^\n{]*data-tone=['"]muted['"]/)
    expect(tokensCss).toMatch(/\.hb-btn--primary\s+\.hb-status-icon[\s\S]*?color:\s*inherit;/)

    // Surface ring matching across workspace sidebar, active row, and task session items
    expect(appShellCss).toMatch(
      /\.hb-workspace-sidebar\s*\{[^}]*--status-icon-surface:\s*var\(--bg-subtle\);/
    )
    expect(appShellCss).toMatch(
      /\.hb-sidebar__row--active\s*\{[^}]*--status-icon-surface:\s*var\(--bg-active\);/
    )
    expect(tasksCss).toMatch(/\.task-session-item\s*\{[^}]*--task-item-base:\s*var\(--bg-panel\);/)
    expect(tasksCss).toMatch(/\.task-session-item\[data-heat='warning'\]\s*\{[^}]*--status-icon-surface:/)
    expect(tasksCss).toMatch(/\.task-session-item\[data-heat='danger'\]\s*\{[^}]*--status-icon-surface:/)

    // SessionKindIcon zero-contract presentation mapping
    const renderKind = (kind: 'chat' | 'bot' | 'project' | 'worker' | 'terminal', size = 16) =>
      renderToStaticMarkup(createElement(SessionKindIcon, { kind, size }))
    expect(renderKind('terminal', 16)).toContain('lucide-terminal')
    expect(renderKind('terminal', 16)).toContain('width="16"')
    expect(renderKind('worker', 15)).toContain('lucide-bot')
    expect(renderKind('worker', 15)).toContain('width="15"')
    for (const chatKind of ['chat', 'bot', 'project'] as const) {
      expect(renderKind(chatKind, 16)).toContain('lucide-message-square')
    }
  })
})
