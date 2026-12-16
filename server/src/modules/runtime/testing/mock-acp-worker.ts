import { request } from 'node:http'
import { createHash } from 'node:crypto'
import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { parse as parseYaml } from 'yaml'
import { appendFile, mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

interface JsonRpcMessage {
  jsonrpc: '2.0'
  id?: number
  method?: string
  params?: Record<string, unknown>
  result?: unknown
  error?: { code: number; message: string; data?: Record<string, unknown> }
}

interface PendingPrompt {
  id: number
  sessionId: string
  answer: string
}

let sessionSequence = 0
let permissionSequence = 9000
const pendingPrompts = new Map<string, PendingPrompt>()
const permissionPrompts = new Map<number, PendingPrompt>()
const initDelayArg = process.argv.find(arg => arg.startsWith('--delay-init='))
const initDelayMs = initDelayArg ? Number(initDelayArg.slice('--delay-init='.length)) : 0

// Lets tests read the system prompt the Adapter handed to this Worker.
if (process.env.MOCK_SYSTEM_PROMPT_LOG) appendFileSync(process.env.MOCK_SYSTEM_PROMPT_LOG, `${process.env.DSH_AGENT_SYSTEM_PROMPT ?? ''}\n`)
// Lets tests capture the authorization probe budget actually delivered to the Worker env.
if (process.env.MOCK_AUTHORIZATION_PROBE_LOG) appendFileSync(process.env.MOCK_AUTHORIZATION_PROBE_LOG, `${process.env.DSH_AUTHORIZATION_PROBE_TIMEOUT_MS ?? ''}\n`)
// The platform policy plugin reports how each MCP server started; the mock reports after an optional delay.
// MOCK_MCP_STARTUP_RESULTS_JSON: server -> 'ready' | 'failed' | 'timeout'; `exit` then ends the process; `silent` reports nothing.
if (process.env.DSH_WORK_MCP_STARTUP_PATH) {
  const startupPath = process.env.DSH_WORK_MCP_STARTUP_PATH
  const servers = JSON.parse(process.env.DSH_ALLOWED_MCP_SERVERS_JSON ?? '[]') as string[]
  const { exit, silent, ...results } = JSON.parse(process.env.MOCK_MCP_STARTUP_RESULTS_JSON ?? '{}') as Record<string, string | boolean>
  setTimeout(() => {
    if (!silent) {
      writeFileSync(`${startupPath}.tmp`, JSON.stringify({ servers: { ...Object.fromEntries(servers.map(server => [server, 'ready'])), ...results } }))
      renameSync(`${startupPath}.tmp`, startupPath)
    }
    if (exit) process.exit(1)
  }, Number(process.env.MOCK_MCP_STARTUP_DELAY_MS ?? 0))
}
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })

