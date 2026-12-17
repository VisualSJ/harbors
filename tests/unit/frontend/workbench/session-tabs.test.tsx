import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { LayoutSurface } from '../../../../frontend/workbench/internal/LayoutSurface.js'
import { emptyLayout, place } from '../../../../frontend/workbench/internal/layout.js'

it('keeps full session titles while showing compact captions and status icons on open and extra tabs', () => {
  const title = '检查 README.md。然后运行测试。'
  const html = renderToStaticMarkup(
    <LayoutSurface
      layout={place(place(emptyLayout(), 'home'), 'chat')}
      onChange={() => {}}
      onClose={() => {}}
      tabLeading={<button>Show sidebar</button>}
      title={id => id === 'home' ? 'Home' : title}
      statusDot={() => ({ tone: 'idle', icon: 'chat' })}
      extraTabs={() => [{
        id: 'cmd', title: 'pnpm test', statusDot: { tone: 'running', pulse: true, icon: 'terminal' },
        onSelect: () => {}
      }]}
      renderPanel={() => null}
    />
  )
  expect(html).toContain('title="' + title + '"')
  expect(html).toContain('>检查 README.md</span>')
  expect(html.match(/class="hb-status-icon"/g)).toHaveLength(3)
  expect(html).toContain('Show sidebar')
  expect(html.indexOf('Show sidebar')).toBeLessThan(html.indexOf('role="tablist"'))
  expect(html).not.toContain('lucide-house')
  expect(html).toContain('>Home</span>')
  expect(html).toContain('lucide-message-square')
  expect(html).toContain('lucide-terminal')
  expect(html).toContain('hb-status-dot--pulse')
})

it('keeps just the sidebar toggle in the tab bar and moves actions into the sidebar', () => {
  const html = renderToStaticMarkup(
    <LayoutSurface
      layout={place(emptyLayout(), 'project-chat')}
      onChange={() => {}}
      onClose={() => {}}
      title={() => 'Project chat'}
      scope={() => 'project:a'}
      scopeTools={{
        trigger: <button>Open sidebar</button>,
        render: actions => <aside>{actions}</aside>
      }}
      actions={() => <button>Worker actions</button>}
      menuItems={() => [{ id: 'details', label: 'Details', onSelect: () => {} }]}
      renderPanel={() => null}
    />
  )
  const [bar, sidebar] = html.split('<aside>')
  expect(bar).toContain('Open sidebar')
  expect(bar).not.toContain('aria-haspopup="menu"')
  expect(bar).not.toContain('Worker actions')
  expect(sidebar).toContain('Worker actions')
  expect(sidebar).toContain('aria-haspopup="menu"')
})
