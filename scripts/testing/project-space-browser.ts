/**
 * P1 项目空间浏览器夹具（PS-E2E-00/03/04/07/08、TW-E2E-10/11、MODE-E2E-09/10/13/16/17/22/23/24/26）。
 *
 * 专用可丢弃 PostgreSQL + 真实 HTTP API；Runtime 是确定性合成实现，
 * 不连接模型、MCP 或真实 DSH，不证明真实模型质量。
 */
import { randomUUID } from 'node:crypto'

import { registerPromptEnhancementRoutes } from '../../server/src/http/workbench/prompt-enhancement-routes.ts'
import { envelope } from '../../server/src/http/router.ts'
import { personalWorkbenchFixture, testTenant } from '../../server/src/infrastructure/postgres/personal-workbench-test-fixture.ts'
import { PersonalBrowserRuntime } from '../../server/src/infrastructure/postgres/personal-browser-runtime.ts'
import { publishDraftWithSealedTrial } from '../../server/src/infrastructure/postgres/test-release-fixture.ts'
import { AgentUserQuestionService } from '../../server/src/modules/agent/agent-user-question-service.ts'
import { approveAgentCapabilities } from '../../server/src/testing/capability-fixture.ts'
import { ProjectTaskTools } from '../../server/src/modules/workbench/application/project-task-tools.ts'

const port = Number(process.env.DSH_WORK_SERVER_PORT ?? 4394)
const runtime = new PersonalBrowserRuntime()
const fixture = await personalWorkbenchFixture('dsh_ps_p1_browser', {
  port,
  runtime,
  browser: true,
  projectSpace: true,
  promptEnhancementDigestKey: 'p1-project-space-digest-key',
})

// MODE-E2E-16：带 `P1-成果达成` 的执行登记一个文本成果（含 source_attempt_id），对应真实 Adapter
// 在 run.completed 前登记成果；成果名带 runId，重跑与多次执行时可区分。
runtime.hooks.registerArtifact = async manifest => {
  if (!manifest.session_id) throw new Error('P1 成果登记需要会话内的 Attempt')
  const name = `P1-任务成果-${manifest.run_id.slice(-6)}.txt`
  const file = await fixture.content.storeSessionFile(
    manifest.session_id, name, 'text/plain',
    Buffer.from(`P1 registered artifact, not a real DSH output: ${manifest.input.message}`), manifest.user_context.user_id,
  )
  const artifact = `artifact-${randomUUID()}`
  await fixture.db.client`insert into artifacts(id,tenant_id,workspace_id,session_id,name,artifact_type,created_by)
    values(${artifact},${testTenant},${manifest.workspace_id},${manifest.session_id},${name},'text',${manifest.user_context.user_id})`
  await fixture.db.client`insert into artifact_versions(id,tenant_id,artifact_id,version_no,file_object_id,source_run_id,source_attempt_id)
    values(${randomUUID()},${testTenant},${artifact},1,${file.id},${manifest.run_id},${manifest.attempt_id})`
}

// TK-S3：带 `P1-判断完成` 的执行经项目任务工具处理器调用 project_task_mark_done（合成 Runtime，非真实 DSH）。
// 没有装配该工具时抛错，执行按失败收尾，旅程据此能发现装配回归。
runtime.hooks.markTaskDone = async manifest => {
  if (!manifest.tools.some(tool => tool.id === 'project_task_mark_done')) throw new Error('本次执行没有装配 project_task_mark_done')
  await new ProjectTaskTools(fixture.projects!, fixture.db.client)
    .markDone({ completionNote: 'P1 合成：任务要求的内容已全部交付' }, manifest, new AbortController().signal)
}

