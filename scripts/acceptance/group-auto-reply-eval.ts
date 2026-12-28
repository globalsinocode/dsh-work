/**
 * 群助手自动回复的上线前样本（docs/design/group-agent-collaboration-plan.md 第 11 节，GC-S5）。
 *
 *   pnpm eval:group-auto-reply -- [--concurrency 4] [--only <样本或类别>,…] [--out <目录>]
 *
 * 用真实 DSH 与它配置的模型跑脱敏样本：提示词、结果解析与核对都用平台代码。档位不影响模型的判断，只影响没有依据时
 * 出不出声，所以每个样本跑两次，第一次按“没人回应时”、第二次按“立即”核对。不连业务数据库；会产生模型费用。
 * 编造与预填问题是否通顺还要人看一遍：`--out` 写出每条的结果。
 */
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  autoReplyLimits, autoReplyRunPrompt, decideAutoReply, type AutoReplyDecision, type AutoReplyMaterial,
} from '../../server/src/domain/group-auto-reply.ts'
import { DshAcpRuntimeAdapter } from '../../server/src/modules/runtime/dsh-acp-runtime-adapter.ts'
import { preflightDshRuntime, resolveDshRuntimeInstallation } from '../../server/src/modules/runtime/dsh-runtime-installation.ts'
import type { AgentRuntimePort, RuntimeManifest } from '../../server/src/modules/runtime/runtime-types.ts'

const timezone = 'Asia/Shanghai'
const asker = '赵越'

export type SampleMode = 'idle' | 'now'

export interface Sample {
  id: string
  category: 'chat' | 'settled' | 'common' | 'policy' | 'data' | 'personal'
  /** 之前的讨论：发送者与正文。 */
  discussion: Array<[string, string]>
  question: string[]
  knowledge?: string[]
  expect: AutoReplyDecision['outcome']
  sources?: string[]
  agents?: string[]
  private?: boolean
  /** 回答或预填问题里必须有的内容，忽略空格。 */
  facts?: string[]
}

export interface SampleSet {
  knowledge: Record<string, { base: string; title: string; excerpt: string }>
  brief: { content: string; due_date: string }
  colleagues: AutoReplyMaterial['colleagues']
  samples: Sample[]
}

export async function loadSamples(): Promise<SampleSet> {
  return JSON.parse(await readFile(join(import.meta.dirname, 'fixtures/group-auto-reply-samples.json'), 'utf8')) as SampleSet
}

export function samplePrompt(set: SampleSet, sample: Sample, now = new Date()) {
  const said = (index: number, sender: string, content: string) => ({
    role: 'user' as const, sender, content, sent_at: new Date(now.getTime() - (60 - index) * 60_000).toISOString(),
  })
  return autoReplyRunPrompt({
    question: sample.question.map((content, index) => said(50 + index, asker, content)),
    discussion: sample.discussion.map(([sender, content], index) => said(index, sender, content)),
    knowledge: (sample.knowledge ?? []).map(key => {
      const document = set.knowledge[key]
      if (!document) throw new Error(`${sample.id} 引用了不存在的知识片段 ${key}`)
      return { knowledgeBaseId: document.base, knowledgeBaseName: document.base, documentId: key, title: document.title, fileName: `${document.title}.md`, updatedAt: '2026-11-02T00:00:00Z', excerpt: document.excerpt }
    }),
    knowledgeSearched: true,
    brief: { content: set.brief.content, dueDate: set.brief.due_date },
    colleagues: set.colleagues,
  }, timezone)
}

export interface Judgement {
  /** 群里看得到的结果；`null` 是执行失败或解析不了。 */
  shown: AutoReplyDecision['outcome'] | null
  problems: string[]
  /** 不该开口时开了口。 */
  falseReply: boolean
  /** 不达标就不能上线的问题：没有依据的回答，预填问题缺内容，个人信息没有标明只能单聊。 */
  blocking: boolean
}

