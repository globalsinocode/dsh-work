import ElementPlus from 'element-plus'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'

import TaskComposer from '@/components/TaskComposer.vue'

function mountComposer(props: Record<string, unknown> = {}) {
  return mount(TaskComposer, {
    props,
    global: { plugins: [ElementPlus] },
  })
}

function submitPayload(wrapper: ReturnType<typeof mountComposer>) {
  return wrapper.emitted('submit')?.[0]?.[0] as {
    prompt: string
    files: File[]
    workspaceId: string
    mentions: string[]
    confirm: () => void
  }
}

afterEach(() => { vi.unstubAllGlobals() })

function stubEnhancementFetch(result: { ok: boolean; status?: number; text?: string; message?: string }) {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('/speech-transcription/status')) {
      return new Response(JSON.stringify({ data: { enabled: false, maxSeconds: 60, maxBytes: 10 * 1024 * 1024, supportedFormats: [] } }))
    }
    if (url.endsWith('/prompt-enhancements') && init?.method === 'POST') {
      if (!result.ok) return new Response(JSON.stringify({ error: { message: result.message ?? '增强失败' } }), { status: result.status ?? 500 })
      return new Response(JSON.stringify({ data: { id: 'enh-1', status: 'succeeded', enhancedText: result.text ?? '增强后的提问' } }), { status: 202 })
    }
    return new Response('{}', { status: 404 })
  }))
}

