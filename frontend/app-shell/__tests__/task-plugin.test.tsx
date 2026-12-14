import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { recurringPlugin, taskPlugin } from '../../feature-task/index.js'
import { PluginPage } from '../internal/PluginPage.js'

it('renders the sidebar entry but defers mounting the page until selected', () => {
  const { Entry } = taskPlugin.page
  expect(renderToStaticMarkup(<Entry active onSelect={() => {}} />)).toContain('aria-current="page"')
  expect(renderToStaticMarkup(
    <PluginPage plugin={taskPlugin} active={false} sessions={[]} projects={[]} bots={[]} openSession={() => {}} />
  )).toBe('')
})

it('offers recurring work as a separate sidebar page and keeps task controls out of chat', () => {
  expect(taskPlugin.page).not.toHaveProperty('Accessory')
  expect(recurringPlugin.id).not.toBe(taskPlugin.id)
  const { Entry } = recurringPlugin.page
  expect(renderToStaticMarkup(<Entry active onSelect={() => {}} />)).toMatch(/循环任务|Recurring tasks/)
})