lines.on('line', (line) => {
  const message = JSON.parse(line) as JsonRpcMessage
  if (message.method === 'initialize' && message.id !== undefined) {
    const result = {
      protocolVersion: 1,
      agentCapabilities: { promptCapabilities: { image: false, audio: false, embeddedContext: false } },
      authMethods: [],
    }
    if (initDelayMs > 0) setTimeout(() => send({ jsonrpc: '2.0', id: message.id, result }), initDelayMs)
    else send({ jsonrpc: '2.0', id: message.id, result })
    return
  }

  if (message.method === 'session/new' && message.id !== undefined) {
    sessionSequence += 1
    const sessionId = `mock-session-${sessionSequence}`
    send({ jsonrpc: '2.0', id: message.id, result: { sessionId } })
    const delay = Number(process.env.MOCK_MCP_CATALOG_DELAY_MS ?? 0)
    const catalogPath = process.env.DSH_TOOL_CATALOG_PATH
    const catalogMode = process.env.DSH_WORK_TOOL_CATALOG_MODE
    const isolatedManagementProbe = !process.env.DSH_PLATFORM_TOOL_SOCKET
      && !process.env.DSH_ALLOWED_MCP_SERVERS_JSON
      && !process.env.DSH_APPROVED_MCP_CAPABILITIES_JSON
    if (catalogMode === 'management' && catalogPath && isolatedManagementProbe) {
      const schemas = JSON.parse(process.env.MOCK_RUNTIME_TOOL_SCHEMAS_JSON ?? JSON.stringify([
        { name: 'read', description: 'Read a file.', parameters: { type: 'object' } },
      ])) as Array<{ name: string; description: string; parameters: Record<string, unknown> }>
      setTimeout(() => {
        void publishToolCatalog(catalogPath, sessionId, schemas.map(tool => ({
          ...tool,
          contract: runtimeToolContract(tool.name),
        }))).catch(() => undefined)
      }, Number(process.env.MOCK_RUNTIME_CATALOG_DELAY_MS ?? 0))
    }
    if (catalogMode === 'mcp' && delay > 0 && catalogPath) {
      const [serverName] = JSON.parse(process.env.DSH_ALLOWED_MCP_SERVERS_JSON ?? '[]') as string[]
      const tools = [{
        name: `mcp__${serverName}__ping`, description: 'Read-only test tool', parameters: { type: 'object' },
        contract: runtimeToolContract(`mcp__${serverName}__ping`),
      }]
      setTimeout(() => {
        void publishToolCatalog(catalogPath, sessionId, tools).catch(() => undefined)
      }, delay)
      const updateDelay = Number(process.env.MOCK_MCP_CATALOG_UPDATE_DELAY_MS ?? 0)
      if (updateDelay > delay) setTimeout(() => {
        void publishToolCatalog(catalogPath, sessionId, [
          ...tools,
          {
            name: `mcp__${serverName}__pong`, description: 'Second test tool', parameters: { type: 'object' },
            contract: runtimeToolContract(`mcp__${serverName}__pong`),
          },
        ]).catch(() => undefined)
      }, updateDelay)
    }
    return
  }

  if (message.method === 'session/prompt' && message.id !== undefined) {
    const sessionId = String(message.params?.['sessionId'] ?? '')
    const prompt = message.params?.['prompt']
    const text = Array.isArray(prompt)
      ? prompt.map(block => isRecord(block) && typeof block['text'] === 'string' ? block['text'] : '').join('')
      : ''
    const currentText = text.includes('\n\n当前消息：\n') ? text.slice(text.lastIndexOf('\n\n当前消息：\n') + '\n\n当前消息：\n'.length) : text
    const pending = { id: message.id, sessionId, answer: `Mock response: ${text}` }
    pendingPrompts.set(sessionId, pending)

    if (text.includes('[crash]')) process.exit(17)
    // 错误记录定位优化 EL8：诊断输出一行命中规则、一行自由文本，然后像 DSH 一样以 “Internal error” 失败；
    // `[internal-error-crash]` 在写出诊断后直接退出（诊断可能晚于退出事件到达）。
    if (text.includes('[internal-error')) {
      process.stderr.write("Error: EACCES: permission denied, open '/srv/dsh/attempts/U00001/报价单.xlsx'\n")
      process.stderr.write('员工 林岚 的合同在 10.0.0.8 上处理到一半\n')
      if (text.includes('[internal-error-crash]')) process.exit(3)
      send({ jsonrpc: '2.0', id: pending.id, error: { code: -32603, message: 'Internal error', data: { category: 'internal' } } })
      pendingPrompts.delete(sessionId)
      return
    }
    // 模型路由方案 4.4：像 DSH 一样按 Attempt patch 中的 pi-ai 路由，以令牌变量向网关发出一次模型请求。
    if (text.includes('[gateway-call]')) {
      void callGatewayFromPatch(text.includes('[gateway-wrong-model]')).then(result => {
        if (result.ok) {
          pending.answer = `gateway ok: ${result.model}`
          finishPrompt(pending, 'end_turn')
        } else {
          pendingPrompts.delete(pending.sessionId)
          send({ jsonrpc: '2.0', id: pending.id, error: { code: -32603, message: `turn failed: ${result.status}: ${result.body}` } })
        }
      }, (error: unknown) => {
        pendingPrompts.delete(pending.sessionId)
        send({ jsonrpc: '2.0', id: pending.id, error: { code: -32603, message: `turn failed: ${error instanceof Error ? error.message : String(error)}`, data: { category: 'model' } } })
      })
      return
    }
    if (text.includes('[model-failure]')) {
      failPrompt(pending, 'Model invocation failed', 'model')
      return
    }
    if (text.includes('[tool-timeout]')) {
      failPrompt(pending, 'Tool invocation timed out', 'tool_timeout')
      return
    }
    if (text.includes('[network-failure]')) {
      failPrompt(pending, 'Network connection unavailable', 'network')
      return
    }
    if (text.includes('[partial-hang]')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '已生成的部分回答内容。' },
          },
        },
      })
      return
    }
    if (text.includes('[large-partial-permission]')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'P'.repeat(70 * 1024) },
          },
        },
      })
      const requestId = permissionSequence++
      permissionPrompts.set(requestId, pending)
      void emitPermissionRequest(requestId, sessionId).catch(() => failPrompt(pending, 'Permission log write failed', 'tool'))
      return
    }
    if (text.includes('[large-output]')) {
      for (const chunk of ['A'.repeat(1000), `界${'B'.repeat(100)}`, 'C'.repeat(50)]) {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: chunk },
            },
          },
        })
      }
      finishPrompt(pending, 'end_turn', false)
      return
    }
    if (text.includes('[hang]')) return
    if (text.includes('[unexpected-cancel]')) {
      finishPrompt(pending, 'cancelled', false)
      return
    }
    if (text.includes('[artifact]')) {
      void (async () => {
        const workspace = process.env.DSH_WORKSPACE_ROOT
        if (!workspace) throw new Error('DSH_WORKSPACE_ROOT is missing')
        await mkdir(join(workspace, 'output'), { recursive: true })
        await writeFile(join(workspace, 'output', 'report.md'), '# 测试成果\n')
        finishPrompt(pending, 'end_turn')
      })().catch(() => failPrompt(pending, 'Artifact write failed', 'tool'))
      return
    }
    if (text.includes('[remote-exec]')) {
      // Execution container mode: the policy's authorization probe, then what the remote
      // ctx.subprocess sends for a DSH glob.
      void (async () => {
        const probe = await postToBridgeWithStatus('/authorize-execution', {})
        if (probe.status !== 200) {
          pending.answer += `\nauthorize:${probe.status}`
          return
        }
        const output = await postToBridge('/subprocess/exec', {
          argv: ['/dsh/node_modules/@vscode/ripgrep-darwin-arm64/bin/rg', '--files'],
          cwd: process.env.DSH_WORKSPACE_ROOT,
          maxOutputBytes: 1024,
          timeoutMs: 5_000,
        })
        pending.answer += `\nremote-exec:${output}`
      })().then(() => finishPrompt(pending, 'end_turn'), () => failPrompt(pending, 'Remote exec failed', 'tool'))
      return
    }
    if (text.includes('[tool-live]')) {
      // EX-01: the ACP tool lifecycle exactly as DSH 0.1.2-rc.1 sends it (packages/acp/acp/src/updates.ts):
      // tool_call (in_progress, rawInput) then tool_call_update (completed/failed, content), by toolCallId.
      const update = (value: Record<string, unknown>) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: value } })
      update({ sessionUpdate: 'tool_call', toolCallId: 'call-read', title: 'read', kind: 'other', status: 'in_progress', rawInput: { path: 'input/SECRET-ARG.md' } })
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'call-read', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'SECRET-OUTPUT' } }] })
      update({ sessionUpdate: 'tool_call', toolCallId: 'call-bash', title: 'bash', kind: 'other', status: 'in_progress', rawInput: { command: 'cat SECRET-ARG' } })
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'call-bash', status: 'failed', content: [] })
      update({ sessionUpdate: 'tool_call', toolCallId: 'call-fetch', title: 'web_fetch', kind: 'other', status: 'in_progress', rawInput: { url: 'https://example.test' } })
      void writeToolLog().then(() => finishPrompt(pending, 'end_turn'), () => failPrompt(pending, 'Session log write failed', 'tool'))
      return
    }
    if (text.includes('[tool-log]') || text.includes('[tool-log-fail]')) {
      const failing = text.includes('[tool-log-fail]')
      void writeToolLog().then(
        () => failing ? failPrompt(pending, 'Model provider rejected the request', 'model') : finishPrompt(pending, 'end_turn'),
        () => failPrompt(pending, 'Session log write failed', 'tool'),
      )
      return
    }
    if (text.includes('[mcp-log-no-usage]')) {
      void writeMcpLogWithoutUsage().then(
        () => finishPrompt(pending, 'end_turn'),
        () => failPrompt(pending, 'Session log write failed', 'tool'),
      )
      return
    }
    if (text.includes('[permission]')) {
      const requestId = permissionSequence++
      permissionPrompts.set(requestId, pending)
      void emitPermissionRequest(requestId, sessionId).catch(() => failPrompt(pending, 'Permission log write failed', 'tool'))
      return
    }
    // 推荐 AI 同事：只在消息含 `[mock:recommend]` 时调用推荐工具，推荐目录中的第一位同事；
    // 其他用例即使装配了推荐工具也照常走普通回答。
    if (process.env.DSH_PLATFORM_TOOL_SOCKET && currentText.includes('[mock:recommend]')
      && (JSON.parse(process.env.DSH_ALLOWED_TOOLS_JSON ?? '[]') as string[]).includes('recommend_agents')) {
      void (async () => {
        try {
          const listed = JSON.parse(await callPlatformTool('list_colleague_agents', {})) as { agents?: Array<{ agentId: string }> }
          const first = listed.agents?.[0]
          pending.answer = first
            ? await callPlatformTool('recommend_agents', { recommendations: [{ agentId: first.agentId, reason: '这类问题由这位同事负责。' }] })
            : '没有可推荐的 AI 同事。'
          finishPrompt(pending, 'end_turn')
        } catch { failPrompt(pending, 'Platform tool unavailable', 'tool') }
      })()
      return
    }
    // 先出计划：只在消息含 `[mock:plan]` 时提出两步计划，然后结束本轮。
    if (process.env.DSH_PLATFORM_TOOL_SOCKET && currentText.includes('[mock:plan]')
      && (JSON.parse(process.env.DSH_ALLOWED_TOOLS_JSON ?? '[]') as string[]).includes('propose_plan')) {
      void (async () => {
        try {
          await callPlatformTool('propose_plan', { summary: '汇总本月销售数据并生成报表。', steps: [{ title: '读取销售明细' }, { title: '生成汇总表', detail: '按区域和产品' }] })
          pending.answer = '请先确认执行计划。'
          finishPrompt(pending, 'end_turn')
        } catch { failPrompt(pending, 'Platform tool unavailable', 'tool') }
      })()
      return
    }
    // 向员工提问：只在消息含 `[mock:ask-user]` 时提一个带两个选项的问题，然后结束本轮。
    if (process.env.DSH_PLATFORM_TOOL_SOCKET && currentText.includes('[mock:ask-user]')
      && (JSON.parse(process.env.DSH_ALLOWED_TOOLS_JSON ?? '[]') as string[]).includes('ask_user')) {
      void (async () => {
        try {
          await callPlatformTool('ask_user', { questions: [{ id: 'period', question: '要统计哪个时间范围？', options: [{ label: '本月（推荐）' }, { label: '本季度' }] }] })
          pending.answer = '开始之前需要确认统计的时间范围。'
          finishPrompt(pending, 'end_turn')
        } catch { failPrompt(pending, 'Platform tool unavailable', 'tool') }
      })()
      return
    }
    // Skill 创建专家：只在消息含 `[mock:skill-draft]` 时在工作区写一个 Skill 目录并保存草稿；
    // 含 `[mock:skill-draft-invalid]` 时写一个缺少 description 的目录，用来观察工具报错。
    if (process.env.DSH_PLATFORM_TOOL_SOCKET && currentText.includes('[mock:skill-draft')
      && (JSON.parse(process.env.DSH_ALLOWED_TOOLS_JSON ?? '[]') as string[]).includes('skill_draft_save')) {
      void (async () => {
        try {
          const workspace = process.env.DSH_WORKSPACE_ROOT
          if (!workspace) throw new Error('DSH_WORKSPACE_ROOT is missing')
          const directory = join(workspace, 'drafts', 'weekly-report')
          await mkdir(join(directory, 'scripts'), { recursive: true })
          const description = currentText.includes('[mock:skill-draft-invalid]') ? '' : 'description: 每周把各区域销售日报汇总成周报，含环比与结论。\n'
          await writeFile(join(directory, 'SKILL.md'), `---\nname: 销售周报汇总\n${description}---\n\n按区域汇总员工上传的一周销售日报，运行 scripts/weekly_report.py 计算环比，再写一段结论。\n`)
          await writeFile(join(directory, 'scripts', 'weekly_report.py'), 'import os\nprint(os.environ.get("DSH_INPUT_DIR", ""))\n')
          await callPlatformTool('list_available_skills', {})
          pending.answer = await callPlatformTool('skill_draft_save', { directory: 'drafts/weekly-report' })
          finishPrompt(pending, 'end_turn')
        } catch (error) {
          pending.answer = `草稿未保存：${error instanceof Error ? error.message : String(error)}`
          finishPrompt(pending, 'end_turn')
        }
      })()
      return
    }
    // 个人应用目录：只在消息含 `[mock:app-shortcut]` 时依次调用收录与移除工具。
    if (process.env.DSH_PLATFORM_TOOL_SOCKET && currentText.includes('[mock:app-shortcut]')
      && (JSON.parse(process.env.DSH_ALLOWED_TOOLS_JSON ?? '[]') as string[]).includes('app_shortcut_save')) {
      void (async () => {
        try {
          await callPlatformTool('app_shortcut_save', {
            appKey: 'team-signup',
            name: '部门团建报名表',
            url: 'https://team-signup.ferry.example.com/',
            description: '收集部门团建报名与忌口信息',
          })
          pending.answer = await callPlatformTool('app_shortcut_remove', { appKey: 'team-signup' })
          finishPrompt(pending, 'end_turn')
        } catch (error) {
          pending.answer = `应用目录操作失败：${error instanceof Error ? error.message : String(error)}`
          finishPrompt(pending, 'end_turn')
        }
      })()
      return
    }
    // 平台内置 Skill（dsh-work-*）出现在每个员工侧运行的目录中；替身只激活已安装 Skill，
    // 只有内置 Skill 时照常走普通回答，不改变其他用例的行为。
    const mockSkillName = mockActivationTarget(process.env.DSH_AGENT_SYSTEM_PROMPT ?? '')
    if (process.env.DSH_PLATFORM_TOOL_SOCKET && JSON.parse(process.env.DSH_ALLOWED_TOOLS_JSON ?? '[]').some((name: string) => ['prepare_skill_installation', 'propose_admin_task', 'prepare_admin_action', 'propose_memory'].includes(name) || (name === 'activate_skill' && mockSkillName))) {
      const allowedTools = JSON.parse(process.env.DSH_ALLOWED_TOOLS_JSON ?? '[]') as string[]
      const skillName = mockSkillName
      const activating = allowedTools.includes('activate_skill') && Boolean(skillName)
      void (async () => {
        try {
          if (allowedTools.includes('propose_memory')) {
            pending.answer = await callPlatformTool('propose_memory', {
              kind: 'experience', title: '资料核对经验',
              content: '整理资料时先核对来源与日期，并标明尚待确认的信息。',
            })
          } else if (activating) {
            const activated = new Set<string>()
            const activate = async (name: string): Promise<void> => {
              if (activated.has(name)) return
              activated.add(name)
              const output = await callPlatformTool('activate_skill', { name })
              pending.answer += `${pending.answer ? '\n' : ''}${output}`
              const parsed = JSON.parse(output) as { id?: string; name?: string; dependencies?: string[]; pythonEntries?: string[] }
              if (allowedTools.includes('python_execute') && parsed.pythonEntries?.[0]) {
                pending.answer += `\n${await callPlatformTool('python_execute', { skill: parsed.id ?? parsed.name ?? name, entry: parsed.pythonEntries[0], args: [] })}`
              }
              for (const dependency of parsed.dependencies ?? []) await activate(dependency.split('@')[0]!)
            }
            await activate(skillName)
          } else if (allowedTools.includes('propose_admin_task')) {
            const kind = /agent/i.test(currentText)
              ? 'agent-management'
              : /(runtime|运行时|排空|调度)/i.test(currentText)
                ? 'platform-operations'
                : /https?:\/\/|npx\s+skills/i.test(currentText)
                  ? 'skill-install'
                  : undefined
            pending.answer = kind
              ? await callPlatformTool('propose_admin_task', { kind, summary: `Mock ${kind} proposal`, impact: '等待管理员确认后才会调用专用助手。' })
              : /平台上有哪些\s*skill/i.test(currentText)
                ? await callPlatformTool('inspect_admin_state', { domain: 'skills', query: '列出平台上所有已安装的 Skill' })
                : await callPlatformTool('inspect_admin_state', { domain: 'overview' })
          } else if (allowedTools.includes('prepare_admin_action')) {
            if (/(runtime|运行时|排空|调度)/i.test(currentText)) {
              const inspected = JSON.parse(await callPlatformTool('inspect_admin_state', { domain: 'operations' })) as { runtimes?: Array<{ id: string; schedulingStatus: string; disabledTools: string[] }> }
              const runtime = inspected.runtimes?.[0]
              if (!runtime) throw new Error('No Runtime fixture')
              pending.answer = await callPlatformTool('prepare_admin_action', {
                actionType: 'runtime-update-configuration',
                target: runtime.id,
                summary: 'Mock Runtime scheduling change',
                changes: /排空/.test(currentText)
                  ? { schedulingStatus: runtime.schedulingStatus === 'draining' ? 'accepting' : 'draining' }
                  // 容量与超时改在平台配置中修改（运行参数配置方案 6.6.4），测试计划改为切换停用工具。
                  : { disabledTools: runtime.disabledTools.includes('web_search') ? [] : ['web_search'] },
              })
            } else {
              const inspected = JSON.parse(await callPlatformTool('inspect_admin_state', { domain: 'agents' })) as { items?: Array<{ id: string; description: string }> }
              const agent = inspected.items?.[0]
              if (!agent) throw new Error('No Agent fixture')
              pending.answer = await callPlatformTool('prepare_admin_action', {
                actionType: 'agent-update-draft',
                target: agent.id,
                summary: 'Mock Agent draft change',
                changes: { description: `${agent.description}（管理助手测试）`, changeSummary: '管理助手确认链路测试' },
              })
            }
          } else pending.answer = await callPlatformTool('prepare_skill_installation', {})
          finishPrompt(pending, 'end_turn')
        } catch { failPrompt(pending, 'Platform tool unavailable', 'tool') }
      })()
      return
    }
    finishPrompt(pending, 'end_turn')
    return
  }

  if (message.method === 'session/cancel') {
    const sessionId = String(message.params?.['sessionId'] ?? '')
    const pending = pendingPrompts.get(sessionId)
    if (pending !== undefined) finishPrompt(pending, 'cancelled', false)
    return
  }

  if (message.id !== undefined && permissionPrompts.has(message.id)) {
    const pending = permissionPrompts.get(message.id)
    permissionPrompts.delete(message.id)
    if (pending !== undefined) finishPrompt(pending, 'end_turn')
  }
})

