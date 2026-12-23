// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ok, type DefaultsRow } from '@harbor/contracts'
import { DefaultsContext, settings } from '../../../../frontend/state-settings/index.js'
import { ResourceRootsPage } from '../../../../frontend/feature-settings/internal/ResourceRootsPage.js'

describe('ResourceRootsPage', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('validates input, adds and removes resourceRoots while preserving other global defaults', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const saveSpy = vi.spyOn(settings, 'save').mockImplementation(async (row: DefaultsRow) => ok({ ...row, version: row.version + 1 }))
    const reload = vi.fn()

    const initialRow: DefaultsRow = {
      scope: 'global',
      id: '',
      version: 2,
      values: { agent: 'claude', resourceRoots: ['/Volumes/Assets'] }
    }

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)

    try {
      await act(async () => {
        root.render(
          <DefaultsContext.Provider value={{ data: { rows: [initialRow], codex: [] }, error: '', reload, catalog: [] }}>
            <ResourceRootsPage target="" close={() => {}} status={() => {}} />
          </DefaultsContext.Provider>
        )
      })

      expect(host.textContent).toContain('/Volumes/Assets')

      const input = host.querySelector<HTMLInputElement>('input')!
      const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      const setInput = async (val: string) => {
        await act(async () => {
          setNativeValue.call(input, val)
          input.dispatchEvent(new Event('input', { bubbles: true }))
        })
      }

      // 1. Reject relative path without calling save
      await setInput('relative/folder')
      const addBtn = Array.from(host.querySelectorAll('button')).find((b) =>
        /添加目录|Add folder/.test(b.textContent ?? '')
      )!
      await act(async () => {
        addBtn.click()
      })
      expect(saveSpy).not.toHaveBeenCalled()

      // 2. Add valid ~/ path and verify existing global `agent: 'claude'` is preserved
      await setInput('~/Documents/exports')
      await act(async () => {
        addBtn.click()
        await Promise.resolve()
      })
      expect(saveSpy).toHaveBeenCalledTimes(1)
      expect(saveSpy).toHaveBeenLastCalledWith(
        {
          scope: 'global',
          id: '',
          version: 2,
          values: { agent: 'claude', resourceRoots: ['/Volumes/Assets', '~/Documents/exports'] }
        },
        ''
      )

      // 3. Remove existing root and verify global `agent` is preserved and empty resourceRoots is omitted
      const removeBtn = Array.from(host.querySelectorAll('button')).find((b) =>
        /移除|Remove/.test(b.textContent ?? '')
      )!
      await act(async () => {
        removeBtn.click()
        await Promise.resolve()
      })
      expect(saveSpy).toHaveBeenCalledTimes(2)
      expect(saveSpy).toHaveBeenLastCalledWith(
        {
          scope: 'global',
          id: '',
          version: 2,
          values: { agent: 'claude' }
        },
        ''
      )
    } finally {
      await act(async () => root.unmount())
      host.remove()
    }
  })
})
