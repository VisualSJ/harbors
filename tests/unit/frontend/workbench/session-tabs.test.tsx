import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { LayoutSurface } from '../../../../frontend/workbench/internal/LayoutSurface.js'
import { emptyLayout, panelIds, place } from '../../../../frontend/workbench/internal/layout.js'

it('renders a single current-view header bar without static wireframe icons or tablist, showing dots only for non-idle states', () => {
  const title = '检查 README.md。然后运行测试。'
  const html = renderToStaticMarkup(
    <LayoutSurface
      layout={place(place(emptyLayout(), 'home'), 'chat')}
      onChange={() => {}}
      tabLeading={<button>Show sidebar</button>}
      title={id => id === 'home' ? 'Home' : title}
      subtitle={id => id === 'chat' ? 'Harbors · main' : undefined}
      statusDot={() => ({ tone: 'running', pulse: true })}
      renderPanel={() => null}
    />
  )
  expect(html).not.toContain('role="tablist"')
  expect(html).not.toContain('role="tab"')
  expect(html).toContain('class="hb-dock-header"')
  expect(html).toContain('class="hb-dock-bar__divider"')
  expect(html).toContain('title="' + title + '"')
  expect(html).toContain('>检查 README.md</span>')
  expect(html).toContain('>Harbors · main</span>')
  expect(html).toContain('Show sidebar')
  expect(html).not.toContain('lucide-message-square')
  expect(html).toContain('hb-status-dot--pulse')
  expect(html).not.toContain('>Home</span>')

  const idleHtml = renderToStaticMarkup(
    <LayoutSurface
      layout={place(emptyLayout(), 'chat')}
      onChange={() => {}}
      title={() => 'Idle chat'}
      statusDot={() => ({ tone: 'idle', pulse: false, label: 'Idle' })}
      renderPanel={() => null}
    />
  )
  expect(idleHtml).not.toContain('hb-status-dot')
  expect(idleHtml).not.toContain('lucide-message-square')

  const exitedHtml = renderToStaticMarkup(
    <LayoutSurface
      layout={place(emptyLayout(), 'term')}
      onChange={() => {}}
      title={() => 'Old shell'}
      statusDot={() => ({ tone: 'muted', pulse: false, label: 'Exited' })}
      renderPanel={() => null}
    />
  )
  expect(exitedHtml).not.toContain('lucide-terminal')
  expect(exitedHtml).toContain('>Exited</span>')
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
  expect(html).toContain('>Details</v-button>')
  expect(html).not.toContain('aria-haspopup="menu"')
  expect(html).not.toContain('role="tab"')
  expect(html).not.toContain('data-split')
  expect(html).toContain('title="active"')
  expect(html).not.toContain('title="unselected"')
  expect(html).toContain('Mounted unselected')
  expect(panelIds(layout)).toEqual(['unselected', 'active'])
})

it('renders explicit headerLeading return-to-parent pill inside .hb-dock-header when focused on a child Worker', () => {
  const layout = place(emptyLayout(), 'worker-1')
  const html = renderToStaticMarkup(
    <LayoutSurface
      layout={layout}
      onChange={() => {}}
      tabLeading={<button>Toggle nav</button>}
      headerLeading={(id) =>
        id === 'worker-1' ? (
          <button type="button" className="hb-back-parent-pill" title="返回主会话：优化讨论">
            ← 主会话
          </button>
        ) : null
      }
      title={() => '前端滚动锁定与换行'}
      renderPanel={() => null}
    />
  )
  const headerIdx = html.indexOf('class="hb-dock-header"')
  const pillIdx = html.indexOf('class="hb-back-parent-pill"')
  const titleIdx = html.indexOf('>前端滚动锁定与换行</span>')
  expect(headerIdx).toBeGreaterThan(-1)
  expect(pillIdx).toBeGreaterThan(headerIdx)
  expect(titleIdx).toBeGreaterThan(pillIdx)
})

it('keeps a menu for sessions with additional actions', () => {
  const html = renderToStaticMarkup(
    <LayoutSurface layout={place(emptyLayout(), 'term')} onChange={() => {}}
      title={() => 'Shell'} renderPanel={() => null}
      menuItems={() => [
        { id: 'details', label: 'Details', onSelect: () => {} },
        { id: 'preferences', label: 'Preferences', onSelect: () => {} }
      ]} />
  )
  expect(html).toContain('aria-haspopup="menu"')
})
