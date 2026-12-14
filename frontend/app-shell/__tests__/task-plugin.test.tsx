import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { taskPlugin } from '../../feature-task/index.js'
import { PluginPage } from '../internal/PluginPage.js'

it('renders the sidebar entry but defers mounting the page until selected', () => {
  const { Entry } = taskPlugin.page
  expect(renderToStaticMarkup(<Entry active onSelect={() => {}} />)).toContain('aria-current="page"')
  expect(renderToStaticMarkup(
    <PluginPage plugin={taskPlugin} active={false} sessions={[]} projects={[]} bots={[]} openSession={() => {}} />
  )).toBe('')
})
