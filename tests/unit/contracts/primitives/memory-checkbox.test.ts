import { describe, expect, it } from 'vitest'
import {
  annotateMemoryWithAnchors,
  computeMemoryLineAnchor,
  countPendingMemoryEntries,
  filterActiveMemoryMarkdown,
  parseMemoryEntries,
  removeMemoryEntry,
  toggleMemoryCheckbox
} from '@harbor/contracts'

describe('memory-checkbox primitives', () => {
  it('parses active, checked, pending, headings, comments and protects fenced code blocks', () => {
    const md = [
      '# Bot Memory',
      '- Plain durable preference',
      '- [x] Checked rule <!-- ev:sess_1#12 -->',
      '- [X] Uppercase checked rule',
      '- [ ] Pending candidate <!-- ev:sess_2#34 -->',
      '```markdown',
      '- [ ] Example checkbox inside backtick fence <!-- ev:sess_9#1 -->',
      '```',
      '~~~',
      '- [ ] Example checkbox inside tilde fence',
      '~~~'
    ].join('\n') + '\n'

    const entries = parseMemoryEntries(md)
    expect(entries.filter((e) => e.pending)).toHaveLength(1)
    expect(countPendingMemoryEntries(md)).toBe(1)

    const checked = entries.find((e) => e.text === 'Checked rule')!
    expect(checked.checked).toBe(true)
    expect(checked.active).toBe(true)
    expect(checked.evidenceRef).toBe('sess_1#12')
    expect(checked.evidenceSessionId).toBe('sess_1')
    expect(checked.evidenceSeq).toBe(12)

    const pending = entries.find((e) => e.pending)!
    expect(pending.text).toBe('Pending candidate')
    expect(pending.evidenceSessionId).toBe('sess_2')
    expect(pending.evidenceSeq).toBe(34)

    const insideFence = entries.filter((e) => e.rawLine.includes('Example checkbox'))
    expect(insideFence).toHaveLength(2)
    expect(insideFence.every((e) => e.inCodeBlock && !e.pending && e.active)).toBe(true)
  })

  it('filters unchecked lines and strips trailing metadata comments while preserving code blocks', () => {
    const md = [
      '## Rules',
      '- Keep tests fast <!-- ev:sess_a#5 -->',
      '- [x] Always run pnpm check <!-- ev:sess_a#10 -->',
      '- [ ] Unapproved candidate <!-- ev:sess_b#20 -->',
      '```md',
      '- [ ] Keep this fenced example <!-- ev:sess_c#1 -->',
      '```',
      '- [ ] Another pending <!-- ev:sess_b#21 replaces:L2#deadbe -->'
    ].join('\n') + '\n'

    const filtered = filterActiveMemoryMarkdown(md)
    expect(filtered).toBe(
      [
        '## Rules',
        '- Keep tests fast',
        '- [x] Always run pnpm check',
        '```md',
        '- [ ] Keep this fenced example <!-- ev:sess_c#1 -->',
        '```'
      ].join('\n') + '\n'
    )
  })

  it('toggles checkboxes and automatically removes replaced old lines on approval', () => {
    const oldLine = '- [x] Use npm test to verify builds'
    const anchor = computeMemoryLineAnchor(oldLine, 2)
    const md = [
      '## Build',
      oldLine,
      `- [ ] [替换上条] Use pnpm test to verify builds <!-- ev:sess_9#42 replaces:${anchor} -->`,
      '- Keep unrelated rule'
    ].join('\n') + '\n'

    const afterApprove = toggleMemoryCheckbox(md, 2, true)
    expect(afterApprove).toBe(
      [
        '## Build',
        '- [x] Use pnpm test to verify builds <!-- ev:sess_9#42 -->',
        '- Keep unrelated rule'
      ].join('\n') + '\n'
    )

    // Still resolves replacement by hash even if line numbers shifted before user clicked.
    const shiftedMd = [
      '# Header',
      '',
      '## Build',
      oldLine,
      `- [ ] [替换上条] Use pnpm test to verify builds <!-- ev:sess_9#42 replaces:${anchor} -->`
    ].join('\n') + '\n'
    const afterShiftedApprove = toggleMemoryCheckbox(shiftedMd, 4, true)
    expect(afterShiftedApprove).not.toContain('Use npm test')
    expect(afterShiftedApprove).toContain('- [x] Use pnpm test to verify builds <!-- ev:sess_9#42 -->')
  })

  it('removes a single line cleanly and annotates active lines with anchors', () => {
    const md = ['# Title', '- [ ] Candidate A', '- [x] Active B'].join('\n') + '\n'
    expect(removeMemoryEntry(md, 1)).toBe(['# Title', '- [x] Active B'].join('\n') + '\n')

    const annotated = annotateMemoryWithAnchors(md)
    expect(annotated).toContain('# Title')
    expect(annotated).toMatch(/\[L3#[0-9a-f]{6}\] - \[x\] Active B/)
  })
})
