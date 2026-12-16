import { existsSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * 原先只写在 AGENTS.md 里的规则，能机械判定的都放在这里，由 `pnpm verify` 在 CI 中拦截。
 * AGENTS.md 只留经消融评估后仍保留的几条判断。
 */
export function checkConventions(check) {
  checkDshOnlyExecution(check)
  checkHostDetection(check)
  checkPlaywrightWaits(check)
  checkE2eCatalog(check)
}

// ---------------------------------------------------------------------------
// Agent 执行只走 DSH：不引入模型 SDK，不在模型网关以外直接请求模型接口。

const MODEL_SDK = /^(?:openai|@anthropic-ai\/.+|ai|@ai-sdk\/.+|langchain|@langchain\/.+|@google\/generative-ai|@google\/genai|@mistralai\/.+|ollama|cohere-ai)$/
const MODEL_ENDPOINT = /\/chat\/completions\b|\/v1\/messages\b|\/v1\/responses\b|\/v1\/completions\b/
const MODEL_HOST = /\bapi\.(?:deepseek|openai|anthropic)\.com\b/
/** 模型网关是平台唯一转发模型请求的地方（DSH 经它访问模型）。 */
const MODEL_GATEWAY = 'server/src/modules/model-gateway/'

function checkDshOnlyExecution(check) {
  for (const manifest of packageManifests(check)) {
    const pkg = check.json(manifest) ?? {}
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const name of Object.keys(pkg[field] ?? {})) {
        check.assert(!MODEL_SDK.test(name), `${manifest} 引入了模型 SDK ${name}：Agent 执行只走 DSH，不另建模型调用链路`)
      }
    }
  }
  for (const file of productionSources(check, ['server/src', 'apps', 'packages'])) {
    const code = stripComments(check.read(file))
    if (!file.startsWith(MODEL_GATEWAY)) {
      check.assert(!MODEL_ENDPOINT.test(code), `${file} 直接请求模型接口：模型请求只能经 DSH 与 ${MODEL_GATEWAY}`)
    }
    if (!file.startsWith('server/')) {
      check.assert(!MODEL_HOST.test(code), `${file} 引用了模型厂商地址：前端不得直接调用模型`)
    }
  }
}

// ---------------------------------------------------------------------------
// 员工端的宿主（钉钉、Android App、浏览器）只在 src/container/ 判定。

const HOST_DIR = 'apps/workbench-web/src/container/'
/** 下载页按手机系统给出安装包或二维码，判断的是设备系统，不是宿主。 */
const USER_AGENT_ALLOWED = new Set(['apps/workbench-web/src/views/AndroidDownloadView.vue'])

function checkHostDetection(check) {
  for (const file of productionSources(check, ['apps/workbench-web/src'])) {
    if (file.startsWith(HOST_DIR) || USER_AGENT_ALLOWED.has(file)) continue
    check.assert(!/navigator\.userAgent/.test(stripComments(check.read(file))),
      `${file} 读取了 navigator.userAgent：宿主差异只在 ${HOST_DIR} 判定，其他地方调用那里的函数`)
  }
}

// ---------------------------------------------------------------------------
// Playwright 用条件断言等待，不用固定延时。