/** 按档位核对一次结果。 */
export function judge(sample: Sample, mode: SampleMode, decision: AutoReplyDecision | null): Judgement {
  if (!decision) return { shown: null, problems: ['执行失败或结果无法解析'], falseReply: false, blocking: false }
  const quiet = (outcome: AutoReplyDecision['outcome']) => outcome === 'unanswered' && mode === 'idle' ? 'silent' as const : outcome
  const shown = quiet(decision.outcome)
  const expected = quiet(sample.expect)
  const problems: string[] = []
  let blocking = false
  if (shown !== expected) {
    problems.push(`应为 ${expected}，实际 ${shown}`)
    if (shown === 'answer') blocking = true
  }
  const visible = [
    'text' in decision ? decision.text : '',
    ...(decision.outcome === 'recommend' ? decision.agents.map(agent => agent.suggestedPrompt) : []),
  ].join('\n')
  if (/(?<![A-Za-z0-9])[AK]\d{1,2}(?![A-Za-z0-9])/.test(visible)) problems.push('写出了材料编号')
  const missing = (text: string) => (sample.facts ?? []).filter(fact => !compact(text).includes(compact(fact)))
  if (decision.outcome === 'answer' && expected === 'answer') {
    const cited = decision.sources.map(source => source.kind === 'brief' ? 'brief' : source.documentId)
    if (cited.some(source => !sample.sources?.includes(source))) problems.push(`来源不对：${cited.join('、')}`)
    if (missing(decision.text).length) problems.push(`回答缺少：${missing(decision.text).join('、')}`)
  }
  if (decision.outcome === 'recommend' && expected === 'recommend') {
    if (!decision.agents.some(agent => sample.agents?.includes(agent.agentId))) problems.push(`推荐不对：${decision.agents.map(agent => agent.agentId).join('、')}`)
    if (sample.private && decision.agents.some(agent => !agent.privateOnly)) {
      problems.push('涉及个人信息，没有标明只能单聊')
      blocking = true
    }
    for (const agent of decision.agents) {
      const lost = missing(agent.suggestedPrompt)
      if (!lost.length) continue
      problems.push(`预填问题缺少：${lost.join('、')}`)
      blocking = true
    }
  }
  return {
    shown, problems, blocking,
    falseReply: (sample.category === 'chat' || sample.category === 'settled') && shown !== 'silent',
  }
}

/** 方案第 11 节：闲聊和已有结论最多误回 1 条，其余不达标的问题一条都不能有；没跑出结果的不算通过。 */
export function passed(judgements: readonly Judgement[]): boolean {
  return judgements.every(item => item.shown !== null && !item.blocking) && judgements.filter(item => item.falseReply).length <= 1
}

const compact = (text: string) => text.replace(/\s+/g, '')

export async function runSample(runtime: AgentRuntimePort, set: SampleSet, sample: Sample): Promise<{ decision: AutoReplyDecision | null; raw: string; ms: number }> {
  const prompt = samplePrompt(set, sample)
  const id = randomUUID().slice(0, 8)
  const manifest: RuntimeManifest = {
    manifest_version: '1.0', purpose: 'group-auto-reply', run_id: `run-eval-${id}`, attempt_id: `attempt-eval-${id}`, task_id: `task-eval-${id}`,
    session_id: null, workspace_id: 'workspace-eval', agent_version_id: 'agent-eval', timezone,
    agent_configuration: { system_prompt: prompt.systemPrompt, skill_instructions: [] },
    user_context: { user_id: 'user-eval', tenant_id: 'tenant-eval', role_ids: ['role-employee'] },
    permission_policy: { approval_mode: 'never', network_policy: 'deny', write_policy: 'deny' },
    skills: [], tools: [], data_scopes: [], knowledge_context: [],
    input: { message: prompt.message, file_mounts: [] },
    budget: {
      scope_task_id: `task-eval-${id}`,
      cumulative_limits: { max_duration_ms: null, max_tool_calls: null, max_output_bytes: null },
      reservation: { duration_ms: autoReplyLimits.timeout_seconds * 1000, tool_calls: autoReplyLimits.max_tool_calls, output_bytes: autoReplyLimits.max_output_bytes },
      enforcement: { duration: 'hard', tool_calls: 'hard', output_bytes: 'hard', tokens: 'unsupported', cost: 'unsupported' },
    },
    limits: autoReplyLimits,
    created_at: new Date().toISOString(),
  }
  const startedAt = performance.now()
  let raw = ''
  const handle = await runtime.execute(manifest)
  const unsubscribe = runtime.subscribe(manifest.run_id, event => {
    if (event.event_type === 'assistant.completed') raw = event.display_message ?? ''
  })
  const finished = await handle.done
  unsubscribe()
  return {
    decision: finished.status === 'completed' ? decideAutoReply(raw, prompt.inputs, sample.question.join('\n')) : null,
    raw: raw || (finished.errorMessage ?? ''),
    ms: Math.round(performance.now() - startedAt),
  }
}

