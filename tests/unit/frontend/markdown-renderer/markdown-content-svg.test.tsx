import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { MarkdownContent } from '../../../../frontend/markdown-renderer/internal/MarkdownContent.js'

describe('MarkdownContent SVG blob link XSS guard', () => {
  it('renders <img> preview for SVG blob: URLs without a target="_blank" link', () => {
    const html = renderToStaticMarkup(
      <MarkdownContent
        content={'![diagram](/tmp/diagram.svg)'}
        resolveLocalImageUrl={() => 'blob:https://workbench.example.com/svg-123'}
      />
    )
    expect(html).toContain('<img src="blob:https://workbench.example.com/svg-123"')
    expect(html).not.toContain('<a ')
    expect(html).not.toContain('target="_blank"')
  })

  it('keeps target="_blank" link for non-SVG blob: images and HTTP CSP-protected SVG endpoints', () => {
    const pngHtml = renderToStaticMarkup(
      <MarkdownContent
        content={'![shot](/tmp/shot.png)'}
        resolveLocalImageUrl={() => 'blob:https://workbench.example.com/png-123'}
      />
    )
    expect(pngHtml).toContain('<img src="blob:https://workbench.example.com/png-123"')
    expect(pngHtml).toContain('href="blob:https://workbench.example.com/png-123"')
    expect(pngHtml).toContain('target="_blank"')

    const httpSvgHtml = renderToStaticMarkup(
      <MarkdownContent
        content={'![diagram](/tmp/diagram.svg)'}
        resolveLocalImageUrl={() => 'http://127.0.0.1:4310/api/local-image?path=%2Ftmp%2Fdiagram.svg&token=tok'}
      />
    )
    expect(httpSvgHtml).toContain('target="_blank"')
  })
})
