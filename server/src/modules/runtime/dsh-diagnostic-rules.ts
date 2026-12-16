/**
 * DSH 诊断输出白名单规则（错误记录定位优化方案 6.2 EL8）。中文说明与处理建议在错误码说明
 * （`domain/error-explanations.ts`，键 `rule:<规则名>`）。
 *
 * Runtime Adapter 把 DSH 进程的每行诊断输出与这些规则逐条比对，只记下规则名与规则允许提取的值，诊断原文不保存、
 * 不作为 Run Event。提取值只允许文件名最后一段、端口号或模块名，不带主机名、完整路径与自由文本；入库前由错误记录
 * 再按数据防护内置规则遮盖个人信息。新增规则须附单元测试（`dsh-diagnostic-rules.test.ts`）。
 */

export interface DiagnosticRuleMatch {
  rule: DiagnosticRuleName
  /** 规则允许提取的值（文件名、端口号或模块名），没有时为 null。 */
  value: string | null
}

export const DIAGNOSTIC_RULE_NAMES = [
  'fs_permission_denied', 'fs_not_found', 'disk_full',
  'connection_refused', 'connection_reset', 'dns_failed',
  'out_of_memory', 'module_not_found',
] as const
export type DiagnosticRuleName = typeof DIAGNOSTIC_RULE_NAMES[number]

interface DiagnosticRule {
  name: DiagnosticRuleName
  match: RegExp
  extract?: (line: string) => string | null
}

const MAX_VALUE_LENGTH = 80
/** 每个 Attempt 最多记下的命中数：第一条命中始终保留，其余只留最近的。 */
export const MAX_DIAGNOSTIC_MATCHES = 5

/**
 * 只取路径最后一段作为文件名，且必须带扩展名（如 `报价单.xlsx`）：以斜杠结尾的目录、没有扩展名的名称不提取，
 * 避免带出用户目录名（`/home/zhangsan/` → `zhangsan`）。含空白、引号等不像文件名的字符时也不提取。
 */
function fileNameOf(candidate: string | undefined): string | null {
  if (!candidate || /[\\/]$/.test(candidate)) return null
  const last = candidate.split(/[\\/]/).at(-1) ?? ''
  // 允许中文等文字；个人信息由错误记录入库前遮盖。
  return /^[\p{L}\p{N}_@+-][\p{L}\p{N}_.@+-]{0,70}\.[A-Za-z0-9]{1,10}$/u.test(last) ? last : null
}

/** Node 文件系统错误：`EACCES: permission denied, open '/path/to/file'`。 */
function fsPath(line: string): string | null {
  return fileNameOf(/\b(?:open|scandir|mkdir|rmdir|unlink|rename|stat|lstat|access|copyfile|symlink|readlink|chmod|chown|utime|link|opendir|realpath|write|read) '([^']{1,1024})'/.exec(line)?.[1])
}

/** 只提取端口号（`ECONNREFUSED 10.0.0.1:5432` → `5432`），从不提取主机名或地址。 */
function portOf(line: string): string | null {
  // 贪婪匹配到地址的最后一个冒号，IPv6 地址（如 `::1:5432`）也只取端口。
  const port = /\bECONN(?:REFUSED|RESET)\b\s+\S*:(\d{1,5})(?![\w.])/.exec(line)?.[1]
  return port && Number(port) > 0 && Number(port) <= 65_535 ? port : null
}

/** 模块名：包名（含作用域）原样；相对或绝对路径只取最后一段。 */
function moduleOf(line: string): string | null {
  const specifier = /Cannot find (?:module|package)\s*['"]([^'"]{1,512})['"]/.exec(line)?.[1]
  if (!specifier) return null
  if (/^(?:\.{0,2}\/|[A-Za-z]:\\|file:)/.test(specifier)) return fileNameOf(specifier.replace(/^file:\/\//, ''))
  const scoped = /^(@[a-z0-9][\w.-]{0,40}\/[a-z0-9][\w.-]{0,40}|[a-z0-9][\w.-]{0,60})(?:\/|$)/i.exec(specifier)?.[1]
  return scoped && scoped.length <= MAX_VALUE_LENGTH ? scoped : null
}

const RULES: DiagnosticRule[] = [
  { name: 'fs_permission_denied', match: /\b(?:EACCES|EPERM)\b/, extract: fsPath },
  { name: 'fs_not_found', match: /\bENOENT\b/, extract: fsPath },
  { name: 'disk_full', match: /\bENOSPC\b/, extract: fsPath },
  { name: 'connection_refused', match: /\bECONNREFUSED\b/, extract: portOf },
  { name: 'connection_reset', match: /\bECONNRESET\b/, extract: portOf },
  { name: 'dns_failed', match: /\b(?:ENOTFOUND|EAI_AGAIN)\b/ },
  { name: 'out_of_memory', match: /JavaScript heap out of memory|\bENOMEM\b/ },
  { name: 'module_not_found', match: /Cannot find (?:module|package)|\bERR_MODULE_NOT_FOUND\b/, extract: moduleOf },
]

/** 一行诊断输出命中的第一条规则；不命中时返回 null，原文不保留。 */
export function matchDiagnosticLine(line: string): DiagnosticRuleMatch | null {
  const text = line.slice(0, 4_000)
  for (const rule of RULES) {
    if (!rule.match.test(text)) continue
    const value = rule.extract?.(text) ?? null
    return { rule: rule.name, value: value && value.length <= MAX_VALUE_LENGTH ? value : null }
  }
  return null
}

/**
 * 把诊断输出按行比对，命中追加到 `matches`。第一条命中（最先出现的根因，用于同类判定）始终在首位且不被挤掉；
 * 其余同一规则与值只留一条并移到末尾，最多保留最近的若干条。
 */
export function collectDiagnosticMatches(matches: DiagnosticRuleMatch[], text: string): void {
  for (const line of text.split(/\r?\n/)) {
    const found = line.trim() ? matchDiagnosticLine(line) : null
    if (!found) continue
    const existing = matches.findIndex(item => item.rule === found.rule && item.value === found.value)
    if (existing === 0) continue
    if (existing > 0) matches.splice(existing, 1)
    matches.push(found)
    if (matches.length > MAX_DIAGNOSTIC_MATCHES) matches.splice(1, 1)
  }
}
