import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export interface AgentPreset {
  id: string
  name: string
  description: string
  welcomeMessage: string
  examplePrompts: string[]
  testPrompts: string[]
  systemPrompt: string
  /** 可选的 `AGENTS.md`；`workProcedures` 为 true 的预置必须提供。 */
  workInstructions?: string
}

/**
 * 预置 Agent 的定义随代码发布（功能规则 5.6、5.7）：`preset.json`、`SOUL.md`，以及可选的 `AGENTS.md`。
 * 文件缺失或字段不完整属于发布缺陷：抛错，由启动流程拒绝启动，不能静默少一个预置 Agent。
 */
export function loadAgentPreset(root: string, name: string, label: string, options: { workProcedures?: boolean } = {}): AgentPreset {
  const directory = join(root, name)
  const fail = (detail: string): never => { throw new Error(`${label}预置定义无效（${directory}）：${detail}`) }
  const read = (file: string) => {
    try {
      return readFileSync(join(directory, file), 'utf8')
    } catch (error) {
      return fail(`无法读取 ${file}：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const json = read('preset.json')
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch (error) {
    return fail(`preset.json 不是有效 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fail('preset.json 必须是 JSON 对象')
  const raw = parsed as Record<string, unknown>
  const text = (key: string) => typeof raw[key] === 'string' && raw[key].trim() ? raw[key] : fail(`缺少 ${key}`)
  const list = (key: string) => {
    const value = raw[key]
    return Array.isArray(value) && value.length && value.every(item => typeof item === 'string' && item.trim())
      ? value as string[] : fail(`${key} 必须是非空字符串数组`)
  }
  const markdown = (file: string) => {
    const content = read(file)
    return content.trim() ? content : fail(`${file} 为空`)
  }
  const systemPrompt = markdown('SOUL.md')
  return {
    id: text('id'), name: text('name'), description: text('description'), welcomeMessage: text('welcomeMessage'),
    examplePrompts: list('examplePrompts'), testPrompts: list('testPrompts'), systemPrompt,
    ...(options.workProcedures ? { workInstructions: markdown('AGENTS.md') } : {}),
  }
}
