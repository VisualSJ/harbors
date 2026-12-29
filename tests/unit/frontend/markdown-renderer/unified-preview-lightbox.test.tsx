// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  consumeOverlayPopstate,
  resetOverlayHistoryForTest
} from '../../../../frontend/design-system/index.js'
import {
  MarkdownContent,
  type ResourceProbeSeed,
  type ResourceReader
} from '../../../../frontend/markdown-renderer/index.js'

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  resetOverlayHistoryForTest()
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:http://127.0.0.1:4310/unified-preview')
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  document.body.replaceChildren()
  resetOverlayHistoryForTest()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Unified Preview Lightbox Modal', () => {
  it('opens inline-code images (`./a.png`), switches maximize/restore on size="xl", and toggles code wrap & line range highlighting', async () => {
    const scrollSpy = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      value: scrollSpy,
      configurable: true,
      writable: true
    })

    const reader: ResourceReader = {
      forward: false,
      load: vi.fn(async (path: string) => {
        if (path.endsWith('.png')) {
          return {
            blob: new Blob(['png'], { type: 'image/png' }),
            name: 'a.png',
            kind: 'image' as const
          }
        }
        return {
          blob: new Blob(['const a = 1\nconst b = 2\nconst c = 3\nconst d = 4'], { type: 'text/plain' }),
          name: 'main.tsx',
          kind: 'text' as const
        }
      })
    }

    await act(async () => {
      root.render(
        <MarkdownContent
          content="Shot: `./a.png` and code `frontend/main.tsx#L2-L3` and non-path `console.log` `node.js`"
          resources={reader}
        />
      )
    })

    // Anti-false-positive check: only `./a.png` and `frontend/main.tsx#L2-L3` become file buttons
    const links = Array.from(host.querySelectorAll<HTMLButtonElement>('.hb-md__file-link'))
    expect(links.map((b) => b.textContent)).toEqual(['./a.png', 'frontend/main.tsx#L2-L3'])

    // 1. Clicking inline-code image `./a.png` renders <img> in unified xl modal (fixes old "Download to view" bug)
    await act(async () => {
      links[0]!.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    const modal = document.querySelector('.hb-modal--xl')
    expect(modal).not.toBeNull()
    expect(document.querySelector('img.hb-chat__preview')).not.toBeNull()

    // Maximize and restore toggle
    const maxBtn = Array.from(document.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')).find((b) =>
      /最大化|Maximize/.test(b.getAttribute('aria-label') ?? '')
    )!
    expect(maxBtn).toBeTruthy()
    await act(async () => maxBtn.click())
    expect(document.querySelector('.hb-modal--maximized')).not.toBeNull()
    const restoreBtn = Array.from(document.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')).find((b) =>
      /还原|Restore/.test(b.getAttribute('aria-label') ?? '')
    )!
    await act(async () => restoreBtn.click())
    expect(document.querySelector('.hb-modal--maximized')).toBeNull()

    // Close and open `frontend/main.tsx#L2-L3`
    const closeBtn = Array.from(document.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')).find((b) =>
      /关闭|Close/.test(b.textContent ?? '')
    )!
    await act(async () => closeBtn.click())

    await act(async () => {
      links[1]!.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(document.querySelector('.hb-modal--xl')?.textContent).toContain('L2–L3')
    expect(scrollSpy).toHaveBeenCalled()
    const highlightedRows = Array.from(
      document.querySelectorAll<HTMLElement>('.hb-preview__code-row[data-highlighted="true"]')
    )
    expect(highlightedRows.map((r) => r.getAttribute('data-line'))).toEqual(['2', '3'])

    // Toggle line wrap
    expect(document.querySelector('.hb-preview__code-viewport--wrap')).toBeNull()
    const wrapBtn = Array.from(document.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')).find((b) =>
      /横向滚动|No wrap/.test(b.textContent ?? '')
    )!
    await act(async () => wrapBtn.click())
    expect(document.querySelector('.hb-preview__code-viewport--wrap')).not.toBeNull()
  })

  it('pushes nested Markdown links onto a same-window stack (never opening a second Modal), toggles Rendered/Source, unwinds via Back/popstate, and strictly honors loadImages={false}', async () => {
    const load = vi.fn(async (path: string, _sig: AbortSignal, parent?: string) => {
      if (path === './guide.md') {
        return {
          blob: new Blob(
            ['# Guide Title\n\n![diagram](./arch.png)\n\nSee [diff](./fix.diff:2).'],
            { type: 'text/plain' }
          ),
          name: 'guide.md',
          kind: 'text' as const
        }
      }
      if (path === './fix.diff' && parent === './guide.md') {
        return {
          blob: new Blob(['@@ -1 +1 @@\n-old\n+new'], { type: 'text/plain' }),
          name: 'fix.diff',
          kind: 'text' as const
        }
      }
      if (path === './arch.png' && parent === './guide.md') {
        return {
          blob: new Blob(['png'], { type: 'image/png' }),
          name: 'arch.png',
          kind: 'image' as const
        }
      }
      throw Error(`unexpected load: ${path} (parent=${String(parent)})`)
    })

    await act(async () => {
      root.render(<MarkdownContent content="[Read guide](./guide.md)" resources={{ forward: false, load }} />)
    })

    await act(async () => {
      host.querySelector<HTMLButtonElement>('.hb-md__file-link')!.click()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    // Strict loadImages={false} inside nested Markdown: `./arch.png` was NOT automatically fetched!
    expect(load).toHaveBeenCalledTimes(1)
    expect(document.querySelectorAll('.hb-modal')).toHaveLength(1)
    expect(document.querySelector('.hb-preview__markdown-stage')?.textContent).toContain('Guide Title')

    // Toggle Rendered -> Source -> Rendered via SegmentedControl
    const sourceRadio = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="radio"]')).find(
      (b) => /源码|Source/.test(b.textContent ?? '')
    )!
    expect(sourceRadio).toBeTruthy()
    await act(async () => sourceRadio.click())
    expect(document.querySelector('.hb-preview__code-viewport')?.textContent).toContain('# Guide Title')
    const renderedRadio = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="radio"]')).find(
      (b) => /渲染|Rendered/.test(b.textContent ?? '')
    )!
    await act(async () => renderedRadio.click())

    // Click nested `[diff](./fix.diff:2)` inside rendered Markdown -> same-window push!
    const nestedLinks = Array.from(
      document.querySelectorAll<HTMLButtonElement>('.hb-preview__markdown-stage .hb-md__file-link')
    )
    const diffLink = nestedLinks.find((b) => b.textContent === 'diff')!
    expect(diffLink).toBeTruthy()
    await act(async () => {
      diffLink.click()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    // STILL strictly 1 Modal in DOM, with `< Back` button and diff coloring!
    expect(document.querySelectorAll('.hb-modal')).toHaveLength(1)
    expect(document.querySelector('.hb-preview__back-btn')).not.toBeNull()
    expect(document.querySelector('.hb-preview__code-row--diff-add')).not.toBeNull()
    expect(document.querySelector('.hb-preview__code-row--diff-del')).not.toBeNull()

    // First browser Back (`consumeOverlayPopstate`) pops stack back to `guide.md` without closing lightbox
    await act(async () => {
      expect(consumeOverlayPopstate()).toBe(true)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(document.querySelectorAll('.hb-modal')).toHaveLength(1)
    expect(document.querySelector('.hb-preview__back-btn')).toBeNull()
    expect(document.querySelector('.hb-preview__markdown-stage')?.textContent).toContain('Guide Title')

    // Second browser Back closes the lightbox completely
    await act(async () => {
      expect(consumeOverlayPopstate()).toBe(true)
    })
    expect(document.querySelectorAll('.hb-modal')).toHaveLength(0)
  })

  it('opens zero-content-transfer File Info Card via probe() for binaries and >2 MiB text, and streams download only on demand', async () => {
    let downloadedName = ''
    const anchorClick = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        downloadedName = this.download
      })

    const probe = vi.fn(async (path: string): Promise<ResourceProbeSeed> => {
      if (path.endsWith('.zip')) {
        return {
          name: 'release.zip',
          mime: 'application/octet-stream',
          kind: 'binary',
          size: 12 * 1024 * 1024,
          revision: 'rev-zip-1'
        }
      }
      return {
        name: 'huge.log',
        mime: 'text/plain',
        kind: 'text',
        size: 3 * 1024 * 1024,
        revision: 'rev-log-1'
      }
    })
    const load = vi.fn(async () => ({
      blob: new Blob(['zip-bytes'], { type: 'application/octet-stream' }),
      name: 'release.zip',
      kind: 'binary' as const
    }))

    await act(async () => {
      root.render(
        <MarkdownContent
          content="[bundle](./release.zip) [logs](./huge.log)"
          resources={{ forward: false, probe, load }}
        />
      )
    })

    const triggers = host.querySelectorAll<HTMLButtonElement>('.hb-md__file-link')
    await act(async () => {
      triggers[0]!.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    // Zero bytes loaded on opening `.zip`! Info card shown immediately.
    expect(probe).toHaveBeenCalledTimes(1)
    expect(load).not.toHaveBeenCalled()
    expect(document.querySelector('[data-preview-card="info"]')?.textContent).toContain('12.00 MiB')

    // Clicking Download button fetches content on demand
    const dlBtn = Array.from(document.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')).find((b) =>
      /下载文件|Download/.test(b.textContent ?? '')
    )!
    expect(dlBtn).toBeTruthy()
    await act(async () => {
      dlBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(load).toHaveBeenCalledTimes(1)
    expect(anchorClick).toHaveBeenCalledOnce()
    expect(downloadedName).toBe('release.zip')

    // Verify >2 MiB text also skips content transfer
    const closeBtn = Array.from(document.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')).find((b) =>
      /关闭|Close/.test(b.textContent ?? '')
    )!
    await act(async () => closeBtn.click())
    await act(async () => {
      triggers[1]!.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(probe).toHaveBeenCalledTimes(2)
    expect(load).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[data-preview-card="info"]')?.textContent).toContain('2 MiB')
  })

  it('previews audio (<audio controls>) and desktop PDF (<iframe>), and degrades PDF to zero-transfer info card when pdfViewerEnabled is false', async () => {
    const probe = vi.fn(async (path: string): Promise<ResourceProbeSeed> =>
      path.endsWith('.mp3')
        ? { name: 'demo.mp3', mime: 'audio/mpeg', kind: 'audio', size: 2048, revision: 'r1' }
        : { name: 'spec.pdf', mime: 'application/pdf', kind: 'pdf', size: 4096, revision: 'r2' }
    )
    const load = vi.fn(async (path: string) =>
      path.endsWith('.mp3')
        ? { blob: new Blob(['mp3'], { type: 'audio/mpeg' }), name: 'demo.mp3', kind: 'audio' as const }
        : { blob: new Blob(['%PDF'], { type: 'application/pdf' }), name: 'spec.pdf', kind: 'pdf' as const }
    )

    await act(async () => {
      root.render(
        <MarkdownContent
          content="`./demo.mp3` and `./spec.pdf`"
          resources={{ forward: false, probe, load }}
        />
      )
    })

    const links = host.querySelectorAll<HTMLButtonElement>('.hb-md__file-link')
    // 1. Audio inline player
    await act(async () => {
      links[0]!.click()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    const audio = document.querySelector<HTMLAudioElement>('audio.hb-preview__audio')
    expect(audio).not.toBeNull()
    expect(audio?.controls).toBe(true)

    const close = async () => {
      const btn = Array.from(document.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')).find((b) =>
        /关闭|Close/.test(b.textContent ?? '')
      )!
      await act(async () => btn.click())
    }
    await close()

    // 2. Desktop PDF inline iframe
    Object.defineProperty(navigator, 'pdfViewerEnabled', { value: true, configurable: true })
    await act(async () => {
      links[1]!.click()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(document.querySelector('iframe.hb-preview__pdf')).not.toBeNull()
    expect(load).toHaveBeenCalledTimes(2)
    await close()

    // 3. Mobile / disabled PDF viewer degrades to 0-transfer info card
    Object.defineProperty(navigator, 'pdfViewerEnabled', { value: false, configurable: true })
    await act(async () => {
      links[1]!.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(document.querySelector('iframe.hb-preview__pdf')).toBeNull()
    expect(document.querySelector('[data-preview-card="info"]')).not.toBeNull()
    expect(load).toHaveBeenCalledTimes(2)
  })
})

describe('isolated workbench media', () => {
  const save = vi.fn()
  beforeEach(() => {
    save.mockClear()
    vi.stubGlobal('__harborSession', { save })
  })

  async function open(content: string, resources: ResourceReader) {
    await act(async () => root.render(<MarkdownContent content={content} resources={resources} />))
    const trigger = host.querySelector<HTMLElement>('.hb-md__file-link, .hb-md__img-trigger')
    expect(trigger).toBeTruthy()
    await act(async () => trigger!.click())
  }

  function download() {
    return Array.from(document.querySelectorAll<HTMLElement>('v-button')).find(
      b => /下载文件|Download/.test(b.textContent ?? '')
    )
  }

  it('routes legacy image paths to the session reader and saves the displayed blob without another read', async () => {
    const blob = new Blob(['preview'], { type: 'image/png' })
    const load = vi.fn(async () => ({ blob, name: 'shot.png', kind: 'image' as const }))
    await open('![shot](/api/local-image?path=%2Fworkspace%2Fshot.png)', { forward: true, load })
    expect(load).toHaveBeenCalledWith('/workspace/shot.png', expect.anything(), undefined, undefined, undefined, { autoInline: true })
    expect(host.querySelector('img')?.src).toMatch(/^blob:/)
    expect(document.querySelector('a[href^="blob:"],img[src^="/api/"]')).toBeNull()
    const reads = load.mock.calls.length
    await act(async () => download()!.click())
    expect(save).toHaveBeenCalledWith(blob, 'shot.png')
    expect(load).toHaveBeenCalledTimes(reads)
  })

  it('opens an embedded data image even when a file reader is present', async () => {
    const load = vi.fn()
    await open('![inline](data:image/png;base64,YQ==)', { forward: true, load })
    expect(document.querySelector('.hb-md__lightbox-img')?.getAttribute('src')).toBe('data:image/png;base64,YQ==')
    expect(load).not.toHaveBeenCalled()
  })

  it.each([64, 65])('offers a PDF download only within the bridge limit (%i MiB)', async size => {
    const probe = async (): Promise<ResourceProbeSeed> => ({
      size: size * 1024 * 1024, mime: 'application/pdf', name: 'doc.pdf', kind: 'pdf', revision: 'v'
    })
    const load = vi.fn()
    await open('[doc](./doc.pdf)', { forward: true, probe, load })
    expect(document.querySelector('iframe')).toBeNull()
    expect(Boolean(download())).toBe(size <= 64)
    if (size > 64) expect(document.body.textContent).toContain('64 MiB')
    expect(load).not.toHaveBeenCalled()
  })

  it('skips desktop PDF embeds even when the browser has a viewer', async () => {
    vi.stubGlobal('navigator', Object.create(navigator, { pdfViewerEnabled: { value: true } }))
    const load = vi.fn()
    const probe = async (): Promise<ResourceProbeSeed> => ({
      size: 1234, mime: 'application/pdf', name: 'doc.pdf', kind: 'pdf', revision: 'v'
    })
    await open('[doc](./doc.pdf)', { forward: true, probe, load })
    expect(document.querySelector('iframe')).toBeNull()
    expect(download()).toBeTruthy()
    expect(load).not.toHaveBeenCalled()
  })

  it('keeps the isolated loopback preview and offers inert source for script-dependent pages', async () => {
    const load = async () => ({ name: 'preview.html', blob: new Blob(['<h1>hello</h1>']) })
    await open('[page](http://localhost:8080/)', { forward: true, load })
    expect(document.querySelector('iframe')?.getAttribute('sandbox')).toBe('allow-scripts')
    const source = Array.from(document.querySelectorAll<HTMLElement>('[role="radio"]')).find(
      b => /源码|Source/.test(b.textContent ?? '')
    )
    await act(async () => source!.click())
    expect(document.querySelector('iframe')).toBeNull()
    expect(document.querySelector('.hb-preview__code-viewport')?.textContent).toContain('hello')
  })
})
