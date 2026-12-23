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
      const closeBtn = Array.from(document.querySelectorAll('button')).find((b) =>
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

  it('offers one-click folder authorization on local UNAUTHORIZED_ROOT, surfaces exact FileActions errors, and hides local controls remotely', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const blobUrl = 'blob:http://127.0.0.1:4310/video-preview-2'
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue(blobUrl)
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

    let authorized = false
    const authorizeRoot = vi.fn(async () => {
      authorized = true
    })
    const localAction = vi.fn(async () => {
      throw Error('出于安全限制，不允许直接用默认应用打开可执行文件、脚本或安装包')
    })
    const load = vi.fn(async () => {
      if (!authorized) {
        throw Object.assign(Error('目录未授权，请在来源设备添加对应项目'), {
          code: 'UNAUTHORIZED_ROOT',
          suggestedRoot: '/Users/tester/ab/out'
        })
      }
      return {
        blob: new Blob([new Uint8Array(8)], { type: 'video/mp4' }),
        name: 'A.mp4',
        kind: 'video' as const
      }
    })

    try {
      // 1. Local session: shows exact FileActions error AND one-click authorize button
      await act(async () => {
        root.render(
          <MarkdownContent
            content="[demo](/Users/tester/ab/out/A.mp4)"
            resources={{ forward: false, localAction, authorizeRoot, load }}
          />
        )
      })
      await act(async () => {
        host.querySelector<HTMLButtonElement>('.hb-md__file-link')!.click()
        await Promise.resolve()
        await Promise.resolve()
      })

      // Click "Open with default app" -> displays specific error from localAction
      const openBtn = Array.from(document.querySelectorAll('button')).find((b) =>
        /用默认应用打开|Open with default app/.test(b.textContent ?? '')
      )
      expect(openBtn).toBeTruthy()
      await act(async () => {
        openBtn!.click()
        await Promise.resolve()
      })
      expect(document.body.textContent).toContain('不允许直接用默认应用打开可执行文件、脚本或安装包')

      // Click "Authorize folder & retry" -> calls authorizeRoot and automatically loads video
      const authBtn = Array.from(document.querySelectorAll('button')).find((b) =>
        /授权此目录并重试|Authorize folder & retry/.test(b.textContent ?? '')
      )
      expect(authBtn).toBeTruthy()
      await act(async () => {
        authBtn!.click()
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(authorizeRoot).toHaveBeenCalledWith('/Users/tester/ab/out')
      expect(document.querySelector('video.hb-md__video')).toBeTruthy()

      // 2. Remote session (forward: true): hides local Finder/Open and hides one-click authorize
      authorized = false
      const closeBtn = Array.from(document.querySelectorAll('button')).find((b) =>
        /关闭|Close/.test(b.textContent ?? '')
      )
      await act(async () => {
        closeBtn?.click()
      })
      await act(async () => {
        root.render(
          <MarkdownContent
            content="[demo](/Users/tester/ab/out/A.mp4)"
            resources={{ forward: true, load }}
          />
        )
      })
      await act(async () => {
        host.querySelector<HTMLButtonElement>('.hb-md__file-link')!.click()
        await Promise.resolve()
        await Promise.resolve()
      })
      const allButtons = Array.from(document.querySelectorAll('button')).map((b) => b.textContent ?? '')
      expect(allButtons.some((t) => /在访达中显示|Show in Finder/.test(t))).toBe(false)
      expect(allButtons.some((t) => /授权此目录并重试|Authorize folder & retry/.test(t))).toBe(false)
      expect(document.body.textContent).toContain('目录未授权')
    } finally {
      createSpy.mockRestore()
      revokeSpy.mockRestore()
      await act(async () => root.unmount())
      host.remove()
    }
  })
})
