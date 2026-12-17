import { expect, it } from 'vitest'
import { taskMarkdown } from '../../../../frontend/feature-task/internal/task-view.js'

it('previews layout and alt text without rewriting example markup inside a fence', () => {
  const example = '<img src="/image" alt="Logo" />'
  const source = ['<div align="center">', example, '# Title', '</div>', '~~~html', example, '~~~']
  expect(taskMarkdown(source.join('\n')).split('\n')).toEqual([
    '',
    'Logo',
    '# Title',
    '',
    '~~~html',
    example,
    '~~~'
  ])
})
