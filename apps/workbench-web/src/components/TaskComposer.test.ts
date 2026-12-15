import ElementPlus from 'element-plus'
import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import TaskComposer from '@/components/TaskComposer.vue'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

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

  it('shows server-enforced permission context without unsupported selectors or prototype leftovers', () => {
    const wrapper = mountComposer()
    expect(wrapper.find('[aria-label="选择执行模式"]').exists()).toBe(false)
    expect(wrapper.find('[aria-label="选择数据权限范围"]').exists()).toBe(false)
    expect(wrapper.find('[aria-label="语音输入"]').exists()).toBe(false)
    expect(wrapper.find('[aria-label="添加内容"]').exists()).toBe(false)
    expect(wrapper.get('[aria-label="对话输入"]').attributes('placeholder')).not.toContain('引用企业数据')
    expect(wrapper.text()).toContain('按企业身份和工作空间权限执行')
    expect(wrapper.text()).not.toContain('引用企业数据')
    expect(wrapper.text()).not.toContain('引用团队文件')

    const compact = mountComposer({ compact: true })
    expect(compact.find('[aria-label="选择执行模式"]').exists()).toBe(false)
    expect(compact.find('[aria-label="选择数据权限范围"]').exists()).toBe(false)
    expect(compact.find('[aria-label="语音输入"]').exists()).toBe(false)
    expect(compact.find('.composer__compact-trust').exists()).toBe(false)
    expect(compact.text()).not.toContain('按企业权限执行')
  })

  describe('narrow capsule text/voice mode', () => {
    const narrowScreen = () => vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    const store = new Map<string, string>()
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      clear: () => store.clear(),
    }
    const original = Object.getOwnPropertyDescriptor(window, 'localStorage')
    beforeEach(() => {
      store.clear()
      Object.defineProperty(window, 'localStorage', { value: storage, configurable: true })
    })
    afterEach(() => {
      if (original) Object.defineProperty(window, 'localStorage', original)
      else Reflect.deleteProperty(window, 'localStorage')
    })

    it('shows no mode toggle when voice is unavailable, or on wide screens', () => {
      narrowScreen()
      const unavailable = mountComposer({ compact: true })
      expect(unavailable.find('[aria-label="切换到语音输入"]').exists()).toBe(false)
      expect(unavailable.find('[aria-label="按住说话"]').exists()).toBe(false)
      vi.unstubAllGlobals()
      const wide = mountComposer({ compact: true, voiceAvailable: true })
      expect(wide.find('[aria-label="切换到语音输入"]').exists()).toBe(false)
    })

    it('defaults to text, switches to hold-to-talk and back, and remembers the choice', async () => {
      narrowScreen()
      const wrapper = mountComposer({ compact: true, voiceAvailable: true })
      expect(wrapper.classes()).toContain('composer--pill')
      expect(wrapper.find('[aria-label="展开对话输入"]').exists()).toBe(true)

      await wrapper.get('[aria-label="切换到语音输入"]').trigger('click')
      expect(wrapper.classes()).toContain('composer--voice')
      expect(wrapper.find('[aria-label="按住说话"]').exists()).toBe(true)
      expect(wrapper.find('[aria-label="展开对话输入"]').exists()).toBe(false)
      expect(wrapper.find('[aria-label="发送消息"]').exists()).toBe(false)
      expect(window.localStorage.getItem('dsh-work.composer.input-mode')).toBe('voice')

      const next = mountComposer({ compact: true, voiceAvailable: true })
      expect(next.find('[aria-label="按住说话"]').exists()).toBe(true)

      await wrapper.get('[aria-label="切换到文字输入"]').trigger('click')
      expect(wrapper.classes()).not.toContain('composer--voice')
      expect(wrapper.classes()).not.toContain('composer--pill')
      expect(wrapper.find('[aria-label="对话输入"]').exists()).toBe(true)
      expect(window.localStorage.getItem('dsh-work.composer.input-mode')).toBe('text')
    })

    it('falls back to the stop control while running and keeps the voice choice for later', async () => {
      narrowScreen()
      window.localStorage.setItem('dsh-work.composer.input-mode', 'voice')
      const wrapper = mountComposer({ compact: true, voiceAvailable: true, running: true })
      expect(wrapper.find('[aria-label="按住说话"]').exists()).toBe(false)
      expect(wrapper.find('[aria-label="切换到文字输入"]').exists()).toBe(false)
      expect(wrapper.find('[aria-label="停止本轮执行"]').exists()).toBe(true)
      await wrapper.setProps({ running: false })
      expect(wrapper.find('[aria-label="按住说话"]').exists()).toBe(true)
    })

    it('text mode keeps the #212 capsule: expand, type, send', async () => {
      narrowScreen()
      const wrapper = mountComposer({ compact: true, voiceAvailable: true })
      await wrapper.get('[aria-label="展开对话输入"]').trigger('click')
      await wrapper.get('[aria-label="对话输入"]').setValue('查一下上周订单')
      expect(wrapper.find('[aria-label="切换到语音输入"]').exists()).toBe(true)
      await wrapper.get('[aria-label="发送消息"]').trigger('click')
      expect(submitPayload(wrapper).prompt).toBe('查一下上周订单')
    })

    it('voice mode keeps files and the upload button; switching back shows the kept draft', async () => {
      narrowScreen()
      window.localStorage.setItem('dsh-work.composer.input-mode', 'voice')
      const wrapper = mountComposer({ compact: true, voiceAvailable: true, initialPrompt: '草稿' })
      expect(wrapper.find('[aria-label="上传本地文件"]').exists()).toBe(true)
      const input = wrapper.get<HTMLInputElement>('input[type="file"]')
      Object.defineProperty(input.element, 'files', { value: [new File(['a'], '库存.xlsx')] })
      await input.trigger('change')
      expect(wrapper.text()).toContain('库存.xlsx')
      expect(wrapper.classes()).toContain('composer--voice')
      expect(wrapper.find('[aria-label="发送消息"]').exists()).toBe(false)
      await wrapper.get('[aria-label="切换到文字输入"]').trigger('click')
      expect(wrapper.classes()).not.toContain('composer--voice')
      expect(wrapper.find('[aria-label="发送消息"]').attributes('disabled')).toBeUndefined()
      expect(wrapper.get<HTMLTextAreaElement>('[aria-label="对话输入"]').element.value).toBe('草稿')
    })

    it('voice mode still shows why sending is blocked and the selected AI colleague', () => {
      narrowScreen()
      window.localStorage.setItem('dsh-work.composer.input-mode', 'voice')
      const wrapper = mountComposer({ compact: true, voiceAvailable: true, blockedReason: '请先选择 Agent', selectedAgentName: '规划助手' })
      expect(wrapper.classes()).toContain('composer--voice')
      expect(wrapper.find('.composer__voice-context').text()).toContain('请先选择 Agent')
      expect(wrapper.find('.composer__voice-context').text()).toContain('规划助手')
      expect(wrapper.findAll('[data-testid="composer-blocked"]')).toHaveLength(1)
      expect(wrapper.findAll('[aria-label="已选择 AI 同事"]')).toHaveLength(1)
    })

    it('a draft filled in by the page switches to text for now, without changing the remembered choice', async () => {
      narrowScreen()
      window.localStorage.setItem('dsh-work.composer.input-mode', 'voice')
      const wrapper = mountComposer({ compact: true, voiceAvailable: true })
      ;(wrapper.vm as unknown as { setDraft: (text: string) => void }).setDraft('@规划助手 拆解项目')
      await wrapper.vm.$nextTick()
      expect(wrapper.classes()).not.toContain('composer--voice')
      expect(wrapper.find('[aria-label="发送消息"]').attributes('disabled')).toBeUndefined()
      expect(wrapper.find('[aria-label="切换到语音输入"]').exists()).toBe(true)
      expect(window.localStorage.getItem('dsh-work.composer.input-mode')).toBe('voice')
      await wrapper.get('[aria-label="发送消息"]').trigger('click')
      submitPayload(wrapper).confirm()
      await wrapper.vm.$nextTick()
      expect(wrapper.classes()).toContain('composer--voice')
    })

    it('the toggle during a text-for-now draft goes to voice, not to text', async () => {
      narrowScreen()
      window.localStorage.setItem('dsh-work.composer.input-mode', 'voice')
      const wrapper = mountComposer({ compact: true, voiceAvailable: true })
      ;(wrapper.vm as unknown as { setDraft: (text: string) => void }).setDraft('预填')
      await wrapper.vm.$nextTick()
      await wrapper.get('[aria-label="切换到语音输入"]').trigger('click')
      expect(wrapper.classes()).toContain('composer--voice')
    })

    it('without voice the collapsed pill keeps the #212 trailing area hidden', () => {
      narrowScreen()
      const off = mountComposer({ compact: true })
      expect(off.get('.composer__trailing-actions').classes()).not.toContain('composer__trailing-actions--switch')
      const on = mountComposer({ compact: true, voiceAvailable: true })
      expect(on.get('.composer__trailing-actions').classes()).toContain('composer__trailing-actions--switch')
    })
  })

  it('triggers local file upload directly from the + button and expands when a file is chosen in pill mode', async () => {
    vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    const wrapper = mountComposer({ compact: true })
    expect(wrapper.classes()).toContain('composer--pill')

    const uploadButton = wrapper.get('button[aria-label="上传本地文件"]')
    const fileInput = wrapper.get<HTMLInputElement>('input[type="file"]')
    const clickSpy = vi.spyOn(fileInput.element, 'click').mockImplementation(() => undefined)
    await uploadButton.trigger('click')
    expect(clickSpy).toHaveBeenCalledTimes(1)

    const file = new File(['库存'], '库存计划.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    })
    Object.defineProperty(fileInput.element, 'files', { configurable: true, value: [file] })
    await fileInput.trigger('change')

    expect(wrapper.classes()).not.toContain('composer--pill')
    expect(wrapper.text()).toContain('库存计划.xlsx')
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
})