// GC-S3：带 `P1-提问` 的执行经提问服务登记两个问题（合成 Runtime，非真实 DSH）；没有装配 ask_user 时抛错，执行按失败收尾。
runtime.hooks.askUser = async manifest => {
  if (!manifest.tools.some(tool => tool.id === 'ask_user')) throw new Error('本次执行没有装配 ask_user')
  await new AgentUserQuestionService(fixture.db.client).ask(manifest, {
    questions: [
      { id: 'period', question: '要统计哪个时间范围？', options: [{ label: '本月（推荐）' }, { label: '本季度', description: '按自然季度' }] },
      { id: 'regions', question: '包括哪些区域？', options: [{ label: '华东' }, { label: '华南' }, { label: '华北' }], multiSelect: true },
    ],
  })
}

// GC-S4：带 `P1-推荐同事` 的执行经推荐服务登记两位同事（合成 Runtime，非真实 DSH）：一位在群里可“交给它”，一位只能由提问者单聊。
// 交出后原问题由群里的 Agent 回答，问题里仍带着标记：只有群助手的执行才推荐。
runtime.hooks.recommendAgents = async manifest => {
  if (manifest.group_context?.self !== '群助手') return
  if (!manifest.tools.some(tool => tool.id === 'recommend_agents')) throw new Error('本次执行没有装配 recommend_agents')
  await fixture.recommendations.recommend(manifest, {
    recommendations: [
      { agentId: 'agent-ps-p1', reason: '负责整理这个项目的进展。', suggestedPrompt: '整理华东到货延误的原因' },
      { agentId: 'agent-ps-p1-scoped', reason: '能按区域查询数据。', suggestedPrompt: '华东区 12 月有哪些订单延误？' },
    ],
  })
}

// GC-S5：群助手自动回复的判断（合成 Runtime，非真实 DSH）：只看这次提问里的标记，其他话不出声。停一会儿，页面上看得到“正在查找”。
runtime.hooks.autoReply = async manifest => {
  await new Promise(resolve => setTimeout(resolve, 1_500))
  const question = (JSON.parse(manifest.input.message) as { question: Array<{ content: string }> }).question.map(item => item.content).join('\n')
  if (question.includes('P1-自动回复失败')) throw new Error('P1 自动回复失败')
  if (question.includes('P1-简报里有')) return { result: 'answer', text: '周五前完成复盘。', sources: ['B'] }
  if (question.includes('P1-没查到')) return { result: 'unanswered' }
  return { result: 'silent' }
}

const { db, content, agents } = fixture
const projects = fixture.projects!
const lifecycle = fixture.lifecycle!
const workspaceAgentMembers = fixture.workspaceAgentMembers!
const database = db.client
const tenantId = testTenant

// 三个测试身份：负责人、成员、只读成员。
for (const [id, name, subject] of [
  ['U00002', '周衡', 'bootstrap:p1-member'],
  ['U00003', '苏晚', 'bootstrap:p1-member-3'],
] as const) {
  await database`
    insert into users (id, tenant_id, external_subject, display_name, department_id, status)
    values (${id}, ${tenantId}, ${subject}, ${name}, 'supply-chain', 'active')
    on conflict (tenant_id, id) do nothing
  `
  await database`
    insert into user_roles (tenant_id, user_id, role_id)
    values (${tenantId}, ${id}, 'role-employee')
    on conflict do nothing
  `
}

// 提示词增强属于当前员工，在个人空间执行。项目对话及附件不进入系统 Run。
await database`
  insert into workspaces (id, tenant_id, name, description, workspace_type, created_by, status)
  values ('ws-personal-U00002', ${tenantId}, '我的空间', '测试个人空间', 'personal', 'U00002', 'active')
  on conflict (id) do nothing
`
registerPromptEnhancementRoutes(
  fixture.router, fixture.promptEnhancementService, fixture.orchestration.promptEnhancements, fixture.auth,
  (runId, userId) => fixture.orchestration.cancel(runId, userId),
)

