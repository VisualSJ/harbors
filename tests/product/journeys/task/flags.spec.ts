import { expect } from '@playwright/test'
import { test } from '../../fixtures/harbor.js'
import { taskCenter } from '../../pages/task-center.js'

test.use({ hasTouch: true })

test('窄屏通过上移按钮重排标记，刷新保留顺序且不修改任务', async ({ page, listTasks }) => {
  const tasks = taskCenter(page)
  await tasks.open()
  const titles = ['核对发布范围', '核对变更记录']
  for (const title of titles) {
    await tasks.create.click()
    await tasks.titleInput.fill(title)
    await tasks.titleInput.press('Enter')
    await expect(tasks.item(title)).toBeVisible()
    await page.getByRole('button', { name: '标记 ' + title, exact: true }).tap()
    await expect(page.getByRole('button', { name: '取消标记 ' + title, exact: true })).toBeVisible()
  }
  const original = await listTasks()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole('button', { name: /展开侧栏|任务中心|打开菜单/ }).first().tap()
  await page.getByRole('button', { name: '上移 核对变更记录' }).tap()
  const flags = page.getByRole('button', { name: /^取消标记 / })
  await expect(flags.first()).toHaveAccessibleName('取消标记 核对变更记录')
  await page.setViewportSize({ width: 1440, height: 960 })
  await tasks.reopen()
  await expect(flags.first()).toHaveAccessibleName('取消标记 核对变更记录')
  expect(await listTasks()).toEqual(original)
})

test('两个标签页交替标记不同任务，相互同步且刷新不丢失', async ({ page, listTasks }) => {
  const first = taskCenter(page)
  await first.open()
  for (const title of ['验收首页', '验收设置']) {
    await first.create.click()
    await first.titleInput.fill(title)
    await first.titleInput.press('Enter')
    await expect(first.item(title)).toBeVisible()
  }
  const original = await listTasks()
  const other = await page.context().newPage()
  await other.goto(page.url())
  await taskCenter(other).open()
  await expect(taskCenter(other).item('验收设置')).toBeVisible()
  await page.getByRole('button', { name: '标记 验收首页', exact: true }).tap()
  await expect(other.getByRole('button', { name: '取消标记 验收首页' })).toBeVisible()
  await other.getByRole('button', { name: '标记 验收设置', exact: true }).tap()
  await expect(page.getByRole('button', { name: /^取消标记 / })).toHaveCount(2)
  await other.close()
  await first.reopen()
  await expect(page.getByRole('button', { name: /^取消标记 / })).toHaveCount(2)
  expect(await listTasks()).toEqual(original)
})