describe('TaskComposer', () => {
  it('keeps submit unavailable for empty input and while a request is in flight', async () => {
    const empty = mountComposer()
    expect(empty.get('[aria-label="发送消息"]').attributes('disabled')).toBeDefined()

    const submitting = mountComposer({ initialPrompt: '分析库存', submitting: true })
    expect(submitting.get('[aria-label="发送消息"]').attributes('disabled')).toBeDefined()
    expect(submitting.get('[aria-label="发送消息"]').attributes('aria-busy')).toBe('true')
  })

  it('turns the send control into the stop control while a run is active', async () => {
    const wrapper = mountComposer({ initialPrompt: '保留这段草稿', running: true })
    const stop = wrapper.get('[aria-label="停止本轮执行"]')

    expect(stop.attributes('disabled')).toBeUndefined()
    expect(wrapper.find('[aria-label="发送消息"]').exists()).toBe(false)

    await stop.trigger('click')

    expect(wrapper.emitted('stop')).toEqual([[]])
    expect(wrapper.emitted('submit')).toBeUndefined()
    expect(wrapper.get<HTMLTextAreaElement>('[aria-label="对话输入"]').element.value).toBe('保留这段草稿')
  })

  it('disables the merged control while cancellation is being submitted', () => {
    const wrapper = mountComposer({ running: true, stopping: true })
    const stop = wrapper.get('[aria-label="正在停止本轮执行"]')

    expect(stop.attributes('disabled')).toBeDefined()
    expect(stop.attributes('aria-busy')).toBe('true')
  })

  it('submits a trimmed prompt and clears input only after the parent confirms', async () => {
    const wrapper = mountComposer({
      initialWorkspaceId: 'ws-supply',
      initialWorkspaceName: '供应链经营分析',
      workspaceLocked: true,
    })
    const input = wrapper.get<HTMLTextAreaElement>('[aria-label="对话输入"]')
    await input.setValue('  汇总本周延期订单  ')
    await wrapper.get('[aria-label="发送消息"]').trigger('click')

    const payload = submitPayload(wrapper)
    expect(payload).toMatchObject({ prompt: '汇总本周延期订单', files: [], workspaceId: 'ws-supply', mentions: [] })
    // 父级确认前保留草稿——异步失败（上传/建 Run/发消息）时输入不得丢失。
    expect(input.element.value).toBe('  汇总本周延期订单  ')

    payload.confirm()
    await wrapper.vm.$nextTick()
    expect(input.element.value).toBe('')
    expect(wrapper.text()).toContain('供应链经营分析')
  })

  it('keeps prompt and attachments when the parent never confirms (async failure)', async () => {
    const wrapper = mountComposer({ initialPrompt: '看看这个文件' })
    const fileInput = wrapper.get<HTMLInputElement>('input[type="file"]')
    const file = new File(['库存'], '库存计划.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    })
    Object.defineProperty(fileInput.element, 'files', { configurable: true, value: [file] })
    await fileInput.trigger('change')

    await wrapper.get('[aria-label="发送消息"]').trigger('click')

    expect(wrapper.emitted('submit')).toHaveLength(1)
    expect(wrapper.get<HTMLTextAreaElement>('[aria-label="对话输入"]').element.value).toBe('看看这个文件')
    expect(wrapper.text()).toContain('库存计划.xlsx')
  })

  it('submits with Enter and keeps Shift+Enter available for a new line', async () => {
    const wrapper = mountComposer({ initialPrompt: '查询库存' })
    await wrapper.get('[aria-label="对话输入"]').trigger('keydown', { key: 'Enter' })
    expect(wrapper.emitted('submit')?.[0]?.[0]).toMatchObject({ prompt: '查询库存' })

    const multiline = mountComposer({ initialPrompt: '第一行' })
    await multiline.get('[aria-label="对话输入"]').trigger('keydown', { key: 'Enter', shiftKey: true })
    expect(multiline.emitted('submit')).toBeUndefined()
  })

  it('does not submit while an input method editor is composing text', async () => {
    const wrapper = mountComposer({ initialPrompt: '查询库存' })
    await wrapper.get('[aria-label="对话输入"]').trigger('keydown', { key: 'Enter', isComposing: true })
    expect(wrapper.emitted('submit')).toBeUndefined()
  })

  it('renders uploaded attachments in the upper-left before the prompt input', async () => {
    const wrapper = mountComposer({ initialPrompt: '帮我分析一下这个文件' })
    const fileInput = wrapper.get<HTMLInputElement>('input[type="file"]')
    const file = new File(['库存'], '库存计划.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    })
    Object.defineProperty(fileInput.element, 'files', { configurable: true, value: [file] })

    await fileInput.trigger('change')

    const surface = wrapper.get('.composer__surface').element
    const attachments = wrapper.get('[aria-label="已选择文件"]').element
    const input = wrapper.get('[aria-label="对话输入"]').element
    expect(surface.firstElementChild).toBe(attachments)
    expect(attachments.nextElementSibling).toBe(input)
    expect(wrapper.text()).toContain('库存计划.xlsx')
  })

  it('shows server-enforced permission context without unsupported selectors', () => {
    const wrapper = mountComposer()
    expect(wrapper.find('[aria-label="选择执行模式"]').exists()).toBe(false)
    expect(wrapper.find('[aria-label="选择数据权限范围"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('按企业身份和工作空间权限执行')

    const compact = mountComposer({ compact: true })
    expect(compact.find('[aria-label="选择执行模式"]').exists()).toBe(false)
    expect(compact.find('[aria-label="选择数据权限范围"]').exists()).toBe(false)
    expect(compact.text()).toContain('按企业权限执行')
  })

  it('shows the selected Skill as an @ reference without its version and can remove it', async () => {
    const wrapper = mountComposer({ selectedSkillName: '文档处理' })

    expect(wrapper.get('[aria-label="已选择 Skill"]').text()).toContain('@文档处理')
    expect(wrapper.text()).not.toContain('v1.0.0')

    await wrapper.get('[aria-label="移除已选择 Skill"]').trigger('click')
    expect(wrapper.emitted('clear-skill')).toEqual([[]])
  })

  it('shows the selected AI colleague inside the composer action row and can remove it', async () => {
    const wrapper = mountComposer({ selectedAgentName: '腾讯云 API 专家' })

    const selectedAgent = wrapper.get('[aria-label="已选择 AI 同事"]')
    expect(selectedAgent.text()).toContain('腾讯云 API 专家')
    expect(wrapper.get('.composer__leading-actions').element.contains(selectedAgent.element)).toBe(true)

    await wrapper.get('[aria-label="移除已选择 AI 同事"]').trigger('click')
    expect(wrapper.emitted('clear-agent')).toEqual([[]])
  })

  it('keeps prompt and attachments when files require an @Agent mention (TW-10)', async () => {
    const wrapper = mountComposer({
      initialPrompt: '看看这个文件',
      filesRequireMention: true,
      mentionOptions: [{ id: 'wam-1', name: '欠料追踪助手' }],
    })
    const fileInput = wrapper.get<HTMLInputElement>('input[type="file"]')
    const file = new File(['库存'], '库存计划.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    })
    Object.defineProperty(fileInput.element, 'files', { configurable: true, value: [file] })
    await fileInput.trigger('change')

    await wrapper.get('[aria-label="发送消息"]').trigger('click')

    expect(wrapper.emitted('submit')).toBeUndefined()
    expect(wrapper.get<HTMLTextAreaElement>('[aria-label="对话输入"]').element.value).toBe('看看这个文件')
    expect(wrapper.text()).toContain('库存计划.xlsx')
  })

  it('lists colleagues next to Agent members and submits the selected colleague (D38)', async () => {
    const wrapper = mountComposer({
      mentionOptions: [
        { id: 'wam-1', name: '库存助手', kind: 'agent' },
        { id: 'user:U2', name: '周航', kind: 'member' },
      ],
    })
    const input = wrapper.get<HTMLTextAreaElement>('[aria-label="对话输入"]')
    await input.setValue('@')
    await wrapper.vm.$nextTick()
    const panel = wrapper.get('[data-testid="mention-options"]')
    expect(panel.attributes('aria-label')).toBe('提及 Agent 或同事')
    const options = wrapper.findAll('.composer__mention-option')
    expect(options.map(option => option.get('.composer__mention-kind').text())).toEqual(['Agent', '同事'])

    await options[1]!.trigger('mousedown')
    expect(input.element.value).toBe('@周航 ')
    await input.setValue('@周航 @库存助手 看下排期')
    await wrapper.get('[aria-label="发送消息"]').trigger('click')
    expect(submitPayload(wrapper).mentions).toEqual(['user:U2', 'wam-1'])
  })

  it('only resolves @mentions at a token boundary, not inside words', async () => {
    const mentionOptions = [{ id: 'wam-1', name: '助手' }]
    const embedded = mountComposer({ mentionOptions })
    await embedded.get<HTMLTextAreaElement>('[aria-label="对话输入"]').setValue('发到 user@助手 邮箱')
    await embedded.get('[aria-label="发送消息"]').trigger('click')
    expect(submitPayload(embedded).mentions).toEqual([])

    const boundary = mountComposer({ mentionOptions })
    await boundary.get<HTMLTextAreaElement>('[aria-label="对话输入"]').setValue('请 @助手 查一下')
    await boundary.get('[aria-label="发送消息"]').trigger('click')
    expect(submitPayload(boundary).mentions).toEqual(['wam-1'])
  })

  it('resolves duplicate agent names deterministically to the first listed member', async () => {
    const wrapper = mountComposer({
      mentionOptions: [
        { id: 'wam-1', name: '助手' },
        { id: 'wam-2', name: '助手' },
      ],
    })
    await wrapper.get<HTMLTextAreaElement>('[aria-label="对话输入"]').setValue('@助手 汇总')
    await wrapper.get('[aria-label="发送消息"]').trigger('click')

    expect(submitPayload(wrapper).mentions).toEqual(['wam-1'])
  })

  it('does not let a duplicate-name mention selection drift after the token moves', async () => {
    const wrapper = mountComposer({
      mentionOptions: [
        { id: 'wam-1', name: '助手' },
        { id: 'wam-2', name: '助手' },
      ],
    })
    const input = wrapper.get<HTMLTextAreaElement>('[aria-label="对话输入"]')
    await input.setValue('@')
    await wrapper.vm.$nextTick()
    await wrapper.findAll('.composer__mention-option')[1]!.trigger('mousedown')
    expect(input.element.value).toBe('@助手 ')

    await input.setValue('前缀 @助手 汇总')
    await wrapper.get('[aria-label="发送消息"]').trigger('click')

    expect(submitPayload(wrapper).mentions).toEqual(['wam-1'])
  })

  it('keeps an explicitly selected duplicate mention at its recorded position', async () => {
    const wrapper = mountComposer({
      mentionOptions: [
        { id: 'wam-1', name: '助手' },
        { id: 'wam-2', name: '助手' },
      ],
    })
    const input = wrapper.get<HTMLTextAreaElement>('[aria-label="对话输入"]')
    await input.setValue('@')
    await wrapper.vm.$nextTick()
    await wrapper.findAll('.composer__mention-option')[1]!.trigger('mousedown')

    await input.setValue('@助手 汇总')
    await wrapper.get('[aria-label="发送消息"]').trigger('click')

    expect(submitPayload(wrapper).mentions).toEqual(['wam-2'])
  })

  it('drops a selected mention when its @ token is edited into a word', async () => {
    const wrapper = mountComposer({ mentionOptions: [{ id: 'wam-1', name: '助手' }] })
    const input = wrapper.get<HTMLTextAreaElement>('[aria-label="对话输入"]')
    await input.setValue('@')
    await wrapper.vm.$nextTick()
    await wrapper.get('.composer__mention-option').trigger('mousedown')
    expect(input.element.value).toBe('@助手 ')

    await input.setValue('发给 user@助手 邮箱')
    await wrapper.get('[aria-label="发送消息"]').trigger('click')

    expect(submitPayload(wrapper).mentions).toEqual([])
  })

  it('defaults to the personal workspace and never offers an unassigned conversation', () => {
    const wrapper = mountComposer({
      initialWorkspaceId: 'ws-personal-U00001',
      initialWorkspaceName: '我的空间',
      workspaces: [
        { id: 'ws-personal-U00001', name: '我的空间', type: 'personal' },
        { id: 'ws-supply', name: '供应链经营分析', type: 'team' },
      ],
    })

    expect(wrapper.text()).toContain('我的空间')
    expect(wrapper.text()).not.toContain('未加入工作空间')
  })

  it('keeps enhancement immediately left of send or stop in the trailing actions', async () => {
    stubEnhancementFetch({ ok: true })
    const ready = mountComposer({ promptEnhancementEnabled: true, initialPrompt: '分析库存' })
    await flushPromises()

    const trailing = ready.get('.composer__trailing-actions')
    const enhance = trailing.get('[aria-label="增强提问"]')
    const send = trailing.get('[aria-label="发送消息"]')
    expect(ready.get('.composer__leading-actions').find('[aria-label="增强提问"]').exists()).toBe(false)
    expect(enhance.element.nextElementSibling).toBe(send.element)
    expect(trailing.find('[aria-label="语音输入"]').exists()).toBe(true)
    expect(trailing.element.contains(enhance.element)).toBe(true)

    const running = mountComposer({ promptEnhancementEnabled: true, initialPrompt: '保留草稿', running: true })
    await flushPromises()
    const runningTrailing = running.get('.composer__trailing-actions')
    const runningEnhance = runningTrailing.get('[aria-label="增强提问"]')
    const stop = runningTrailing.get('[aria-label="停止本轮执行"]')
    expect(runningEnhance.element.nextElementSibling).toBe(stop.element)
  })

  it('keeps narrow pill actions conditional and enhancement next to the primary action', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('max-width'), addEventListener: () => undefined, removeEventListener: () => undefined }))
    stubEnhancementFetch({ ok: true })
    const wrapper = mountComposer({ compact: true, promptEnhancementEnabled: true, initialPrompt: '分析库存' })
    await flushPromises()

    expect(wrapper.classes()).toContain('composer--pill')
    expect(wrapper.find('[aria-label="展开对话输入"]').exists()).toBe(true)
    expect(wrapper.find('.composer__trailing-actions').exists()).toBe(true)

    await wrapper.get('[aria-label="展开对话输入"]').trigger('click')
    const trailing = wrapper.get('.composer__trailing-actions')
    const enhance = trailing.get('[aria-label="增强提问"]')
    const send = trailing.get('[aria-label="发送消息"]')
    expect(wrapper.classes()).not.toContain('composer--pill')
    expect(trailing.find('[aria-label="语音输入"]').exists()).toBe(false)
    expect(enhance.element.nextElementSibling).toBe(send.element)

    const running = mountComposer({ compact: true, promptEnhancementEnabled: true, initialPrompt: '保留草稿', running: true })
    await flushPromises()
    expect(running.classes()).not.toContain('composer--pill')
    const runningEnhance = running.get('.composer__trailing-actions [aria-label="增强提问"]')
    expect(runningEnhance.element.nextElementSibling).toBe(running.get('[aria-label="停止本轮执行"]').element)
  })

  it('keeps undo outside the enhancement and send pair', async () => {
    stubEnhancementFetch({ ok: true, text: '增强后的提问' })
    const wrapper = mountComposer({ promptEnhancementEnabled: true, initialPrompt: '帮我写周报' })
    await flushPromises()
    await wrapper.get('[aria-label="增强提问"]').trigger('click')
    await flushPromises()

    const undo = wrapper.get('.composer__undo-enhance')
    const leading = wrapper.get('.composer__leading-actions')
    const trailing = wrapper.get('.composer__trailing-actions')
    expect(leading.element.contains(undo.element)).toBe(true)
    expect(trailing.element.contains(undo.element)).toBe(false)
    expect(trailing.get('[aria-label="增强提问"]').element.nextElementSibling).toBe(trailing.get('[aria-label="发送消息"]').element)
  })

  it('applies a successful prompt enhancement and allows one undo', async () => {
    stubEnhancementFetch({ ok: true, text: '增强后的提问：请补充目标与交付格式' })
    const wrapper = mountComposer({ promptEnhancementEnabled: true, initialPrompt: '帮我写周报' })
    const input = wrapper.get<HTMLTextAreaElement>('[aria-label="对话输入"]')
    await flushPromises()
    await wrapper.get('[aria-label="增强提问"]').trigger('click')
    await flushPromises()

    expect(input.element.value).toBe('增强后的提问：请补充目标与交付格式')
    await wrapper.get('.composer__undo-enhance').trigger('click')
    expect(input.element.value).toBe('帮我写周报')
  })

  it('keeps the narrow-screen capsule open while an enhancement is running', async () => {
    // 手机窄屏：增强进行中（或录音、转写、有增强结果）时不能收起，否则按钮与结果被藏进一行胶囊。
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('max-width'), addEventListener: () => undefined, removeEventListener: () => undefined }))
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/speech-transcription/status')) return new Response(JSON.stringify({ data: { enabled: false, maxSeconds: 60, maxBytes: 1, supportedFormats: [] } }))
      if (url.endsWith('/prompt-enhancements') && init?.method === 'POST') return new Promise<Response>(() => undefined)
      return new Response('{}', { status: 404 })
    }))
    const wrapper = mountComposer({ compact: true, promptEnhancementEnabled: true, initialPrompt: '帮我写周报' })
    await flushPromises()
    await wrapper.get('[aria-label="展开对话输入"]').trigger('click')
    expect(wrapper.find('[aria-label="收起输入框"]').exists()).toBe(true)

    await wrapper.get('[aria-label="增强提问"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[aria-label="收起输入框"]').exists()).toBe(false)
    expect(wrapper.classes()).not.toContain('composer--pill')
  })

  it('leaves the draft unchanged when prompt enhancement fails', async () => {
    stubEnhancementFetch({ ok: false, status: 503, message: '增强服务不可用' })
    const wrapper = mountComposer({ promptEnhancementEnabled: true, initialPrompt: '帮我写周报' })
    const input = wrapper.get<HTMLTextAreaElement>('[aria-label="对话输入"]')
    await flushPromises()
    await wrapper.get('[aria-label="增强提问"]').trigger('click')
    await flushPromises()

    expect(input.element.value).toBe('帮我写周报')
    expect(wrapper.find('.composer__undo-enhance').exists()).toBe(false)
  })
})
