import { describe, expect, it } from 'vitest'
import {
  bareMentionResource,
  bareResource,
  classifyResourcePath,
  extractPrimaryToolCallFile,
  extractToolCallFilePaths,
  formatResourceLineLabel,
  isAudioResource,
  isImageResource,
  isPdfResource,
  isProjectRelativeResourcePath,
  isVideoResource,
  matchInlineCodeResource,
  parseResourceRef,
  tokenizePromptResources
} from '../../../../contracts/primitives/index.js'

describe('resource-links shared path, line range, mention, and tool-call parsing', () => {
  it('parses :line, :line:col, :start-end, #L10, and #L10-L20 without mangling http(s) ports', () => {
    expect(parseResourceRef('frontend/main.tsx:45')).toEqual({
      raw: 'frontend/main.tsx:45',
      path: 'frontend/main.tsx',
      lineRange: { startLine: 45 }
    })
    expect(parseResourceRef('./src/app.ts:12:8')).toEqual({
      raw: './src/app.ts:12:8',
      path: './src/app.ts',
      lineRange: { startLine: 12, column: 8 }
    })
    expect(parseResourceRef('/workspace/app.py:30-42')).toEqual({
      raw: '/workspace/app.py:30-42',
      path: '/workspace/app.py',
      lineRange: { startLine: 30, endLine: 42 }
    })
    expect(parseResourceRef('file:///Users/tester/docs/README.md#L10-L20')).toEqual({
      raw: 'file:///Users/tester/docs/README.md#L10-L20',
      path: 'file:///Users/tester/docs/README.md',
      lineRange: { startLine: 10, endLine: 20 }
    })
    expect(parseResourceRef('docs/guide.md#l7')).toEqual({
      raw: 'docs/guide.md#l7',
      path: 'docs/guide.md',
      lineRange: { startLine: 7 }
    })

    // HTTP(S) URLs with ports must stay untouched
    expect(parseResourceRef('http://localhost:3000/preview')).toEqual({
      raw: 'http://localhost:3000/preview',
      path: 'http://localhost:3000/preview'
    })
    expect(parseResourceRef('https://example.com:8443/a.png')).toEqual({
      raw: 'https://example.com:8443/a.png',
      path: 'https://example.com:8443/a.png'
    })

    expect(formatResourceLineLabel({ startLine: 12 })).toBe('L12')
    expect(formatResourceLineLabel({ startLine: 10, endLine: 20 })).toBe('L10–L20')
  })

  it('recognizes prefix-less project-relative paths and container roots while strictly rejecting domains, commands, and identifiers', () => {
    expect(isProjectRelativeResourcePath('frontend/main.tsx')).toBe(true)
    expect(isProjectRelativeResourcePath('server/bootstrap/internal/resources.ts:45')).toBe(true)
    expect(isProjectRelativeResourcePath('docs/README')).toBe(true)
    expect(isProjectRelativeResourcePath('.github/workflows/ci.yml')).toBe(true)

    // Strict anti-false-positive rejections
    expect(isProjectRelativeResourcePath('console.log')).toBe(false)
    expect(isProjectRelativeResourcePath('node.js')).toBe(false)
    expect(isProjectRelativeResourcePath('v1.2.3')).toBe(false)
    expect(isProjectRelativeResourcePath('package.json')).toBe(false)
    expect(isProjectRelativeResourcePath('example.com/index.html')).toBe(false)
    expect(isProjectRelativeResourcePath('github.com/itharbors/harbors/README.md')).toBe(false)
    expect(isProjectRelativeResourcePath('node scripts/check.mjs')).toBe(false)
    expect(isProjectRelativeResourcePath('text/plain')).toBe(false)
    expect(isProjectRelativeResourcePath('origin/main')).toBe(false)
    expect(isProjectRelativeResourcePath('./already-explicit.ts')).toBe(false)
    expect(isProjectRelativeResourcePath('/abs/file.ts')).toBe(false)

    // Inline code matching
    expect(matchInlineCodeResource('frontend/main.tsx:45')).toEqual({
      raw: 'frontend/main.tsx:45',
      path: 'frontend/main.tsx',
      lineRange: { startLine: 45 }
    })
    expect(matchInlineCodeResource('/workspace/service/Dockerfile#L5')).toEqual({
      raw: '/workspace/service/Dockerfile#L5',
      path: '/workspace/service/Dockerfile',
      lineRange: { startLine: 5 }
    })
    expect(matchInlineCodeResource('/srv/api/config.toml')).toMatchObject({ path: '/srv/api/config.toml' })
    expect(matchInlineCodeResource('/root/notes.md')).toMatchObject({ path: '/root/notes.md' })
    expect(matchInlineCodeResource('/app/src/main.rs:9:3')).toMatchObject({
      path: '/app/src/main.rs',
      lineRange: { startLine: 9, column: 3 }
    })
    expect(matchInlineCodeResource('console.log')).toBeNull()
    expect(matchInlineCodeResource('node.js')).toBeNull()
    expect(matchInlineCodeResource('v1.2.3')).toBeNull()
    expect(matchInlineCodeResource('node scripts/check.mjs')).toBeNull()

    // Bare resource matching in prose
    const prose = 'Check server/bootstrap/internal/resources.ts:45 and /workspace/demo/app.go#L3-L8.'
    expect(bareResource(prose, prose.indexOf('server/'))).toBe('server/bootstrap/internal/resources.ts:45')
    expect(bareResource(prose, prose.indexOf('/workspace/'))).toBe('/workspace/demo/app.go#L3-L8')
  })

  it('tokenizes user prompts with @mentions, local paths, inline code paths, and external URLs without matching emails or usernames', () => {
    expect(bareMentionResource('See @AGENTS.md and @frontend/main.tsx:12', 4)).toEqual({
      raw: '@AGENTS.md',
      path: 'AGENTS.md'
    })
    expect(bareMentionResource('See @AGENTS.md and @frontend/main.tsx:12', 19)).toEqual({
      raw: '@frontend/main.tsx:12',
      path: 'frontend/main.tsx',
      lineRange: { startLine: 12 }
    })
    expect(bareMentionResource('Email user@example.com or @visualsj', 10)).toBeNull()
    expect(bareMentionResource('Email user@example.com or @visualsj', 26)).toBeNull()

    const tokens = tokenizePromptResources(
      'Please inspect @frontend/main.tsx:15, `./shot.png`, [spec](docs/README.md#L2-L6), and https://example.com/docs.'
    )
    expect(tokens.filter((t) => t.type === 'resource')).toEqual([
      {
        type: 'resource',
        raw: '@frontend/main.tsx:15',
        label: '@frontend/main.tsx:15',
        path: 'frontend/main.tsx',
        lineRange: { startLine: 15 }
      },
      {
        type: 'resource',
        raw: '`./shot.png`',
        label: './shot.png',
        path: './shot.png',
        code: true
      },
      {
        type: 'resource',
        raw: '[spec](docs/README.md#L2-L6)',
        label: 'spec',
        path: 'docs/README.md',
        lineRange: { startLine: 2, endLine: 6 }
      }
    ])
    expect(tokens.filter((t) => t.type === 'external-link')).toEqual([
      { type: 'external-link', href: 'https://example.com/docs', label: 'https://example.com/docs' }
    ])
  })

  it('extracts file paths and line ranges from file-oriented tool calls while ignoring shell/search tools', () => {
    expect(
      extractPrimaryToolCallFile('read_file', undefined, {
        Path: '/repo/src/index.ts',
        StartLine: 10,
        EndLine: 25
      })
    ).toEqual({
      path: '/repo/src/index.ts',
      lineRange: { startLine: 10, endLine: 25 }
    })
    expect(
      extractPrimaryToolCallFile('File src/App.tsx:18', undefined, {})
    ).toEqual({
      path: 'src/App.tsx',
      lineRange: { startLine: 18 }
    })
    expect(
      extractToolCallFilePaths('apply_patch', undefined, {
        changes: [{ path: 'src/a.ts' }, { file_path: 'src/b.ts:10' }]
      })
    ).toEqual(['src/a.ts', 'src/b.ts'])
    expect(
      extractPrimaryToolCallFile('bash', undefined, { command: 'cat src/a.ts' })
    ).toBeNull()
    expect(
      extractPrimaryToolCallFile('grep', undefined, { path: 'src/a.ts', pattern: 'foo' })
    ).toBeNull()
  })

  it('classifies PDF, audio, video, image, text, and binary resources accurately', () => {
    expect(isPdfResource('report.pdf#L1')).toBe(true)
    expect(isAudioResource('voice.mp3')).toBe(true)
    expect(isAudioResource('clip.m4a')).toBe(true)
    expect(isVideoResource('movie.webm')).toBe(true)
    expect(isImageResource('diagram.svg')).toBe(true)

    expect(classifyResourcePath('spec.pdf')).toEqual({ mime: 'application/pdf', kind: 'pdf' })
    expect(classifyResourcePath('podcast.ogg')).toEqual({ mime: 'audio/ogg', kind: 'audio' })
    expect(classifyResourcePath('changes.diff')).toEqual({ mime: 'text/plain', kind: 'text' })
    expect(classifyResourcePath('bundle.zip')).toEqual({
      mime: 'application/octet-stream',
      kind: 'binary'
    })
  })
})