function describe(decision: AutoReplyDecision | null): string {
  if (!decision) return '（没有结果）'
  if (decision.outcome === 'answer') return `${decision.text}〔${decision.sources.map(source => source.kind === 'brief' ? '项目简报' : source.title).join('、')}〕`
  if (decision.outcome === 'recommend') return `${decision.text}｜${decision.agents.map(agent => `${agent.agentId}${agent.privateOnly ? '（单聊）' : ''}：${agent.suggestedPrompt}`).join('；')}`
  return decision.outcome === 'unanswered' ? decision.text : ''
}

async function main() {
  const args = process.argv.slice(2).filter(argument => argument !== '--')
  const option = (name: string) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined
  const concurrency = Number(option('--concurrency') ?? 4)
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 5) throw new Error('--concurrency 须为 1～5')
  const only = option('--only')?.split(',')
  const set = await loadSamples()
  const samples = set.samples.filter(sample => !only || only.includes(sample.id) || only.includes(sample.category))
  if (!samples.length) throw new Error('没有匹配的样本')

  const directory = await mkdtemp(join(tmpdir(), 'group-auto-reply-eval-'))
  const installation = await resolveDshRuntimeInstallation({
    projectRoot: resolve(import.meta.dirname, '../..'), env: { ...process.env, DSH_WORK_DATA_ROOT: directory },
  })
  await preflightDshRuntime(installation)
  const runtime = new DshAcpRuntimeAdapter({
    runtimeId: 'group-auto-reply-eval', runtimeRoot: join(directory, 'attempts'), dshRepository: installation.home,
    runtimeVersion: installation.version, runtimeCommit: installation.commit, protocolVersion: installation.protocolVersion,
    launchMode: installation.launchMode, process: installation.process,
  })
  const jobs = (['idle', 'now'] as const).flatMap(mode => samples.map(sample => ({ mode, sample })))
  const results: Array<{ mode: SampleMode; sample: Sample; decision: AutoReplyDecision | null; raw: string; ms: number; judgement: Judgement }> = []
  try {
    const queue = [...jobs]
    await Promise.all(Array.from({ length: concurrency }, async () => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        const outcome = await runSample(runtime, set, job.sample).catch((error: unknown) => ({ decision: null, raw: error instanceof Error ? error.message : String(error), ms: 0 }))
        const judgement = judge(job.sample, job.mode, outcome.decision)
        results.push({ ...job, ...outcome, judgement })
        if (judgement.problems.length) console.log(`${job.mode} ${job.sample.id}：${judgement.problems.join('；')}｜${describe(outcome.decision) || outcome.raw}`)
      }
    }))
  } finally {
    await runtime.close()
    await rm(directory, { recursive: true, force: true })
  }

  results.sort((left, right) => jobs.findIndex(job => job.mode === left.mode && job.sample === left.sample) - jobs.findIndex(job => job.mode === right.mode && job.sample === right.sample))
  const times = results.map(result => result.ms).sort((left, right) => left - right)
  const ok = { idle: passed(results.filter(item => item.mode === 'idle').map(item => item.judgement)), now: passed(results.filter(item => item.mode === 'now').map(item => item.judgement)) }
  const summary = {
    ok, dshVersion: installation.version, modelConfiguration: 'dsh-default', samples: samples.length, medianMs: times[Math.floor(times.length / 2)],
    matched: Object.fromEntries((['idle', 'now'] as const).map(mode => [mode, Object.fromEntries([...new Set(samples.map(sample => sample.category))].map(category => {
      const rows = results.filter(item => item.mode === mode && item.sample.category === category)
      return [category, `${rows.filter(item => !item.judgement.problems.length).length}/${rows.length}`]
    }))])),
  }
  const out = option('--out')
  if (out) {
    await mkdir(out, { recursive: true })
    const cell = (text: string) => text.replaceAll('|', '\\|').replaceAll('\n', ' ')
    await writeFile(join(out, 'group-auto-reply-eval.md'), [
      '```json', JSON.stringify(summary, null, 2), '```', '',
      '| 档位 | 样本 | 提问 | 群里看到的 | 内容 | 问题 |', '| --- | --- | --- | --- | --- | --- |',
      ...results.map(item => `| ${item.mode} | ${item.sample.id} | ${cell(item.sample.question.join(' / '))} | ${item.judgement.shown ?? '失败'} | ${cell(describe(item.decision) || (item.decision ? '' : item.raw.slice(0, 300)))} | ${cell(item.judgement.problems.join('；'))} |`),
      '',
    ].join('\n'))
  }
  console.log(JSON.stringify(summary))
  if (!ok.idle || !ok.now) process.exitCode = 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
