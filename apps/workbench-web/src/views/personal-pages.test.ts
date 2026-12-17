import { mount, flushPromises } from '@vue/test-utils'
import { reactive } from 'vue'
import ElementPlus, { ElMessageBox } from 'element-plus'
import { createPinia } from 'pinia'
import { beforeEach, expect, it, vi } from 'vitest'
import { workbenchApi } from '@/api/client'
import MyFilesView from './MyFilesView.vue'
import HistoryView from './HistoryView.vue'
import WorkspaceEntryView from './WorkspaceEntryView.vue'
const state = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), removeSession: vi.fn(), route: {} as {params:{id?:string};query:Record<string,string>} }))
vi.mock('vue-router', () => ({ useRoute: () => state.route, useRouter: () => state }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({user:{id:'U00001'}}) }))
vi.mock('@/stores/tasks', () => ({ useTaskStore: () => ({deleteConversation:state.removeSession}) }))
vi.mock('@/api/client', () => ({ workbenchApi: { listSessions:vi.fn(),listPersonalFiles:vi.fn(),getWorkspaces:vi.fn(),removePersonalFile:vi.fn(),downloadPersonalFile:vi.fn() } }))
function render(component: Parameters<typeof mount>[0]) { return mount(component, { global: { plugins: [createPinia(), ElementPlus], stubs: { RouterLink: {template:'<a><slot /></a>'}, WorkspaceDetailView:{template:'<div>团队详情</div>'} } } }) }
beforeEach(() => {
  state.route=reactive({params:{},query:{}})
  state.push.mockReset();state.replace.mockReset();state.removeSession.mockReset()
  vi.mocked(workbenchApi.listSessions).mockResolvedValue({items:[],nextCursor:null})
  vi.mocked(workbenchApi.listPersonalFiles).mockResolvedValue({items:[],nextCursor:null})
})
it.each([['files','/files?source=material'],['artifacts','/files?source=artifact'],['conversation','/history?scope=personal']])('legacy personal %s link is authorized before redirect', async (tab, target) => {
  state.route.params.id='ws-personal';state.route.query.tab=tab
  vi.mocked(workbenchApi.getWorkspaces).mockResolvedValue([{id:'ws-personal',type:'personal'}] as never)
  const wrapper=render(WorkspaceEntryView);await flushPromises()
  expect(workbenchApi.getWorkspaces).toHaveBeenCalled();expect(state.replace).toHaveBeenCalledWith(target)
  wrapper.unmount()
})
it('guessed and failed legacy personal links do not silently redirect to a team', async () => {
  state.route.params.id='ws-personal-other'
  vi.mocked(workbenchApi.getWorkspaces).mockResolvedValue([{id:'team',type:'team'}] as never)
  const wrapper=render(WorkspaceEntryView);await flushPromises()
  expect(state.replace).not.toHaveBeenCalled();expect(wrapper.text()).toContain('没有访问权限')
  vi.mocked(workbenchApi.getWorkspaces).mockRejectedValue(new Error('权限服务不可用'))
  await wrapper.findAll('button').find(b=>b.text()==='重试')!.trigger('click');await flushPromises()
  expect(state.replace).not.toHaveBeenCalled();expect(wrapper.text()).toContain('权限服务不可用');wrapper.unmount()
})
it('files show source kinds and removed-source labels; logical removal calls the existing object API', async () => {
  vi.mocked(workbenchApi.listPersonalFiles).mockResolvedValue({items:[{id:'f',name:'材料.txt',source:'material',type:'TXT',size:'1 KB',scanStatus:'clean',parseStatus:'succeeded',canReference:true,canDownload:true,removable:true},{id:'a',name:'成果.txt',source:'artifact',type:'TXT',size:'1 KB',sessionId:'removed',sourceSessionState:'removed',scanStatus:'clean',parseStatus:'succeeded'}] as never,nextCursor:null})
  vi.spyOn(ElMessageBox,'confirm').mockResolvedValue('confirm' as never)
  const wrapper=render(MyFilesView);await flushPromises()
  expect(wrapper.text()).toContain('个人材料');expect(wrapper.text()).toContain('生成成果');expect(wrapper.text()).toContain('原对话已移除')
  expect(wrapper.findAll('a').length).toBe(0)
  expect(wrapper.findAll('button').some(b=>b.text()==='引用到新对话')).toBe(false)
  await wrapper.findAll('button').find(b=>b.text()==='移除')!.trigger('click');await flushPromises()
  expect(workbenchApi.removePersonalFile).toHaveBeenCalledWith('f')
  expect(ElMessageBox.confirm).toHaveBeenCalledWith(expect.stringContaining('不能再下载'), '移除文件？', expect.anything());wrapper.unmount()
})
it('history names the AI colleague or group and opens the conversation where it lives', async () => {
  vi.mocked(workbenchApi.listSessions).mockResolvedValue({items:[
    {sessionId:'s',title:'个人旧对话',runCount:65,workspaceId:'wp',workspaceName:'我的空间',workspaceType:'personal',agent:{id:'agent-sales',name:'销售分析师'},lastActiveAt:'2026-09-18T00:00:00Z',canRemove:true},
    {sessionId:'t',title:'团队旧对话',runCount:1,workspaceId:'wt',workspaceType:'team',workspaceName:'团队甲',workspaceStatus:'archived',agent:null,lastActiveAt:'2026-09-18T00:00:00Z',canRemove:false},
    {sessionId:'o',title:'旧服务端对话',runCount:1,workspaceId:'wp',workspaceName:'我的空间',workspaceType:'personal',lastActiveAt:'2026-09-18T00:00:00Z',canRemove:true},
  ] as never,nextCursor:null})
  const wrapper=render(HistoryView);await flushPromises()
  expect(wrapper.text()).not.toContain('我的空间');expect(wrapper.text()).toContain('销售分析师');expect(wrapper.text()).toContain('团队甲（已归档）')
  const open=(title:string)=>wrapper.findAll('button').find(b=>b.text().includes(title))!.trigger('click')
  await open('个人旧对话')
  expect(state.push).toHaveBeenLastCalledWith({name:'collab-agent-chat',params:{agentId:'agent-sales'},query:{session:'s'}})
  await open('团队旧对话')
  expect(state.push).toHaveBeenLastCalledWith({name:'collab-group-chat',params:{id:'wt'},query:{session:'t'}})
  await open('旧服务端对话')
  expect(state.push).toHaveBeenLastCalledWith({name:'collab-chats',query:{conversation:'o'}})
  expect(wrapper.findAll('button[aria-label^="移除对话："]')).toHaveLength(2)
  wrapper.unmount()
})
it('files distinguish parse failure, pending scan and blocked scan', async () => {
  const base={type:'TXT',size:'1 KB',source:'material',canDownload:true,removable:true,createdAt:'2026-09-18T00:00:00Z'}
  vi.mocked(workbenchApi.listPersonalFiles).mockResolvedValue({items:[
    {...base,id:'p',name:'解析.txt',scanStatus:'clean',parseStatus:'failed'},
    {...base,id:'w',name:'检查中.txt',scanStatus:'pending',parseStatus:'not_parsed',canDownload:false},
    {...base,id:'b',name:'拦截.txt',scanStatus:'blocked',parseStatus:'not_parsed',canDownload:false},
  ] as never,nextCursor:null})
  const wrapper=render(MyFilesView);await flushPromises()
  const rows=wrapper.findAll('li')
  expect(rows[0]!.text()).toContain('解析失败');expect(rows[0]!.text()).not.toContain('安全检查')
  expect(rows[1]!.text()).toContain('安全检查中');expect(rows[1]!.find('.file-copy__warning').exists()).toBe(false)
  expect(rows[2]!.get('.file-copy__warning').text()).toBe('未通过安全检查');expect(rows[2]!.text()).not.toContain('解析失败')
  wrapper.unmount()
})
