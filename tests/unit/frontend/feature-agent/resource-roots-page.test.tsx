// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHarborError, err, ok, type DefaultsRow, type Result } from '@harbor/contracts'
import { ResourceRootsPage } from '../../../../frontend/feature-agent/index.js'
import { sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'
import { DefaultsContext, settings } from '../../../../frontend/state-settings/index.js'

describe('harbor.agent ResourceRootsPage', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    document.body.replaceChildren()
    vi.unstubAllGlobals()
  })

  it('validates input, reports dirty/busy status, preserves user input on save failure, and guards stale target responses', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const saveSpy = vi
      .spyOn(settings, 'save')
      .mockImplementation(async (row: DefaultsRow) => ok({ ...row, version: row.version + 1 }))
    const reload = vi.fn()
    const statusSpy = vi.fn()

    const initialRow: DefaultsRow = {
      scope: 'global',
      id: '',
      version: 2,
      values: { agent: 'claude', resourceRoots: ['/Volumes/Assets'] }
    }

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)

    try {
      await act(async () => {
        root.render(
          <DefaultsContext.Provider
            value={{ data: { rows: [initialRow], codex: [] }, error: '', reload, catalog: [] }}
          >
            <ResourceRootsPage target="" close={() => {}} status={statusSpy} />
          </DefaultsContext.Provider>
        )
      })

      expect(host.querySelector('.hb-radix-select__trigger')).toBeNull()
      expect(host.textContent).toContain('/Volumes/Assets')
      expect(statusSpy).toHaveBeenLastCalledWith(false, false)

      const input = host.querySelector<HTMLInputElement>('input')!
      const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!
        .set!
      const setInput = async (val: string) => {
        await act(async () => {
          setNativeValue.call(input, val)
          input.dispatchEvent(new Event('input', { bubbles: true }))
        })
      }

      // 1. Typing marks dirty=true; relative path fails validation without calling save
      await setInput('relative/folder')
      expect(statusSpy).toHaveBeenLastCalledWith(true, false)
      const addBtn = Array.from(host.querySelectorAll('button')).find((b) =>
        /添加目录|Add folder/.test(b.textContent ?? '')
      )!
      await act(async () => {
        addBtn.click()
      })
      expect(saveSpy).not.toHaveBeenCalled()
      expect(input.value).toBe('relative/folder')

      // 2. Save failure preserves inputValue instead of wiping user input
      saveSpy.mockResolvedValueOnce(err(createHarborError('CONFLICT', 'version mismatch')))
      await setInput('~/Documents/keep-me')
      await act(async () => {
        addBtn.click()
        await Promise.resolve()
      })
      expect(saveSpy).toHaveBeenCalledTimes(1)
      expect(input.value).toBe('~/Documents/keep-me')
      expect(statusSpy).toHaveBeenLastCalledWith(true, false)

      // 3. Valid save clears inputValue and restores dirty=false while preserving agent: 'claude'
      await setInput('~/Documents/exports')
      await act(async () => {
        addBtn.click()
        await Promise.resolve()
      })
      expect(saveSpy).toHaveBeenCalledTimes(2)
      expect(saveSpy).toHaveBeenLastCalledWith(
        {
          scope: 'global',
          id: '',
          version: 2,
          values: { agent: 'claude', resourceRoots: ['/Volumes/Assets', '~/Documents/exports'] }
        },
        ''
      )
      expect(input.value).toBe('')
      expect(statusSpy).toHaveBeenLastCalledWith(false, false)

      // 4. Remove existing root and verify global agent is preserved
      const removeBtn = Array.from(host.querySelectorAll('button')).find((b) =>
        /移除|Remove/.test(b.textContent ?? '')
      )!
      await act(async () => {
        removeBtn.click()
        await Promise.resolve()
      })
      expect(saveSpy).toHaveBeenCalledTimes(3)
      expect(saveSpy).toHaveBeenLastCalledWith(
        {
          scope: 'global',
          id: '',
          version: 2,
          values: { agent: 'claude' }
        },
        ''
      )

      // 5. Slow save across target host switch does not clobber new host state
      let resolveSlowSave!: (res: Result<DefaultsRow>) => void
      saveSpy.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSlowSave = resolve
          })
      )
      vi.spyOn(sharedProtocolClient, 'callHost').mockResolvedValue(
        ok({ rows: [], codex: [] }) as never
      )
      await setInput('/Volumes/SlowLocal')
      await act(async () => {
        addBtn.click()
      })
      // Switch target host to peer-1 while local save is still pending
      await act(async () => {
        root.render(
          <DefaultsContext.Provider
            value={{ data: { rows: [initialRow], codex: [] }, error: '', reload, catalog: [] }}
          >
            <ResourceRootsPage target="peer-1" close={() => {}} status={statusSpy} />
          </DefaultsContext.Provider>
        )
        await Promise.resolve()
      })
      await act(async () => {
        resolveSlowSave(err(createHarborError('INTERNAL', 'late local failure')))
        await Promise.resolve()
      })
      expect(host.textContent).not.toContain('late local failure')
    } finally {
      await act(async () => root.unmount())
      host.remove()
    }
  })
})
