import { errorLabel, explainError } from '../../domain/error-explanations.ts'
import { fingerprintOf, type ErrorRecordInput, type StoredRunDiagnostic } from './client-error-report.ts'
import { maskPersonalData } from './error-sanitize.ts'

const RUN_ID = /^[A-Za-z0-9_.:-]{1,128}$/
const CODE = /^[A-Za-z0-9_]{1,80}$/
const RULE = /^[a-z_]{1,40}$/
/** 规则提取值：文件名最后一段、端口号或模块名（作用域包名带一个斜杠），不含空白与引号。 */
const VALUE = /^(?:@[\w.-]{1,40}\/)?[\p{L}\p{N}_.@+-]{1,80}$/u

/** 运行失败交给错误记录的结构化信息（由 Runtime Adapter 的 `onAttemptFailed` 在组合根映射而来）。 */
export interface RuntimeFailureInput {
  runId: string
  userId: string | null
  errorCode: string
  rpcCode: number | null
  category: string | null
  exitCode: number | null
  exitSignal: string | null
  rules: ReadonlyArray<{ rule: string; value: string | null }>
}

/**
 * 运行失败的错误记录（错误记录定位优化方案 6.2 EL8）：`source = runtime`、`kind = run`，只存结构化字段与白名单规则命中，
 * 不含失败消息与诊断原文；提取值入库前再按数据防护内置规则遮盖。指纹只取有限集合中的值：错误码 + 第一条命中的
 * 规则名（没有时为 DSH 错误分类，再没有时为 JSON-RPC 错误码）。不带链路编号，不会与接口失败合并。
 */
export function runtimeFailureRecord(failure: RuntimeFailureInput, release: string | null): ErrorRecordInput | null {
  if (!RUN_ID.test(failure.runId)) return null
  const code = CODE.test(failure.errorCode) ? failure.errorCode : 'UNKNOWN'
  const rules = failure.rules
    .filter(item => RULE.test(item.rule) && explainError(`rule:${item.rule}`))
    .slice(-5)
    .map(item => ({ rule: item.rule, value: item.value && VALUE.test(item.value) ? maskPersonalData(item.value).slice(0, 80) : null }))
  const diagnostic: StoredRunDiagnostic = {
    rpcCode: Number.isInteger(failure.rpcCode) && Math.abs(failure.rpcCode!) < 1_000_000 ? failure.rpcCode : null,
    category: failure.category && RULE.test(failure.category) ? failure.category : null,
    exitCode: Number.isInteger(failure.exitCode) && failure.exitCode! >= -255 && failure.exitCode! <= 255 ? failure.exitCode : null,
    exitSignal: failure.exitSignal && /^SIG[A-Z0-9]{1,12}$/.test(failure.exitSignal) ? failure.exitSignal : null,
    rules,
  }
  const first = rules[0]?.rule
  const message = first ? `${errorLabel(code)} · ${explainError(`rule:${first}`)!.name}` : errorLabel(code)
  return {
    source: 'runtime', kind: 'run', message, stack: null, route: null, traceId: null, runId: failure.runId, release,
    client: null, userId: failure.userId, count: 1, endpoint: null, failure: null, background: false, elapsedMs: null, occurredAt: null,
    diagnostic,
    fingerprint: fingerprintOf(['runtime', 'run', code, first ?? diagnostic.category ?? (diagnostic.rpcCode === null ? '' : String(diagnostic.rpcCode))]),
  }
}
