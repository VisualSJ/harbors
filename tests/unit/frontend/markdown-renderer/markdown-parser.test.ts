import { describe, expect, it } from 'vitest'
import {
  collectPreviewableImages,
  extractExternalImageDomain,
  extractLocalFilePath,
  isAutoRenderableImageSrc,
  isExternalHttpUrl,
  isImageHref,
  parseInlineMarkdown,
  parseMarkdownBlocks
} from '../../../../frontend/markdown-renderer/internal/markdown-parser.js'

describe('markdown-parser', () => {
  it('parses headings h1 through h4 and clamps deeper levels to h4', () => {
    const blocks = parseMarkdownBlocks(
      '# Title\n\n## Section **One**\n\n### Subsection `code`\n\n##### Deep Heading'
    )
    expect(blocks).toHaveLength(4)
    expect(blocks[0]).toEqual({
      type: 'heading',
      level: 1,
      inlines: [{ type: 'text', value: 'Title' }]
    })
    expect(blocks[1]).toEqual({
      type: 'heading',
      level: 2,
      inlines: [
        { type: 'text', value: 'Section ' },
        { type: 'strong', children: [{ type: 'text', value: 'One' }] }
      ]
    })
    expect(blocks[2]).toEqual({
      type: 'heading',
      level: 3,
      inlines: [
        { type: 'text', value: 'Subsection ' },
        { type: 'code', value: 'code' }
      ]
    })
    expect(blocks[3]).toEqual({
      type: 'heading',
      level: 4,
      inlines: [{ type: 'text', value: 'Deep Heading' }]
    })
  })

  it('parses bullet lists, ordered lists, blockquotes, and horizontal rules', () => {
    const md = [
      '- First **item**',
      '* Second `inline` item',
      '',
      '1. Step one',
      '2. Step two',
      '',
      '> Quoted *note* here',
      '',
      '---'
    ].join('\n')

    const blocks = parseMarkdownBlocks(md)
    expect(blocks).toHaveLength(4)

    expect(blocks[0]).toEqual({
      type: 'list',
      ordered: false,
      start: 1,
      items: [
        [
          { type: 'text', value: 'First ' },
          { type: 'strong', children: [{ type: 'text', value: 'item' }] }
        ],
        [
          { type: 'text', value: 'Second ' },
          { type: 'code', value: 'inline' },
          { type: 'text', value: ' item' }
        ]
      ]
    })

    expect(blocks[1]).toEqual({
      type: 'list',
      ordered: true,
      start: 1,
      items: [[{ type: 'text', value: 'Step one' }], [{ type: 'text', value: 'Step two' }]]
    })

    expect(blocks[2]).toEqual({
      type: 'blockquote',
      blocks: [
        {
          type: 'paragraph',
          inlines: [
            { type: 'text', value: 'Quoted ' },
            { type: 'em', children: [{ type: 'text', value: 'note' }] },
            { type: 'text', value: ' here' }
          ]
        }
      ]
    })

    expect(blocks[3]).toEqual({ type: 'hr' })
  })

  it('parses inline bold, italic, strikethrough, inline code, and rejects unsafe link schemes', () => {
    const inlines = parseInlineMarkdown(
      'Run `pnpm **test**` for **bold**, *italic*, ~~old~~, [docs](https://example.com), and [bad](javascript:alert(1)).'
    )

    expect(inlines).toEqual([
      { type: 'text', value: 'Run ' },
      { type: 'code', value: 'pnpm **test**' },
      { type: 'text', value: ' for ' },
      { type: 'strong', children: [{ type: 'text', value: 'bold' }] },
      { type: 'text', value: ', ' },
      { type: 'em', children: [{ type: 'text', value: 'italic' }] },
      { type: 'text', value: ', ' },
      { type: 'strike', children: [{ type: 'text', value: 'old' }] },
      { type: 'text', value: ', ' },
      {
        type: 'link',
        label: [{ type: 'text', value: 'docs' }],
        href: 'https://example.com'
      },
      { type: 'text', value: ', and [bad](javascript:alert(1)).' }
    ])
  })

  it('parses GFM tables with alignments and inline formatting', () => {
    const md = [
      '| Module | Level | Status |',
      '| :--- | :---: | ---: |',
      '| `design-system` | **L0** | Ready |',
      '| `feature-agent-chat` | L2 | *Updated* |'
    ].join('\n')

    const blocks = parseMarkdownBlocks(md)
    expect(blocks).toHaveLength(1)
    expect(blocks[0]).toEqual({
      type: 'table',
      headers: [
        [{ type: 'text', value: 'Module' }],
        [{ type: 'text', value: 'Level' }],
        [{ type: 'text', value: 'Status' }]
      ],
      alignments: ['left', 'center', 'right'],
      rows: [
        [
          [{ type: 'code', value: 'design-system' }],
          [{ type: 'strong', children: [{ type: 'text', value: 'L0' }] }],
          [{ type: 'text', value: 'Ready' }]
        ],
        [
          [{ type: 'code', value: 'feature-agent-chat' }],
          [{ type: 'text', value: 'L2' }],
          [{ type: 'em', children: [{ type: 'text', value: 'Updated' }] }]
        ]
      ]
    })
  })

  it('parses fenced code blocks with language tags and handles streaming unclosed fences', () => {
    const md = [
      'Before',
      '',
      '```ts',
      'const x = 1',
      'export default x',
      '```',
      '',
      '```bash',
      'pnpm check'
    ].join('\n')

    const blocks = parseMarkdownBlocks(md)
    expect(blocks).toHaveLength(3)
    expect(blocks[0]).toEqual({
      type: 'paragraph',
      inlines: [{ type: 'text', value: 'Before' }]
    })
    expect(blocks[1]).toEqual({
      type: 'code',
      language: 'ts',
      content: 'const x = 1\nexport default x'
    })
    expect(blocks[2]).toEqual({
      type: 'code',
      language: 'bash',
      content: 'pnpm check'
    })
  })

  it('parses markdown images, file:// image links, extracts local paths, and rejects unsafe schemes', () => {
    const inlines = parseInlineMarkdown(
      '截图文件：[apple.png](file:///tmp/apple.png) 与 ![shot](/tmp/my%20shot.jpg) 和 ![bad](javascript:alert(1))'
    )

    expect(inlines).toEqual([
      { type: 'text', value: '截图文件：' },
      {
        type: 'link',
        label: [{ type: 'text', value: 'apple.png' }],
        href: 'file:///tmp/apple.png'
      },
      { type: 'text', value: ' 与 ' },
      {
        type: 'image',
        alt: 'shot',
        src: '/tmp/my%20shot.jpg'
      },
      { type: 'text', value: ' 和 ![bad](javascript:alert(1))' }
    ])

    expect(isImageHref('file:///tmp/apple.png')).toBe(true)
    expect(isImageHref('/tmp/notes.md')).toBe(false)
    expect(extractLocalFilePath('file:///tmp/apple.png')).toBe('/tmp/apple.png')
    expect(extractLocalFilePath('/tmp/my%20shot.jpg')).toBe('/tmp/my shot.jpg')
    expect(extractLocalFilePath('https://example.com/a.png')).toBeNull()

    expect(collectPreviewableImages(inlines)).toEqual([
      { src: 'file:///tmp/apple.png', alt: 'apple.png' },
      { src: '/tmp/my%20shot.jpg', alt: 'shot' }
    ])
  })

  it('blocks http(s):// external images from auto-preview while allowing data:, blob:, relative paths, and /api/local-image', () => {
    const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const blobUrl = 'blob:http://127.0.0.1:4310/11111111-2222-3333-4444-555555555555'
    const localEndpoint = '/api/local-image?path=%2Fworkspace%2Fshot.png'

    expect(isExternalHttpUrl('https://evil.example/tracker.png')).toBe(true)
    expect(isExternalHttpUrl('http://cdn.example.org/banner.jpg')).toBe(true)
    expect(isExternalHttpUrl(dataUrl)).toBe(false)
    expect(isExternalHttpUrl(blobUrl)).toBe(false)
    expect(extractExternalImageDomain('https://cdn.example.org:8443/a/b.png')).toBe('cdn.example.org:8443')

    expect(isAutoRenderableImageSrc('https://evil.example/tracker.png')).toBe(false)
    expect(isAutoRenderableImageSrc('http://evil.example/pixel.gif')).toBe(false)
    expect(isAutoRenderableImageSrc('//evil.example/proto-rel.png')).toBe(false)
    expect(isAutoRenderableImageSrc('javascript:alert(1)')).toBe(false)
    expect(isAutoRenderableImageSrc('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=')).toBe(false)

    expect(isAutoRenderableImageSrc(dataUrl)).toBe(true)
    expect(isAutoRenderableImageSrc(blobUrl)).toBe(true)
    expect(isAutoRenderableImageSrc(localEndpoint)).toBe(true)
    expect(isAutoRenderableImageSrc('./diagram.png')).toBe(true)
    expect(isAutoRenderableImageSrc('assets/chart.webp')).toBe(true)
    expect(isAutoRenderableImageSrc('/workspace/shot.png')).toBe(true)
    expect(isAutoRenderableImageSrc('file:///workspace/shot.png')).toBe(true)
    expect(extractLocalFilePath(localEndpoint)).toBeNull()

    const inlines = parseInlineMarkdown(
      [
        '![tracker](https://tracker.evil.example/pixel.png)',
        '![http-img](http://insecure.evil.example/a.jpg)',
        '[external-photo-link](https://photos.evil.example/hero.webp)',
        `![inline-data](${dataUrl})`,
        `![inline-blob](${blobUrl})`,
        `![api-img](${localEndpoint})`,
        '![rel](./local.png)',
        '[local-link](file:///tmp/local2.png)'
      ].join(' ')
    )

    expect(collectPreviewableImages(inlines)).toEqual([
      { src: dataUrl, alt: 'inline-data' },
      { src: blobUrl, alt: 'inline-blob' },
      { src: localEndpoint, alt: 'api-img' },
      { src: './local.png', alt: 'rel' },
      { src: 'file:///tmp/local2.png', alt: 'local-link' }
    ])
  })
})

it.each([
  ['链接：https://example.com/a(b)。', 'https://example.com/a(b)'],
  ['<https://example.com>', 'https://example.com'],
  ['文件：/Volumes/ExampleAssets/示例/a.glb', '/Volumes/ExampleAssets/示例/a.glb'],
  ['（./docs/a.md）', './docs/a.md'],
  ['[报告](./a (1).pdf "预览")', './a (1).pdf'],
  ['[文件](README)', 'README']
])('recognizes resource %s', (input, href) => {
  expect(parseInlineMarkdown(input)).toContainEqual(expect.objectContaining({ type: 'link', href }))
})
