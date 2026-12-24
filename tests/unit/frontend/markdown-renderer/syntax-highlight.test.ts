import { describe, expect, it } from 'vitest'
import {
  detectSyntaxLanguage,
  highlightCodeLines
} from '../../../../frontend/markdown-renderer/index.js'

describe('syntax-highlight zero-dependency lexical tokenizer and diff classifier', () => {
  it('detects languages across extensions, Dockerfile/Makefile basenames, and git diff headers', () => {
    expect(detectSyntaxLanguage('frontend/main.tsx')).toBe('ts')
    expect(detectSyntaxLanguage('package.json')).toBe('json')
    expect(detectSyntaxLanguage('scripts/build.py')).toBe('python')
    expect(detectSyntaxLanguage('cmd/server.go')).toBe('go')
    expect(detectSyntaxLanguage('src/lib.rs')).toBe('rust')
    expect(detectSyntaxLanguage('Dockerfile.prod')).toBe('shell')
    expect(detectSyntaxLanguage('Makefile')).toBe('shell')
    expect(detectSyntaxLanguage('index.html')).toBe('markup')
    expect(detectSyntaxLanguage('tokens.css')).toBe('css')
    expect(detectSyntaxLanguage('ci.yml')).toBe('yaml')
    expect(detectSyntaxLanguage('Cargo.toml')).toBe('toml')
    expect(detectSyntaxLanguage('schema.sql')).toBe('sql')
    expect(detectSyntaxLanguage('README.md')).toBe('markdown')
    expect(detectSyntaxLanguage('fix.patch')).toBe('diff')
    expect(detectSyntaxLanguage('unknown.txt', 'diff --git a/a.ts b/a.ts\n')).toBe('diff')
  })

  it('classifies unified diff lines into meta, hunk, add, del, and normal context', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,3 +1,3 @@',
      ' const keep = 1',
      '-const oldVal = 2',
      '+const newVal = 3'
    ].join('\n')
    const lines = highlightCodeLines(diff, 'diff')
    expect(lines.map((l) => l.diffKind)).toEqual([
      'meta',
      'meta',
      'meta',
      'hunk',
      'normal',
      'del',
      'add'
    ])
  })

  it('tokenizes TypeScript, JSON, Python multi-line strings, Rust lifetimes, Shell, HTML, CSS, YAML/TOML, SQL, and Markdown', () => {
    // TypeScript with multi-line comment, decorator, keyword, type, call, string, number
    const tsLines = highlightCodeLines(
      ['/* start', '   end */', '@Component', 'export function greet(name: string) { return `hi ${name}` || 42 }'].join('\n'),
      'ts'
    )
    expect(tsLines[0]!.tokens[0]?.kind).toBe('comment')
    expect(tsLines[1]!.tokens[0]?.kind).toBe('comment')
    expect(tsLines[2]!.tokens[0]?.kind).toBe('type')
    const tsKinds = tsLines[3]!.tokens.map((t) => `${t.kind}:${t.text.trim()}`).filter((s) => !s.endsWith(':'))
    expect(tsKinds).toContain('keyword:export')
    expect(tsKinds).toContain('keyword:function')
    expect(tsKinds).toContain('function:greet')
    expect(tsKinds).toContain('type:string')
    expect(tsKinds).toContain('number:42')

    // JSON property keys vs string values
    const jsonLines = highlightCodeLines('{"name": "harbor", "port": 4310, "ok": true}', 'json')
    const jsonKinds = jsonLines[0]!.tokens.map((t) => [t.kind, t.text])
    expect(jsonKinds).toContainEqual(['function', '"name"'])
    expect(jsonKinds).toContainEqual(['string', '"harbor"'])
    expect(jsonKinds).toContainEqual(['number', '4310'])
    expect(jsonKinds).toContainEqual(['number', 'true'])

    // Python multi-line triple quotes
    const pyLines = highlightCodeLines('"""doc\nline2"""\ndef run():\n  return True', 'python')
    expect(pyLines[0]!.tokens[0]?.kind).toBe('string')
    expect(pyLines[1]!.tokens[0]?.kind).toBe('string')
    expect(pyLines[2]!.tokens.some((t) => t.kind === 'keyword' && t.text === 'def')).toBe(true)

    // Rust lifetime vs string and attribute
    const rsLines = highlightCodeLines('#[derive(Debug)]\npub fn borrow<\'a>(s: &\'a str) -> Option<usize> { Some(1) }', 'rust')
    expect(rsLines[0]!.tokens[0]?.kind).toBe('type')
    expect(rsLines[1]!.tokens.some((t) => t.kind === 'type' && t.text === "'a")).toBe(true)
    expect(rsLines[1]!.tokens.some((t) => t.kind === 'type' && t.text === 'Option')).toBe(true)

    // HTML / Markup, CSS, YAML, SQL, Markdown
    const htmlLines = highlightCodeLines('<!-- note --><div class="box">Hi</div>', 'markup')
    expect(htmlLines[0]!.tokens.some((t) => t.kind === 'comment')).toBe(true)
    expect(htmlLines[0]!.tokens.some((t) => t.kind === 'keyword' && t.text === '<div')).toBe(true)
    expect(htmlLines[0]!.tokens.some((t) => t.kind === 'type' && t.text === 'class')).toBe(true)

    const cssLines = highlightCodeLines('@media (max-width: 760px) { .a { color: var(--fg); width: 10px; background: #fff; } }', 'css')
    expect(cssLines[0]!.tokens.some((t) => t.kind === 'keyword' && t.text === '@media')).toBe(true)
    expect(cssLines[0]!.tokens.some((t) => t.kind === 'type' && t.text === '--fg')).toBe(true)

    const yamlLines = highlightCodeLines('port: 4310 # listen', 'yaml')
    expect(yamlLines[0]!.tokens.some((t) => t.kind === 'function' && t.text === 'port')).toBe(true)
    expect(yamlLines[0]!.tokens.some((t) => t.kind === 'comment')).toBe(true)

    const sqlLines = highlightCodeLines('SELECT id FROM sessions WHERE active = TRUE -- ok', 'sql')
    expect(sqlLines[0]!.tokens.some((t) => t.kind === 'keyword' && t.text === 'SELECT')).toBe(true)
    expect(sqlLines[0]!.tokens.some((t) => t.kind === 'comment')).toBe(true)

    const mdLines = highlightCodeLines('# Heading\nUse `pnpm check` and [guide](./a.md)', 'markdown')
    expect(mdLines[0]!.tokens[0]?.kind).toBe('function')
    expect(mdLines[1]!.tokens.some((t) => t.kind === 'string' && t.text === '`pnpm check`')).toBe(true)
  })
})
