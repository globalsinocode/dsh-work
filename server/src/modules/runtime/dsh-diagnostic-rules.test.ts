import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  collectDiagnosticMatches,
  DIAGNOSTIC_RULE_NAMES,
  matchDiagnosticLine,
  MAX_DIAGNOSTIC_MATCHES,
  type DiagnosticRuleMatch,
} from './dsh-diagnostic-rules.ts'

// 每条规则：命中、提取值只有文件名 / 端口 / 模块名，不带主机名、完整路径与自由文本（方案 9 单元）。
const CASES: Array<[string, DiagnosticRuleMatch]> = [
  ["Error: EACCES: permission denied, open '/home/zhangsan/projects/合同/报价单.xlsx'", { rule: 'fs_permission_denied', value: '报价单.xlsx' }],
  ["Error: EACCES: permission denied, open '/home/zhangsan/my report.xlsx'", { rule: 'fs_permission_denied', value: null }],
  ["Error: EACCES: permission denied, open '/srv/dsh/work/U00001/report.xlsx'", { rule: 'fs_permission_denied', value: 'report.xlsx' }],
  ["EPERM: operation not permitted, unlink 'C:\\Users\\li\\data.csv'", { rule: 'fs_permission_denied', value: 'data.csv' }],
  // 目录与没有扩展名的名称不提取，避免带出用户目录名。
  ["ENOENT: no such file or directory, scandir '/home/zhangsan/'", { rule: 'fs_not_found', value: null }],
  ["ENOENT: no such file or directory, scandir '/home/zhangsan'", { rule: 'fs_not_found', value: null }],
  ["ENOENT: no such file or directory, open '/workspace/inputs/data.csv'", { rule: 'fs_not_found', value: 'data.csv' }],
  ['ENOENT: no such file or directory', { rule: 'fs_not_found', value: null }],
  ["ENOSPC: no space left on device, write '/tmp/dsh/snap.json'", { rule: 'disk_full', value: 'snap.json' }],
  ['connect ECONNREFUSED 10.20.30.40:5432', { rule: 'connection_refused', value: '5432' }],
  ['connect ECONNREFUSED ::1:11434', { rule: 'connection_refused', value: '11434' }],
  ['connect ECONNREFUSED internal-db.corp.example.com', { rule: 'connection_refused', value: null }],
  ['Error: read ECONNRESET', { rule: 'connection_reset', value: null }],
  ['getaddrinfo ENOTFOUND api.secret-vendor.example.com', { rule: 'dns_failed', value: null }],
  ['getaddrinfo EAI_AGAIN gateway.local', { rule: 'dns_failed', value: null }],
  ['FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory', { rule: 'out_of_memory', value: null }],
  ['spawn ENOMEM', { rule: 'out_of_memory', value: null }],
  ["Error: Cannot find module 'pdf-parse'", { rule: 'module_not_found', value: 'pdf-parse' }],
  ["Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@scope/tool' imported from /opt/dsh/dist/index.js", { rule: 'module_not_found', value: '@scope/tool' }],
  ["Error: Cannot find module '@scope/tool/lib/inner.js'", { rule: 'module_not_found', value: '@scope/tool' }],
  ["Error: Cannot find module '/Users/lin/secret-project/node_modules/x/index.js'", { rule: 'module_not_found', value: 'index.js' }],
  ['Error [ERR_MODULE_NOT_FOUND]: something went wrong', { rule: 'module_not_found', value: null }],
]

test('each diagnostic rule matches and extracts only a file name, port or module name', () => {
  for (const [line, expected] of CASES) assert.deepEqual(matchDiagnosticLine(line), expected, line)
  // 每条规则都有用例（中文说明由错误记录的说明覆盖测试检查）。
  for (const name of DIAGNOSTIC_RULE_NAMES) assert.ok(CASES.some(([, expected]) => expected.rule === name), name)
})

test('extracted values never carry a host name, a full path or free text', () => {
  for (const [line] of CASES) {
    const value = matchDiagnosticLine(line)?.value
    if (value === null || value === undefined) continue
    // 只有作用域包名（`@scope/name`）带一个斜杠。
    assert.doesNotMatch(value.replace(/^@[\w.-]+\//, ''), /[\\/\s'"]/, line)
    assert.doesNotMatch(value, /example\.com|corp|10\.20|zhangsan|lin\b|secret/, line)
    assert.ok(value.length <= 80)
  }
})

test('lines without a rule keep nothing of the original text', () => {
  const matches: DiagnosticRuleMatch[] = []
  collectDiagnosticMatches(matches, '员工 张三 的合同 /home/zhangsan/a.docx 处理到一半\nInternal error: something odd at 10.0.0.1\n\n')
  assert.deepEqual(matches, [])
})

test('matches are collected per line, de-duplicated and capped at the most recent', () => {
  const matches: DiagnosticRuleMatch[] = []
  collectDiagnosticMatches(matches, "free text\nEACCES: permission denied, open '/a/b.txt'\r\nconnect ECONNREFUSED 1.2.3.4:80")
  assert.deepEqual(matches, [{ rule: 'fs_permission_denied', value: 'b.txt' }, { rule: 'connection_refused', value: '80' }])
  // 第一条命中始终在首位；其余同一规则与值再次出现时移到最后。
  collectDiagnosticMatches(matches, "connect ECONNREFUSED 1.2.3.4:80\nEACCES: permission denied, open '/a/b.txt'")
  assert.deepEqual(matches, [{ rule: 'fs_permission_denied', value: 'b.txt' }, { rule: 'connection_refused', value: '80' }])
  for (let port = 1; port <= 10; port += 1) collectDiagnosticMatches(matches, `connect ECONNREFUSED h:${port}`)
  assert.equal(matches.length, MAX_DIAGNOSTIC_MATCHES)
  assert.deepEqual(matches[0], { rule: 'fs_permission_denied', value: 'b.txt' })
  assert.deepEqual(matches.slice(1).map(match => match.value), ['7', '8', '9', '10'])
})