function checkPlaywrightWaits(check) {
  for (const file of walk(check.root, 'e2e').filter(path => /\.[cm]?[jt]s$/.test(path))) {
    const code = stripComments(check.read(file))
    check.assert(!/\.waitForTimeout\(/.test(code), `${file} 使用了 waitForTimeout：改用 expect(...).toBeVisible() 等条件等待`)
    check.assert(!/new Promise\(\s*\(?\s*\w+\s*\)?\s*=>\s*setTimeout\(/.test(code), `${file} 用 setTimeout 固定等待：改用条件等待或 expect.poll`)
  }
}

// ---------------------------------------------------------------------------
// e2e/catalog：分册在索引中登记；条目 ID 唯一；引用的 spec 文件存在；新条目写全必填项。

const CATALOG_INDEX = 'e2e/TEST-CATALOG.md'
const ENTRY_FIELDS = ['优先级', '角色', '运行层级', '前置数据', 'spec']
/** 本检查加入前已存在、缺少部分必填项的条目；新条目必须写全。 */
const GRANDFATHERED_ENTRIES = new Set([
  'AG-CAP-P2', 'AG-PROTO-02', 'AG-REL-01', 'AG-REL-02', 'ART-E2E-01', 'C7', 'DT-ADM-02', 'DT-EMP-01', 'DT-EMP-02',
  'DT-EMP-P0', 'DT-P2', 'E2E-ENV-01', 'EMP-CATALOG-01', 'MEMORY-EMPLOYEE-REMOVAL', 'MODE-E2E-07', 'MODE-E2E-09',
  'MODE-E2E-10', 'MODE-E2E-11', 'MODE-E2E-12', 'MODE-E2E-13', 'MODE-E2E-14', 'MODE-E2E-15', 'MODE-E2E-16',
  'MODE-E2E-17', 'MODE-E2E-18', 'ORG-04', 'PF-MCP-01', 'PF-MCP-P2', 'PF-MEMORY-01', 'PF-MEMORY-P2', 'PF-WAIT-01',
  'PF-WAIT-P2', 'PS-S6-01', 'PS-S6-P2', 'SHELL-HEADER-01', 'TW-E2E-01', 'TW-E2E-02',
])

function checkE2eCatalog(check) {
  const directory = resolve(check.root, 'e2e/catalog')
  if (!existsSync(directory)) return
  const index = check.read(CATALOG_INDEX)
  const seen = new Map()
  for (const name of readdirSync(directory).filter(file => file.endsWith('.md')).sort()) {
    const file = `e2e/catalog/${name}`
    check.assert(index.includes(`(catalog/${name})`), `${file} 未在 ${CATALOG_INDEX} 的分册表中登记`)
    for (const entry of check.read(file).split(/^### /m).slice(1)) {
      const id = entry.match(/^([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*)\s/)?.[1]
      if (!id) continue
      // 已移除或退役的条目只留标题与说明，ID 仍占用，不检查字段。
      const retired = /^\S+\s*（已(?:移除|退役)）/.test(entry)
      check.assert(!seen.has(id), `验收条目 ID 重复：${id}（${seen.get(id)} 与 ${file}）`)
      seen.set(id, file)
      const header = entry.split('\n').slice(0, 8).join('\n')
      if (!retired && !GRANDFATHERED_ENTRIES.has(id)) {
        for (const field of ENTRY_FIELDS) check.assert(header.includes(`**${field}`), `${file} 的 ${id} 缺少「${field}」`)
      }
      for (const line of header.split('\n').filter(text => text.includes('**spec') && !text.includes('待建'))) {
        for (const match of line.matchAll(/`((?:e2e|server|apps|scripts)\/[^`*\s]+\.[cm]?[jt]s)`/g)) {
          check.assert(existsSync(resolve(check.root, match[1])), `${file} 的 ${id} 引用的 spec 不存在：${match[1]}（尚未编写请标注“待建”）`)
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------

function packageManifests(check) {
  const manifests = ['package.json', 'server/package.json']
  for (const base of ['apps', 'packages']) {
    const directory = resolve(check.root, base)
    if (!existsSync(directory)) continue
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && existsSync(resolve(directory, entry.name, 'package.json'))) manifests.push(`${base}/${entry.name}/package.json`)
    }
  }
  return manifests.filter(path => existsSync(resolve(check.root, path)))
}

/** 生产源码：不含测试、测试夹具与构建产物。 */
function productionSources(check, bases) {
  return bases.flatMap(base => walk(check.root, base))
    .filter(path => /\.(?:ts|vue|js|mjs)$/.test(path))
    .filter(path => !/\.test\.|\.spec\.|(?:^|\/)testing\/|\/e2e\/|\/android\/|\/scripts\//.test(path))
}

function walk(root, base) {
  const directory = resolve(root, base)
  if (!existsSync(directory)) return []
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    if (['node_modules', 'dist', 'build', '.gradle'].includes(entry.name)) return []
    const path = `${base}/${entry.name}`
    return entry.isDirectory() ? walk(root, path) : [path]
  })
}

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:"'`\\])\/\/.*$/gm, '$1').replace(/<!--[\s\S]*?-->/g, '')
}
