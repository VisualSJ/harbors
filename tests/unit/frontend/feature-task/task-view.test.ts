import { expect, it } from 'vitest'
import {
  checklistCounts,
  parseChecklist,
  serializeChecklist,
  taskMarkdown
} from '../../../../frontend/feature-task/internal/task-view.js'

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

it('parses and serializes Markdown checklists while upgrading legacy plain-text lines seamlessly', () => {
  const legacy = 'All tests pass\n- [x] Zero hardcoded colors\n* [ ] Mobile parity'
  const parsed = parseChecklist(legacy)
  expect(parsed).toEqual([
    { checked: false, text: 'All tests pass' },
    { checked: true, text: 'Zero hardcoded colors' },
    { checked: false, text: 'Mobile parity' }
  ])
  expect(checklistCounts(legacy)).toEqual({ done: 1, total: 3 })
  expect(serializeChecklist(parsed)).toBe(
    '- [ ] All tests pass\n- [x] Zero hardcoded colors\n- [ ] Mobile parity'
  )
  expect(checklistCounts('')).toBeUndefined()
})
