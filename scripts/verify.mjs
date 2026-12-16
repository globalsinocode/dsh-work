import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createContext } from './checks/context.mjs'
import { checkProject } from './checks/project.mjs'
import { checkContracts } from './checks/contracts.mjs'
import { checkRuntime } from './checks/runtime.mjs'
import { checkSecurity } from './checks/security.mjs'
import { checkConventions } from './checks/conventions.mjs'

const groups = { project: checkProject, contracts: checkContracts, runtime: checkRuntime, security: checkSecurity, conventions: checkConventions }

export function verify(root, selected = Object.keys(groups)) {
  return selected.map(name => {
    if (!Object.hasOwn(groups, name)) throw new Error(`Unknown verification group: ${name}`)
    const check = createContext(root)
    groups[name](check)
    return { name, failures: [...check.failures] }
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2).filter(argument => argument !== '--')
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log([
      'Usage: pnpm verify [group ...]   Without arguments, checks all groups. Does not run tests or contact external services.',
      '  project      必要文件、文档链接、测试命令与 CI 接线、迁移编号、发布打包',
      '  contracts    Runtime Schema 与合成测试数据结构',
      '  runtime      DSH 版本锁、环境模板、生产兼容限制、执行镜像与探针入口',
      '  security     身份与授权边界、子进程凭据隔离、安全迁移约束',
      '  conventions  DSH 唯一执行链、宿主判定位置、Playwright 等待方式、验收目录格式',
    ].join('\n'))
  } else if (args.some(name => !Object.hasOwn(groups, name))) {
    console.error('Unknown verification group. Use pnpm verify --help.')
    process.exitCode = 2
  } else {
    const results = verify(resolve(import.meta.dirname, '..'), args.length ? args : undefined)
    for (const { name, failures } of results) {
      if (failures.length) {
        console.error(`${name} 检查失败：\n${failures.map(message => `- ${message}`).join('\n')}`)
        process.exitCode = 1
      } else console.log(`${name} 静态检查通过`)
    }
  }
}
