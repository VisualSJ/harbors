import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { taskPlugin } from '../../../../frontend/feature-task/index.js'
import { PluginPage } from '../../../../frontend/app-shell/internal/PluginPage.js'

it('renders the sidebar entry but defers mounting the page until selected', () => {
  const { Entry } = taskPlugin.page
  expect(renderToStaticMarkup(<Entry active onSelect={() => {}} />)).toContain('aria-current="page"')
  expect(renderToStaticMarkup(<PluginPage plugin={taskPlugin} active={false} />)).toBe('')
})

it('exposes a standalone sidebar entry with no conversation chat accessory', () => {
  expect('Accessory' in taskPlugin.page).toBe(false)
  const { Entry } = taskPlugin.page
  const html = renderToStaticMarkup(<Entry active={false} onSelect={() => {}} />)
  expect(html).toMatch(/任务中心|Tasks/)
  expect(html).not.toMatch(/循环任务|Recurring tasks/)
})
