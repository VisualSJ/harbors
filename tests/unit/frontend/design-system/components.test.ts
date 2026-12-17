import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { getBannerRole } from '../../../../frontend/design-system/internal/Banner.js'
import { resolveCopyButtonLabel } from '../../../../frontend/design-system/internal/CopyButton.js'
import { getModalClassName } from '../../../../frontend/design-system/internal/Modal.js'
import { getNextSegmentedValue, type SegmentedOption } from '../../../../frontend/design-system/internal/SegmentedControl.js'
import { getSelectTriggerClassName } from '../../../../frontend/design-system/internal/Select.js'

function hasNativeSelect(node: ts.Node): boolean {
  if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
    if (ts.isIdentifier(node.tagName) && node.tagName.text === 'select') return true
  }
  return ts.forEachChild(node, hasNativeSelect) ?? false
}

describe('design-system primitive helpers', () => {
  it('computes modal class names across sizes and default/security surfaces', () => {
    expect(getModalClassName()).toBe('hb-modal hb-modal--md')
    expect(getModalClassName('sm', 'default')).toBe('hb-modal hb-modal--sm')
    expect(getModalClassName('lg', 'security', 'extra-class')).toBe(
      'hb-modal hb-modal--lg hb-modal--security extra-class'
    )
  })

  it('assigns accessible live-region roles to Banner variants', () => {
    expect(getBannerRole('danger')).toBe('alert')
    expect(getBannerRole('warning')).toBe('alert')
    expect(getBannerRole('info')).toBe('status')
    expect(getBannerRole('success')).toBe('status')
  })

  it('navigates SegmentedControl options via keyboard while skipping disabled entries', () => {
    const options: readonly SegmentedOption<'agent' | 'terminal' | 'split' | 'diff'>[] = [
      { value: 'agent', label: 'Agent Chat' },
      { value: 'terminal', label: 'Terminal', disabled: true },
      { value: 'split', label: 'Split' },
      { value: 'diff', label: 'Diff' }
    ]

    expect(getNextSegmentedValue(options, 'agent', 'ArrowRight')).toBe('split')
    expect(getNextSegmentedValue(options, 'split', 'ArrowLeft')).toBe('agent')
    expect(getNextSegmentedValue(options, 'agent', 'ArrowLeft')).toBe('diff')
    expect(getNextSegmentedValue(options, 'diff', 'ArrowRight')).toBe('agent')
    expect(getNextSegmentedValue(options, 'split', 'Home')).toBe('agent')
    expect(getNextSegmentedValue(options, 'agent', 'End')).toBe('diff')
    expect(getNextSegmentedValue(options, 'agent', 'Enter')).toBeNull()
  })

  it('resolves CopyButton default and transient copied labels cleanly', () => {
    expect(resolveCopyButtonLabel(false)).toBe('Copy')
    expect(resolveCopyButtonLabel(true)).toBe('Copied')
    expect(resolveCopyButtonLabel(false, 'Copy response', 'Response copied')).toBe('Copy response')
    expect(resolveCopyButtonLabel(true, 'Copy response', 'Response copied')).toBe('Response copied')
  })

  it('computes Radix Select trigger class names for default and pill tones', () => {
    expect(getSelectTriggerClassName()).toBe(
      'hb-radix-select__trigger hb-radix-select__trigger--default'
    )
    expect(getSelectTriggerClassName('pill', 'accent')).toBe(
      'hb-radix-select__trigger hb-radix-select__trigger--pill hb-radix-select__trigger--accent'
    )
    expect(getSelectTriggerClassName('pill', 'warning', { className: 'extra' })).toBe(
      'hb-radix-select__trigger hb-radix-select__trigger--pill hb-radix-select__trigger--warning extra'
    )
  })

  it('detects paired and self-closing native tags without flagging Select or comments', () => {
    const check = (tsx: string) => hasNativeSelect(ts.createSourceFile('test.tsx', tsx, ts.ScriptTarget.Latest))
    expect(check('<div><select></select></div>')).toBe(true)
    expect(check('<Select><select/></Select>')).toBe(true)
    expect(check('<Select>{/* <select> */}</Select>')).toBe(false)
  })

  it('forbids native select elements throughout app-shell and feature modules', () => {
    const root = fileURLToPath(new URL('../../../../frontend/', import.meta.url))
    const features = readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.startsWith('feature-'))
      .map(entry => entry.name)
    expect(features.length).toBeGreaterThan(0)

    const offenders: string[] = []
    for (const name of ['app-shell', ...features]) {
      const dir = path.join(root, name, 'internal')
      const files = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.tsx'))
      expect(files.length, name).toBeGreaterThan(0)
      for (const file of files) {
        const fullPath = path.join(dir, file)
        const source = ts.createSourceFile(file, readFileSync(fullPath, 'utf8'), ts.ScriptTarget.Latest)
        if (hasNativeSelect(source)) offenders.push(path.relative(root, fullPath))
      }
    }
    expect(offenders).toEqual([])
  })
})
