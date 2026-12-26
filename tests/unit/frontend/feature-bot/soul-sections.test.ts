import { expect, it } from 'vitest'
import { soulSections } from '../../../../frontend/feature-bot/internal/soulSections.js'

it('changes only one section, leaving custom documents intact', () => {
  for (const headings of [['角色与职责', '工作方式'], ['Role & Responsibilities', 'Working Style']]) {
    const source = '# Bot\n\n## ' + headings[0] + '\nRole\n\n## ' + headings[1] + '\n- Work\n'
    const parts = soulSections(source)!
    expect(parts.role.replace('Revised')).toBe(source.replace('\nRole\n', '\nRevised\n'))
    expect(parts.style.read(parts.style.replace('Step 1\nStep 2'))).toBe('Step 1\nStep 2')
    expect(soulSections(source + '\n## Custom\nDetails')).toBeUndefined()
    expect(soulSections('~~~\n' + source + '~~~')).toBeUndefined()
  }
  expect(soulSections('# My own instructions')).toBeUndefined()
})
