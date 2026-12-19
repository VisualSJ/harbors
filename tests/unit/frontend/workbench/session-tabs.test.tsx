import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { LayoutSurface } from '../../../../frontend/workbench/internal/LayoutSurface.js'
import { emptyLayout, panelIds, place } from '../../../../frontend/workbench/internal/layout.js'

it('renders a single current-view header bar with status icon, primary title, and scope subtitle without a tablist', () => {
  const title = '检查 README.md。然后运行测试。'
  const html = renderToStaticMarkup(
    <LayoutSurface
      layout={place(place(emptyLayout(), 'home'), 'chat')}
      onChange={() => {}}
      tabLeading={<button>Show sidebar</button>}
      title={id => id === 'home' ? 'Home' : title}
      subtitle={id => id === 'chat' ? 'Harbors · main' : undefined}
      statusDot={() => ({ tone: 'running', pulse: true, icon: 'chat' })}
      renderPanel={() => null}
    />
  )
  expect(html).not.toContain('role="tablist"')
  expect(html).not.toContain('role="tab"')
  expect(html).toContain('class="hb-dock-header"')
  expect(html).toContain('title="' + title + '"')
  expect(html).toContain('>检查 README.md</span>')
  expect(html).toContain('>Harbors · main</span>')
  expect(html).toContain('Show sidebar')
  expect(html).toContain('lucide-message-square')
  expect(html).toContain('hb-status-dot--pulse')
  expect(html).not.toContain('>Home</span>')
})

it('keeps background instances mounted while rendering only the focused single-session view', () => {
  const layout = place(place(emptyLayout(), 'unselected'), 'active')
  const html = renderToStaticMarkup(
    <LayoutSurface layout={layout} onChange={() => {}}
      title={id => id}
      subtitle={() => 'Alpha · main'}
      tabLeading={<button>Open sessions</button>}
      actions={() => <button>Focus mode</button>}
      menuItems={() => [{ id: 'details', label: 'Details', onSelect: () => {} }]}
      renderPanel={id => <div>Mounted {id}</div>}
    />
  )
  expect(html).toContain('Open sessions')
  expect(html).toContain('Focus mode')
  expect(html).toContain('aria-haspopup="menu"')
  expect(html).not.toContain('role="tab"')
  expect(html).not.toContain('data-split')
  expect(html).toContain('title="active"')
  expect(html).not.toContain('title="unselected"')
  expect(html).toContain('Mounted unselected')
  expect(panelIds(layout)).toEqual(['unselected', 'active'])
})