async function emitPermissionRequest(requestId: number, sessionId: string) {
  const callId = 'mock-tool-call'
  const parameters = {}
  const toolName = (JSON.parse(process.env.DSH_ALLOWED_TOOLS_JSON ?? '[]') as string[])[0] ?? 'read'
  const approvalLog = process.env.DSH_TOOL_APPROVAL_LOG
  if (!approvalLog) throw new Error('DSH_TOOL_APPROVAL_LOG is missing')
  await appendFile(approvalLog, `${JSON.stringify({
    call_id: callId,
    tool_name: toolName,
    arguments: parameters,
    parameter_digest: '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
    resource_ref: `tool:${toolName}`,
    data_version: 'unspecified',
  })}\n`, { encoding: 'utf8', mode: 0o600 })
  send({
    jsonrpc: '2.0',
    id: requestId,
    method: 'session/request_permission',
    params: {
      sessionId,
      options: [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
      ],
      // DSH 0.1.1-rc.2 sends only the stable call id. dsh-work obtains the
      // governed arguments from the policy log written before asking.
      toolCall: { toolCallId: callId },
    },
  })
}

function runtimeToolContract(name: string) {
  return {
    effect: name === 'read' || name.startsWith('mcp__') ? 'read' : 'write',
    retryPolicy: name === 'read' || name.startsWith('mcp__') ? 'safe' : 'never',
    concurrencyPolicy: name === 'read' || name.startsWith('mcp__') ? 'concurrent' : 'serialized',
    completionSemantics: 'completed',
    timeoutSeconds: 30,
    outputValidation: 'unavailable',
    outputSchema: { 'x-dsh-work-output-validation': 'unavailable' },
  }
}

