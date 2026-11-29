// 管理端 UI 规则检查：只检查全局样式 Token 与页面骨架规则，不锁定具体组件名、函数名或文案。
// 页面上的入口、文案与交互由组件单测和浏览器 E2E 覆盖。
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const failures = []

function read(path) {
  try {
    return readFileSync(resolve(root, path), 'utf8')
  } catch {
    failures.push(`${path} 文件不存在`)
    return ''
  }
}

// 页面骨架依赖的全局 Token 与通用类。
const styles = read('src/styles.css')
for (const fragment of [
  '--color-bg-page',
  '--color-text-heading',
  '--spacing-section',
  '.ops-page',
  '.content-panel',
  '.filter-panel',
  '.filter-bar',
  '.status-tabs',
  '.overview-strip',
  '.data-table',
]) {
  if (!styles.includes(fragment)) failures.push(`src/styles.css 缺少：${fragment}`)
}

const viewDirectory = resolve(root, 'src/views')
const viewFiles = readdirSync(viewDirectory).filter((name) => name.endsWith('.vue'))
const forbiddenPatterns = [
  { pattern: /<table\b/i, reason: '不得使用原生 table' },
  { pattern: /class="[^"]*page-container/, reason: '不得继续使用旧 page-container 页面骨架' },
  { pattern: /class="[^"]*page-header/, reason: '页面标题由应用壳层承载' },
  { pattern: /<h1\b/i, reason: '页面标题不得在内容区重复渲染' },
  { pattern: /#[0-9a-f]{3,8}\b/i, reason: '页面局部样式不得硬编码色值' },
]

for (const name of viewFiles) {
  const content = read(`src/views/${name}`)
  for (const { pattern, reason } of forbiddenPatterns) {
    if (pattern.test(content)) failures.push(`src/views/${name}：${reason}`)
  }
}

if (failures.length) {
  console.error('管理端 UI 规则检查失败：')
  for (const failure of failures) console.error(`- ${failure}`)
  process.exit(1)
}

console.log('管理端 UI 规则检查通过。')
