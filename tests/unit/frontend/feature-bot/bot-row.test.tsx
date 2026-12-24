import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { BotRow } from '../../../../frontend/feature-bot/internal/BotRow.js'
import { BotSidebarSection } from '../../../../frontend/feature-bot/internal/BotSidebarSection.js'
import { TooltipProvider } from '../../../../frontend/design-system/index.js'

describe('BotRow and BotSidebarSection two-line identity layout', () => {
  it('frees 100% first-line title width and shows [host + engine] in multi-host mode without legacy session/worker counts', () => {
    const html = renderToStaticMarkup(
      <BotRow
        name="研发 RD - AGY"
        agentKind="antigravity"
        description="负责架构与跨项目研发"
        pending={2}
        status="waiting_approval"
        host="MacBook-Pro"
        onSelect={() => {}}
        active
        items={[
          { id: 'new', label: 'New chat', onSelect: () => {} },
          { id: 'unpin', label: 'Unpin', onSelect: () => {} }
        ]}
      />
    )
    expect(html).toContain('hb-sidebar__row--active')
    expect(html).toContain('hb-bot-avatar')
    expect(html).toContain('研发 RD - AGY')
    expect(html).toMatch(/hb-badge hb-badge--warning"[^>]*>2<\/span>/)

    // HostLabel is rendered inside the second-line .hb-bot-row__meta, never squeezing the first row
    const metaMatch = html.match(/<span class="hb-bot-row__meta">([\s\S]*?)<\/span><\/div><\/div><\/button>/)
    expect(metaMatch).not.toBeNull()
    expect(metaMatch![1]).toContain('hb-node-label')
    expect(metaMatch![1]).toContain('>MacBook-Pro</small>')
    expect(metaMatch![1]).toContain('<span class="hb-bot-row__chip">AGY</span>')
    // Multi-host row shows host + engine chip (omits purpose text on row 2 to stay compact)
    expect(metaMatch![1]).not.toContain('hb-bot-row__purpose')
    expect(html).not.toContain('Worker')
  })

  it('obeys single-host zero-host-label rule by showing [engine + purpose] (or engine only when purpose is empty)', () => {
    const withPurpose = renderToStaticMarkup(
      <BotRow
        name="文档架构师"
        agentKind="claude"
        description="维护 ADR 与用户手册"
        status="idle"
        onSelect={() => {}}
        active={false}
        items={[{ id: 'new', label: 'New chat', onSelect: () => {} }]}
      />
    )
    expect(withPurpose).not.toContain('hb-node-label')
    expect(withPurpose).toContain('<span class="hb-bot-row__chip">Claude</span>')
    expect(withPurpose).toContain('<span class="hb-bot-row__purpose">维护 ADR 与用户手册</span>')

    const emptyPurpose = renderToStaticMarkup(
      <BotRow
        name="Codex 助手"
        agentKind="codex"
        description="   "
        status="running"
        onSelect={() => {}}
        active={false}
        items={[]}
      />
    )
    expect(emptyPurpose).not.toContain('hb-node-label')
    expect(emptyPurpose).toContain('<span class="hb-bot-row__chip">Codex</span>')
    expect(emptyPurpose).not.toContain('hb-bot-row__purpose')
  })

  it('renders BotSidebarSection without {chats} chats · {count} Workers noise', () => {
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <BotSidebarSection
          bots={[
            {
              botId: 'bot-1',
              name: 'QA 自动化测试助理',
              purpose: '跨端回归巡检',
              agentKind: 'codex',
              homePath: '/bots/qa',
              createdAtMs: 1,
              updatedAtMs: 1
            }
          ]}
          selectedId="bot-1"
          canCreateBot
          supportsStructured
          conversations={() => []}
          sortRows={(rows) => rows}
          pinItem={(id) => ({ id: `pin-${id}`, label: 'Pin', onSelect: () => {} })}
          onAddBot={() => {}}
          onSelectBot={() => {}}
          onOpenSettings={() => {}}
          onNewChat={() => {}}
          onRemoveBot={() => {}}
        />
      </TooltipProvider>
    )
    expect(html).toContain('QA 自动化测试助理')
    expect(html).toContain('>Codex</span>')
    expect(html).toContain('>跨端回归巡检</span>')
    expect(html).not.toMatch(/chats|会话/)
  })
})
