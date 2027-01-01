import { expect } from '@playwright/test'
import { test } from '../../fixtures/harbor.js'
import { taskCenter } from '../../pages/task-center.js'

test('@smoke 创建任务后刷新仍只有同一个待办', async ({ page, listTasks }) => {
  const title = '核对发布清单'
  const tasks = taskCenter(page)
  await tasks.open()
  expect(await listTasks()).toEqual([])
  await tasks.create.click()
  await tasks.titleInput.fill(title)
  await tasks.titleInput.press('Enter')
  const item = tasks.item(title)
  await expect(item).toBeVisible()
  const rows = await listTasks()
  expect(rows).toEqual([expect.objectContaining({ title, status: 'todo', id: expect.stringMatching(/\S/) })])

  await tasks.reopen()
  await expect(item).toHaveCount(1)
  await expect(item).toBeVisible()
  expect(await listTasks()).toEqual([expect.objectContaining({ id: rows[0]!.id, title, status: 'todo' })])
})

test('空白标题不能提交，输入有效标题后按 Escape 取消也不产生记录', async ({ page, listTasks }) => {
  const tasks = taskCenter(page)
  await tasks.open()
  await tasks.create.click()
  await tasks.titleInput.fill('   ')
  await tasks.titleInput.press('Enter')
  await expect(tasks.titleInput).toBeVisible()
  await tasks.titleInput.fill('未提交草稿')
  await tasks.titleInput.press('Escape')
  await expect(tasks.titleInput).toBeHidden()

  await tasks.reopen()
  await expect(tasks.create).toBeVisible()
  await expect(tasks.item('未提交草稿')).toHaveCount(0)
  expect(await listTasks()).toEqual([])
})

test('任务区变窄后可从悬浮按钮新建，编辑时收起按钮', async ({ page, listTasks }) => {
  const tasks = taskCenter(page)
  await tasks.open()
  await page.setViewportSize({ width: 900, height: 850 })
  await expect(tasks.floatingCreate).toBeAttached()
  await expect(tasks.floatingCreate).toBeHidden()
  await page.setViewportSize({ width: 700, height: 850 })
  await expect(tasks.floatingCreate).toBeVisible()
  await tasks.floatingCreate.click()
  await expect(tasks.titleInput).toBeVisible()
  await expect(tasks.floatingCreate).toBeHidden()
  await tasks.titleInput.fill('窄屏新建')
  await tasks.titleInput.press('Enter')
  await expect(page.getByRole('button', { name: '标记完成 窄屏新建', exact: true })).toBeVisible()
  await expect(tasks.titleInput).toHaveValue('窄屏新建')
  expect(await listTasks()).toEqual([expect.objectContaining({ title: '窄屏新建' })])
})