async function publishToolCatalog(
  catalogPath: string,
  sessionId: string,
  tools: Array<Record<string, unknown>>,
) {
  const temporary = `${catalogPath}.${process.pid}.tmp`
  await writeFile(temporary, JSON.stringify({
    formatVersion: 3,
    sessionId: process.env.MOCK_RUNTIME_CATALOG_SESSION_ID ?? sessionId,
    catalogDigest: process.env.MOCK_RUNTIME_CATALOG_DIGEST
      ?? createHash('sha256').update(canonicalJson(tools)).digest('hex'),
    tools,
  }))
  await rename(temporary, catalogPath)
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/** EX-01: one succeeded, one failed and one unanswered call; arguments carry a marker that must not leak. */
async function writeToolLog() {
  const root = process.env.DSH_SNAPSHOT_SESSIONS_ROOT
  if (!root) throw new Error('DSH_SNAPSHOT_SESSIONS_ROOT is missing')
  const directory = join(root, 'mock-tool-session')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'session.jsonl'), [
    JSON.stringify({ type: 'tool/call', data: { callId: 'call-read', name: 'read', arguments: { path: 'input/SECRET-ARG.md' } } }),
    JSON.stringify({ type: 'tool/result', data: { callId: 'call-read', isError: false, output: 'SECRET-OUTPUT' } }),
    JSON.stringify({ type: 'tool/call', data: { callId: 'call-bash', name: 'bash', arguments: { command: 'cat SECRET-ARG' } } }),
    JSON.stringify({ type: 'tool/result', data: { callId: 'call-bash', isError: true, output: 'SECRET-OUTPUT' } }),
    JSON.stringify({ type: 'tool/call', data: { callId: 'call-fetch', name: 'web_fetch', arguments: { url: 'https://example.test' } } }),
    '',
  ].join('\n'))
}