const workspace = await content.createWorkspace({ name: 'P1 项目空间', description: 'P1 浏览器夹具' }, 'U00001')
if (!workspace) throw new Error('无法创建 P1 项目空间')
await database`
  insert into workspace_members (tenant_id, workspace_id, user_id, member_role, added_by)
  values (${tenantId}, ${workspace.id}, 'U00002', 'member', 'U00001'),
         (${tenantId}, ${workspace.id}, 'U00003', 'member', 'U00001')
  on conflict do nothing
`
await projects.saveBrief(workspace.id, 'U00001', {
  content: 'P1 项目简报：关注供应商交付风险与安全库存。',
  dueDate: '2026-12-31',
})
await content.storeWorkspaceFile(
  workspace.id, 'P1-共享文件.txt', 'text/plain',
  Buffer.from('P1 synthetic shared file'), 'U00001',
)
// 活跃空间的一条员工任务：只读成员能看到列表，但没有任何写入口。
const ownerTask = await projects.createTask(workspace.id, 'U00001', {
  title: 'P1 活跃空间任务', description: 'P1 活跃空间任务说明', assignee: { type: 'employee', id: 'U00001' },
  inputFileIds: [], dueDate: null,
})

const created = await agents.createAgent({  id: 'agent-ps-p1',
  name: '项目空间助手',
  description: 'P1 夹具 Agent',
  owner: '平台管理员',
  department: 'platform',
  welcomeMessage: '我可以整理任务进展。',
  examplePrompts: ['总结当前任务进展'],
  askUserEnabled: true,
  systemPrompt: '你是项目空间助手，只依据任务线程内容作答。',
  workInstructions: '',
  maxOutputBytes: 65536,
  maxToolCalls: 20,
  timeoutSeconds: 300,
  skills: [],
  mcpScope: { mode: 'none', connectorIds: [] },
  changeSummary: 'P1 项目空间夹具',
  actor: 'U00008',
  visibility: { all: true },
  executionRoleIds: [],
  executionDataScopes: [],
})
await approveAgentCapabilities(database, created.agent.id)
await publishDraftWithSealedTrial(database, agents, created.agent.id, 'U00008')
const agentMember = await workspaceAgentMembers.addAgentMember(
  workspace.id, created.agent.id, 'U00001', ['role-employee'],
)
// 方案 14.4：内置群助手（迁移 0172 预置、0194 改名）随空间加入，群组标题行出现“拆解项目”。
await workspaceAgentMembers.addAgentMember(workspace.id, 'agent-project-planner', 'U00001', ['role-employee'])

// 已归档空间：含一条员工任务，用于只读写入口验收。
const archived = await content.createWorkspace({ name: 'P1 已归档空间', description: 'P1 归档夹具' }, 'U00001')
if (!archived) throw new Error('无法创建 P1 归档空间')
await database`
  insert into workspace_members (tenant_id, workspace_id, user_id, member_role, added_by)
  values (${tenantId}, ${archived.id}, 'U00003', 'member', 'U00001')
  on conflict do nothing
`
await projects.saveBrief(archived.id, 'U00001', { content: '归档前的简报。', dueDate: null })
const archivedTask = await projects.createTask(archived.id, 'U00001', {
  title: '归档前的任务', description: '只读保留', assignee: { type: 'employee', id: 'U00001' },
  inputFileIds: [], dueDate: null,
})
await lifecycle.archiveWorkspace(archived.id, 'U00001')

