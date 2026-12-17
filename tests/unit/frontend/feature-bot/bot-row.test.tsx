import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { BotRow } from '../../../../frontend/feature-bot/internal/BotRow.js'

it('uses the same operable bot row for local and connected devices', () => {
  for (const host of ['Local', 'Remote']) {
    const html = renderToStaticMarkup(
      <BotRow
        name="Mini"
        pending={3}
        status="idle"
        host={host}
        subtitle="Agent · 1 Worker"
        onSelect={() => {}}
        active
        items={[{ id: 'new', label: 'New chat', onSelect: () => {} }]}
      />
    )
    expect(html).toContain('hb-sidebar__row--active')
    expect(html).toContain('hb-bot-avatar')
    expect(html).toMatch(/Mini<\/span><span class="hb-badge hb-badge--warning"[^>]*>3<\/span>/)
    expect(html).toContain('Agent · 1 Worker')
    expect(html).toContain('hb-status-dot--idle')
    expect(html).toContain('>' + host + '</small>')
    expect(html.match(/aria-haspopup="menu"/g)).toHaveLength(1)
    expect(html).not.toContain('disabled=""')
    expect(html).not.toContain('hb-disclosure')
  }
})
