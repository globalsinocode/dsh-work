import { expect, test } from '@playwright/test'

// EX-ENHANCE-01 P1：一次性 PostgreSQL + 合成 Runtime + 真实增强 HTTP/系统 Run。
test('EX-ENHANCE-01 P1: enhancement runs through the system Run and applies', async ({ page }) => {
  await page.goto('/workbench')
  const input = page.getByLabel('对话输入')
  await input.fill('帮我写一份周报')
  await page.getByRole('button', { name: '增强提问' }).click()
  await expect(input).toHaveValue(/受控测试运行已完成/, { timeout: 20_000 })
})
