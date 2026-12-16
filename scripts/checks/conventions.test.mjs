import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { createContext } from './context.mjs'
import { checkConventions } from './conventions.mjs'

const entry = (id, spec = 'e2e/a.spec.ts') => [
  `### ${id} 旅程`, '',
  `**优先级：** P0 · **角色：** 员工 · **运行层级：** P0 冒烟<br>`, '**前置数据：** 无<br>', `**spec：** \`${spec}\``, '', '1. 步骤', '',
].join('\n')

/** 最小合规仓库；overrides 按路径覆盖或追加文件。 */
function repo(t, overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-work-conventions-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const files = {
    'package.json': '{"devDependencies":{"vitest":"1"}}',
    'server/package.json': '{"dependencies":{"postgres":"3"}}',
    'apps/workbench-web/package.json': '{}',
    'apps/workbench-web/src/container/host.ts': 'export const ua = () => navigator.userAgent',
    'apps/workbench-web/src/views/Home.vue': '<script setup lang="ts">import { inDingTalk } from "../container/host"</script>',
    'server/src/modules/model-gateway/model-gateway.ts': "const target = `${base}/chat/completions`",
    'server/src/modules/run/service.ts': '// 不在这里请求 /chat/completions\nexport const x = 1',
    'e2e/a.spec.ts': "await expect(page.getByRole('button')).toBeVisible()",
    'e2e/TEST-CATALOG.md': '| [甲](catalog/a.md) | 范围 |',
    'e2e/catalog/a.md': `# 甲\n\n${entry('A-01')}`,
    ...overrides,
  }
  for (const [path, content] of Object.entries(files)) {
    if (content === null) continue
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  return root
}

function failures(root) {
  const check = createContext(root)
  checkConventions(check)
  return [...check.failures].join('\n')
}

test('compliant repository passes', t => {
  assert.equal(failures(repo(t)), '')
})

test('model SDKs and direct model endpoints outside the gateway are rejected', t => {
  const root = repo(t, {
    'server/package.json': '{"dependencies":{"openai":"5"}}',
    'apps/workbench-web/package.json': '{"dependencies":{"@anthropic-ai/sdk":"1"}}',
    'server/src/modules/run/loop.ts': "await fetch(`${route.baseUrl}/chat/completions`, { method: 'POST' })",
    'apps/workbench-web/src/api/model.ts': "fetch('https://api.deepseek.com/v1/models')",
  })
  const result = failures(root)
  assert.match(result, /server\/package\.json 引入了模型 SDK openai/)
  assert.match(result, /apps\/workbench-web\/package\.json 引入了模型 SDK @anthropic-ai\/sdk/)
  assert.match(result, /server\/src\/modules\/run\/loop\.ts 直接请求模型接口/)
  assert.match(result, /apps\/workbench-web\/src\/api\/model\.ts 引用了模型厂商地址/)
})

test('model endpoints in tests and testing doubles are allowed', t => {
  assert.equal(failures(repo(t, {
    'server/src/modules/runtime/testing/mock-worker.ts': "fetch(`${base}/chat/completions`)",
    'server/src/modules/run/loop.test.ts': "assert.equal(url, 'https://x/chat/completions')",
  })), '')
})

test('host detection outside src/container is rejected', t => {
  const result = failures(repo(t, { 'apps/workbench-web/src/stores/auth.ts': 'const dingtalk = /DingTalk/.test(navigator.userAgent)' }))
  assert.match(result, /stores\/auth\.ts 读取了 navigator\.userAgent/)
})

test('fixed sleeps in Playwright specs are rejected', t => {
  const result = failures(repo(t, {
    'e2e/b.spec.ts': 'await page.waitForTimeout(500)',
    'e2e/c.spec.ts': 'await new Promise(resolve => setTimeout(resolve, 200))',
  }))
  assert.match(result, /e2e\/b\.spec\.ts 使用了 waitForTimeout/)
  assert.match(result, /e2e\/c\.spec\.ts 用 setTimeout 固定等待/)
})

test('catalog: unregistered volume, duplicate id, missing field and dangling spec are rejected', t => {
  const result = failures(repo(t, {
    'e2e/catalog/b.md': `# 乙\n\n${entry('A-01')}\n${entry('B-02', 'e2e/missing.spec.ts')}\n### B-03 缺字段\n\n**spec：** \`e2e/a.spec.ts\`\n`,
  }))
  assert.match(result, /e2e\/catalog\/b\.md 未在 e2e\/TEST-CATALOG\.md 的分册表中登记/)
  assert.match(result, /验收条目 ID 重复：A-01/)
  assert.match(result, /B-02 引用的 spec 不存在：e2e\/missing\.spec\.ts/)
  assert.match(result, /B-03 缺少「优先级」/)
})

test('catalog: retired entries keep their id without the required fields', t => {
  assert.equal(failures(repo(t, { 'e2e/catalog/a.md': `# 甲\n\n${entry('A-01')}\n### A-02 （已移除）旧旅程\n\n已由其他条目覆盖。\n` })), '')
})

test('catalog: specs marked 待建 may not exist yet', t => {
  assert.equal(failures(repo(t, {
    'e2e/catalog/a.md': `# 甲\n\n${entry('A-01', 'e2e/later.spec.ts').replace('`e2e/later.spec.ts`', '`e2e/later.spec.ts`（待建）')}`,
  })), '')
})
