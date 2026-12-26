// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { MarkdownContent } from '../../../../frontend/markdown-renderer/internal/MarkdownContent.js'

const TINY_PNG_DATA =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

describe('MarkdownContent external image zero-egress blocking', () => {
  it('downgrades external http(s):// markdown images and image links to safe links with zero <img> tags or automatic requests', () => {
    const fetchSpy = vi.fn()
    const loadLocalSpy = vi.fn(async () => 'blob:http://127.0.0.1:4310/should-not-be-called')
    vi.stubGlobal('fetch', fetchSpy)

    try {
      const historyMarkdown = [
        '# Historical Turn Reply',
        '',
        '![tracking pixel](https://tracker.evil.example/pixel.png?secret=123)',
        '',
        'Inline external image: ![banner](http://cdn.evil.example/banner.jpg)',
        '',
        '- List item with ordinary image link: [click photo](https://cdn.evil.example/photo.webp)',
        '- List item with external image: ![badge](https://img.shields.io/badge/test-pass-green.svg)'
      ].join('\n')

      const html = renderToStaticMarkup(
        <MarkdownContent content={historyMarkdown} loadLocalImageUrl={loadLocalSpy} />
      )

      // Zero <img> elements for any external http(s):// URL
      expect(html).not.toContain('<img ')
      expect(html).not.toContain('src="https://')
      expect(html).not.toContain('src="http://')

      // External images degrade into safe click-only link cards showing domain and rel="noopener noreferrer"
      expect(html).toContain('data-external-image-blocked="true"')
      expect(html).toContain('tracker.evil.example')
      expect(html).toContain('cdn.evil.example')
      expect(html).toContain('img.shields.io')
      expect(html).toContain('href="https://tracker.evil.example/pixel.png?secret=123"')
      expect(html).toContain('target="_blank"')
      expect(html).toContain('rel="noopener noreferrer"')

      // Ordinary external image link stays an anchor link and is not upgraded into an auto-rendered <img>
      expect(html).toContain('href="https://cdn.evil.example/photo.webp"')

      // Zero outbound fetches or local loader invocations
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(loadLocalSpy).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('continues rendering data:, blob:, /api/local-image, and resolved local attachment previews without regression', () => {
    const blobUrl = 'blob:http://127.0.0.1:4310/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const markdown = [
      `![tiny](${TINY_PNG_DATA})`,
      `![blob-shot](${blobUrl})`,
      '![api-shot](/api/local-image?path=%2Fworkspace%2Fshot.png)',
      '![local-file](/workspace/diagram.png)',
      '![blocked](https://evil.example/should-stay-blocked.png)'
    ].join('\n\n')

    const html = renderToStaticMarkup(
      <MarkdownContent
        content={markdown}
        resolveLocalImageUrl={(localPath) =>
          localPath === '/workspace/diagram.png' ? 'blob:http://127.0.0.1:4310/local-diagram' : null
        }
      />
    )

    expect(html).toContain(`<img src="${TINY_PNG_DATA}"`)
    expect(html).toContain(`<img src="${blobUrl}"`)
    expect(html).toContain('<img src="/api/local-image?path=%2Fworkspace%2Fshot.png"')
    expect(html).toContain('<img src="blob:http://127.0.0.1:4310/local-diagram"')

    // External image in the same document is still blocked
    expect(html).not.toContain('src="https://evil.example/should-stay-blocked.png"')
    expect(html).toContain('href="https://evil.example/should-stay-blocked.png"')
    expect(html).toContain('data-external-image-blocked="true"')
  })

  it('loads local images via async Blob URL loader and revokes the Blob URL on unmount while keeping external images silent', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const blobUrl = 'blob:http://127.0.0.1:4310/local-preview-blob-1'
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const loadLocalSpy = vi.fn(async (localPath: string) =>
      localPath === '/workspace/local.png' ? blobUrl : null
    )

    try {
      await act(async () => {
        root.render(
          <MarkdownContent
            content={'![local](/workspace/local.png)\n\n![ext](https://evil.example/leak.png)'}
            loadLocalImageUrl={loadLocalSpy}
          />
        )
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(loadLocalSpy).toHaveBeenCalledTimes(1)
      expect(loadLocalSpy).toHaveBeenCalledWith('/workspace/local.png', expect.any(AbortSignal))

      const imgs = host.querySelectorAll('img')
      expect(imgs).toHaveLength(1)
      expect(imgs[0]?.getAttribute('src')).toBe(blobUrl)

      const blockedCards = host.querySelectorAll('[data-external-image-blocked="true"]')
      expect(blockedCards).toHaveLength(1)
      expect(blockedCards[0]?.querySelector('a')?.getAttribute('href')).toBe(
        'https://evil.example/leak.png'
      )

      await act(async () => {
        root.unmount()
      })
      expect(revokeSpy).toHaveBeenCalledWith(blobUrl)
    } finally {
      revokeSpy.mockRestore()
      host.remove()
    }
  })
})

it('offers local file actions without a transfer, retries preview and hides native actions remotely', async () => {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const localAction = vi.fn(async () => {})
  const load = vi.fn(async () => { throw Error('missing file') })
  const render = (forward: boolean) => root.render(
    <MarkdownContent content="[model](./demo.glb)" resources={{forward, localAction, load}} />
  )
  const click = async (label: RegExp) => {
    const button = Array.from(document.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')).find(b => label.test(b.textContent ?? ''))
    expect(button).toBeTruthy()
    await act(async () => { button!.click() })
  }
  try {
    await act(async () => render(false))
    await act(async () => {
      container.querySelector<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    })
    await click(/Finder|访达/)
    expect(localAction).toHaveBeenCalledWith('./demo.glb', 'reveal', undefined)
    expect(load).not.toHaveBeenCalled()
    await click(/Preview and download|预览和下载/)
    await click(/Retry|重试/)
    expect(load).toHaveBeenCalledTimes(2)
    await act(async () => render(true))
    expect(document.body.textContent).not.toMatch(/Finder|访达/)
    expect(document.body.textContent).toMatch(/Copy path|复制路径/)
  } finally {
    await act(async () => root.unmount())
    container.remove()
  }
})
