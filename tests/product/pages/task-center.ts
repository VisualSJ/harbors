import type { Page } from '@playwright/test'

export function taskCenter(page: Page) {
  const entry = page.getByRole('button', { name: /任务中心|Tasks/ })
  // Empty boards also offer a second create button in the welcome panel.
  const create = page.getByRole('button', { name: /新建任务|New task/ }).first()
  return {
    create,
    floatingCreate: page.locator('.task-fab'),
    titleInput: page.getByRole('textbox', { name: /任务标题|Task title/ }),
    item: (title: string) => page.getByTitle(title, { exact: true }),
    open: () => entry.click(),
    async reopen() {
      await page.reload()
      await entry.click()
    }
  }
}