// MODE-E2E-17：陈默不在任何空间，用例临时加入“P1 项目空间”接收 @，再移除验证失权后不显示。
// PS-E2E-00：顾远只有华东区域的数据范围，用例把他加入“P1 数据范围空间”以收紧 Agent 的可交付范围。
for (const [id, name, subject] of [
  ['U00004', '顾远', 'bootstrap:p1-narrow'],
  ['U00005', '陈默', 'bootstrap:p1-mentioned'],
] as const) {
  // 业务用户才会出现在“添加员工”的候选中。
  await database`
    insert into users (id, tenant_id, external_subject, display_name, department_id, status, business_user)
    values (${id}, ${tenantId}, ${subject}, ${name}, 'supply-chain', 'active', true)
    on conflict (tenant_id, id) do nothing
  `
  await database`
    insert into user_roles (tenant_id, user_id, role_id)
    values (${tenantId}, ${id}, 'role-employee')
    on conflict do nothing
  `
}
const scopedWorkspace = await content.createWorkspace({ name: 'P1 数据范围空间', description: 'PS-E2E-00 夹具' }, 'U00001')
if (!scopedWorkspace) throw new Error('无法创建 P1 数据范围空间')
await database`
  insert into workspace_members (tenant_id, workspace_id, user_id, member_role, added_by)
  values (${tenantId}, ${scopedWorkspace.id}, 'U00002', 'member', 'U00001')
  on conflict do nothing
`
const scopedAgent = await agents.createAgent({
  id: 'agent-ps-p1-scoped',
  name: '区域数据助手',
  description: 'P1 夹具 Agent，授权华东、华南两个区域',
  owner: '平台管理员',
  department: 'platform',
  welcomeMessage: '我可以查询区域数据。',
  examplePrompts: ['汇总各区域交付情况'],
  systemPrompt: '你是区域数据助手，只依据授权范围内的区域数据作答。',
  workInstructions: '',
  maxOutputBytes: 65536,
  maxToolCalls: 20,
  timeoutSeconds: 300,
  skills: [],
  mcpScope: { mode: 'none', connectorIds: [] },
  changeSummary: 'P1 数据范围夹具',
  actor: 'U00008',
  visibility: { all: true },
  executionRoleIds: [],
  executionDataScopes: [],
})
await publishDraftWithSealedTrial(database, agents, scopedAgent.agent.id, 'U00008')
const [scopedPrincipal] = await database<{ id: string }[]>`
  select id from execution_principals
   where tenant_id = ${tenantId} and kind = 'agent' and agent_id = ${scopedAgent.agent.id} and status = 'active'
`
if (!scopedPrincipal) throw new Error('区域数据助手缺少执行身份')
await workspaceAgentMembers.addAgentMember(scopedWorkspace.id, scopedAgent.agent.id, 'U00001', ['role-employee'])

fixture.router.get('/api/workbench/v1/test/fixtures', () => envelope('workbench', {
  workspaceId: workspace.id,
  scopedWorkspaceId: scopedWorkspace.id,
  archivedWorkspaceId: archived.id,
  archivedTaskId: archivedTask.id,
  agentId: created.agent.id,
  agentMemberId: agentMember.id,
  ownerTaskId: ownerTask.id,
  synthetic: true,
}))

// S4（PS-E2E-08）：测试钩子，把任务的执行规则拨到“一分钟前”并立即跑一轮调度，模拟到点的定时执行。
// 仅本可丢弃夹具注册；生产没有此路由。
fixture.router.post('/api/workbench/v1/test/project-tasks/:taskId/fire-schedule', async (_request, context) => {
  const taskId = context.params['taskId'] ?? ''
  const slot = new Date(Math.floor((Date.now() - 60_000) / 60_000) * 60_000)
  const [task] = await database<{ timezone: string }[]>`
    select schedule->>'timezone' as timezone from project_tasks where id = ${taskId} and schedule is not null
  `
  if (!task) return envelope('workbench', { fired: false })
  const timeOfDay = new Intl.DateTimeFormat('en-GB', {
    timeZone: task.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(slot)
  await database`
    update project_tasks
       set schedule = ${database.json({ kind: 'daily', timezone: task.timezone, timeOfDay })},
           schedule_state = 'active', schedule_reason = null, next_slot_utc = ${slot}
     where id = ${taskId}
  `
  await projects.processDueSchedules(new Date())
  return envelope('workbench', { fired: true })
})

console.log('P1 project space ready; throwaway PostgreSQL, synthetic Runtime, no model.')
let closing = false
async function close() {
  if (closing) return
  closing = true
  await fixture.close()
  process.exit(0)
}
process.on('SIGINT', () => void close())
process.on('SIGTERM', () => void close())