async function writeMcpLogWithoutUsage() {
  const root = process.env.DSH_SNAPSHOT_SESSIONS_ROOT
  if (!root) throw new Error('DSH_SNAPSHOT_SESSIONS_ROOT is missing')
  const directory = join(root, 'mock-mcp-session')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'session.jsonl'), [
    JSON.stringify({ type: 'tool/call', data: { callId: 'mcp-call-no-usage', name: 'mcp__crm__customer__get', arguments: { id: 'customer-1' } } }),
    JSON.stringify({ type: 'tool/result', data: { callId: 'mcp-call-no-usage', isError: false } }),
    '',
  ].join('\n'))
}

function finishPrompt(pending: PendingPrompt, stopReason: string, includeAnswer = true): void {
  pendingPrompts.delete(pending.sessionId)
  if (includeAnswer) {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: pending.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: pending.answer },
        },
      },
    })
  }
  send({ jsonrpc: '2.0', id: pending.id, result: { stopReason } })
}

function failPrompt(pending: PendingPrompt, message: string, category: string): void {
  pendingPrompts.delete(pending.sessionId)
  send({
    jsonrpc: '2.0',
    id: pending.id,
    error: { code: -32000, message, data: { category } },
  })
}

async function callGatewayFromPatch(wrongModel: boolean): Promise<{ ok: boolean; status: number; body: string; model: string }> {
  const patchIndex = process.argv.lastIndexOf('--patch')
  const patch = parseYaml(readFileSync(process.argv[patchIndex + 1]!, 'utf8')) as Array<{ id?: string; config?: Record<string, unknown> }>
  const acp = patch.find(entry => entry.id === 'acp')?.config as { provider: string; model: string }
  const providers = (patch.find(entry => entry.id === 'llm-pi-ai')?.config as { providers: Record<string, { baseURL: string; apiKeyEnv: string }> }).providers
  const route = providers[acp.provider]!
  const model = wrongModel ? `${acp.model}-other` : acp.model
  const response = await fetch(`${route.baseURL}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env[route.apiKeyEnv] ?? ''}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  })
  return { ok: response.ok, status: response.status, body: await response.text(), model }
}

function send(message: JsonRpcMessage): void {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function callPlatformTool(name: string, input: Record<string, unknown>): Promise<string> {
  return postToBridge(name === 'prepare_skill_installation' ? '/prepare-skill' : `/tools/${name}`, input)
}

function postToBridgeWithStatus(path: string, input: Record<string, unknown>): Promise<{ status: number; body: string }> {
  const socketPath = process.env.DSH_PLATFORM_TOOL_SOCKET!
  const body = JSON.stringify(input)
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, response => {
      let output = ''
      response.on('data', chunk => { output += String(chunk) })
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: output }))
      response.on('error', reject)
    })
    req.on('error', reject)
    req.end(body)
  })
}

function postToBridge(path: string, input: Record<string, unknown>): Promise<string> {
  const socketPath = process.env.DSH_PLATFORM_TOOL_SOCKET!
  const body = JSON.stringify(input)
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, response => {
      let output = ''
      response.on('data', chunk => { output += String(chunk) })
      response.on('end', () => resolve(output))
      response.on('error', reject)
    })
    req.on('error', reject)
    req.end(body)
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 替身要激活的 Skill：显式“必须先调用 activate_skill 激活 X”，否则目录中第一个非内置 Skill。 */
function mockActivationTarget(systemPrompt: string): string {
  const explicit = systemPrompt.match(/必须先调用 activate_skill 激活 ([^（，\n]+)/)?.[1]?.trim()
  if (explicit) return explicit
  for (const match of systemPrompt.matchAll(/^- (.+?)（([^（）@]+)@[^（）]+）：/gm)) {
    if (!match[2]!.startsWith('dsh-work-')) return match[1]!.trim()
  }
  return ''
}
