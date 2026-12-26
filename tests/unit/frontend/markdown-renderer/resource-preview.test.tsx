// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { MarkdownContent } from '../../../../frontend/markdown-renderer/internal/MarkdownContent.js'

describe('MarkdownContent resource preview, video playback, error reporting, and one-click authorization', () => {
  it('renders inline <video> for supported video files, degrades gracefully on decode error, and revokes blob URL on close', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const blobUrl = 'blob:http://127.0.0.1:4310/video-preview-1'
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue(blobUrl)
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const load = vi.fn(async (_path: string, _signal: AbortSignal, _parent?: string, onProgress?: (l: number, t: number) => void) => {
      onProgress?.(512 * 1024, 1024 * 1024)
      return {
        blob: new Blob([new Uint8Array(16)], { type: 'video/mp4' }),
        name: 'A.mp4',
        kind: 'video' as const
      }
    })
    const localAction = vi.fn(async () => {})

    try {
      await act(async () => {
        root.render(
          <MarkdownContent
            content="[demo](/Users/tester/ab/out/A.mp4)"
            resources={{ forward: false, localAction, load }}
          />
        )
      })

      const trigger = host.querySelector<HTMLButtonElement>('.hb-md__file-link')
      expect(trigger).toBeTruthy()
      await act(async () => {
        trigger!.click()
        await Promise.resolve()
        await Promise.resolve()
      })

      const video = document.querySelector<HTMLVideoElement>('video.hb-md__video')
      expect(video).toBeTruthy()
      expect(video?.getAttribute('src')).toBe(blobUrl)
      expect(video?.controls).toBe(true)
      expect(video?.getAttribute('preload')).toBe('metadata')

      // Trigger video decode error -> graceful fallback keeping download and local actions
      await act(async () => {
        video!.dispatchEvent(new Event('error'))
      })
      expect(document.querySelector('video.hb-md__video')).toBeNull()
      expect(document.body.textContent).toMatch(/cannot play|无法直接播放/)
      expect(document.querySelector('a[download="A.mp4"]')).toBeTruthy()

      // Closing modal revokes blob URL
      const closeBtn = Array.from(document.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')).find((b) =>
        /关闭|Close/.test(b.textContent ?? '')
      )
      expect(closeBtn).toBeTruthy()
      await act(async () => {
        closeBtn!.click()
      })
      expect(revokeSpy).toHaveBeenCalledWith(blobUrl)
    } finally {
      createSpy.mockRestore()
      revokeSpy.mockRestore()
      await act(async () => root.unmount())
      host.remove()
    }
  })

  it('blocks zero-click autoInline on OUTSIDE_WORKSPACE images until explicit user click, surfaces FileActions errors, and hides local controls remotely', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const blobUrl = 'blob:http://127.0.0.1:4310/outside-image-preview'
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue(blobUrl)
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

    const localAction = vi.fn(async () => {
      throw Error('出于安全限制，不允许直接用默认应用打开可执行文件、脚本或安装包')
    })
    const load = vi.fn(
      async (
        _path: string,
        _signal: AbortSignal,
        _parent?: string,
        _onProgress?: (loaded: number, total: number) => void,
        _seed?: unknown,
        options?: { readonly autoInline?: boolean }
      ) => {
        if (options?.autoInline) {
          throw Object.assign(
            Error('工作区外文件不支持后台快照或自动内联加载，请点击直接预览'),
            { code: 'OUTSIDE_WORKSPACE' }
          )
        }
        return {
          blob: new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }),
          name: 'secret.png',
          kind: 'image' as const
        }
      }
    )

    try {
      // 1. Zero-click Markdown image outside workspace: autoInline=true is rejected, no <img> rendered
      await act(async () => {
        root.render(
          <MarkdownContent
            content="![outside](/Users/tester/Desktop/secret.png)"
            resources={{ forward: false, localAction, load }}
          />
        )
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(load).toHaveBeenCalledTimes(1)
      expect(load).toHaveBeenLastCalledWith(
        '/Users/tester/Desktop/secret.png',
        expect.any(AbortSignal),
        undefined,
        undefined,
        undefined,
        { autoInline: true }
      )
      expect(host.querySelector('img')).toBeNull()

      // Click "Open with default app" -> displays specific error from localAction
      const openBtn = Array.from(document.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')).find((b) =>
        /用默认应用打开|Open with default app/.test(b.textContent ?? '')
      )
      expect(openBtn).toBeTruthy()
      await act(async () => {
        openBtn!.click()
        await Promise.resolve()
      })
      expect(document.body.textContent).toContain('不允许直接用默认应用打开可执行文件、脚本或安装包')

      // Explicit user click on "Click to preview" opens PreviewLightbox directly (no autoInline, no folder auth config)
      const previewBtn = Array.from(document.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')).find((b) =>
        /点击预览图片|Click to preview/.test(b.textContent ?? '')
      )
      expect(previewBtn).toBeTruthy()
      await act(async () => {
        previewBtn!.click()
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(load).toHaveBeenCalledTimes(2)
      expect(document.querySelector('img.hb-md__lightbox-img')?.getAttribute('src')).toBe(blobUrl)

      // 2. Remote session (forward: true): hides local Finder/Open actions
      const closeBtn = Array.from(document.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')).find((b) =>
        /关闭|Close/.test(b.textContent ?? '')
      )
      await act(async () => {
        closeBtn?.click()
      })
      await act(async () => {
        root.render(
          <MarkdownContent
            content="[demo](/Users/tester/Desktop/secret.png)"
            resources={{ forward: true, load }}
          />
        )
      })
      await act(async () => {
        host.querySelector<HTMLButtonElement>('.hb-md__file-link')!.click()
        await Promise.resolve()
        await Promise.resolve()
      })
      const allButtons = Array.from(document.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')).map((b) => b.textContent ?? '')
      expect(allButtons.some((t) => /在访达中显示|Show in Finder/.test(t))).toBe(false)
      expect(document.querySelector('img.hb-md__lightbox-img')?.getAttribute('src')).toBe(blobUrl)
    } finally {
      createSpy.mockRestore()
      revokeSpy.mockRestore()
      await act(async () => root.unmount())
      host.remove()
    }
  })
})
