import { describe, expect, it } from 'vitest'
import {
  collectPreviewableImages,
  extractLocalFilePath,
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
})
