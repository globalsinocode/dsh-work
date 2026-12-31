import ElementPlus, { ElMessage } from 'element-plus'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toRaw, type Ref } from 'vue'

import TaskComposer from '@/components/TaskComposer.vue'
import * as predictions from '@/utils/promptPrediction'

// 语音能力与语音会话由各自的测试覆盖（useVoiceInput.test.ts）；这里只验证输入框如何使用它们。
interface FakeVoice {
  state: Ref<string>
  press: ReturnType<typeof vi.fn>
  connect: ReturnType<typeof vi.fn>
  release: ReturnType<typeof vi.fn>
  cancel: ReturnType<typeof vi.fn>
  held: number
  options: { onResult: (result: { text: string; complete: boolean }) => void }
}
const voiceHarness = vi.hoisted(() => ({ available: null as unknown as Ref<boolean>, voice: null as unknown as FakeVoice }))

vi.mock('@/composables/useSpeechConfig', async () => {
  const { computed, ref } = await import('vue')
  voiceHarness.available = ref(false)
  return {
    useSpeechConfig: () => ({
      available: computed(() => voiceHarness.available.value),
      maxDurationSeconds: computed(() => 60),
      refresh: () => Promise.resolve(),
    }),
  }
})

vi.mock('@/composables/useVoiceInput', async () => {
  const { computed, ref } = await import('vue')
  const { vi: mocker } = await import('vitest')
  return {
    useVoiceInput: (options: FakeVoice['options']) => {
      const state = ref('idle')
      const voice = {
        state,
        active: computed(() => state.value !== 'idle' && state.value !== 'requesting_mic'),
        committedText: ref(''),
        partialText: ref(''),
        elapsedMs: ref(0),
        held: 0,
        heldMs: () => voice.held,
        prepare: mocker.fn(async () => undefined),
        press: mocker.fn(() => { state.value = 'capturing'; return true }),
        connect: mocker.fn(() => { state.value = 'connecting' }),
        release: mocker.fn(() => { state.value = 'finalizing' }),
        cancel: mocker.fn(() => { state.value = 'idle' }),
        options,
      }
      voiceHarness.voice = voice as unknown as FakeVoice
      return voice
    },
  }
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  voiceHarness.available.value = false
})

function mountComposer(props: Record<string, unknown> = {}) {
  const { voiceAvailable, ...rest } = props
  if (voiceAvailable) voiceHarness.available.value = true
  return mount(TaskComposer, {
    props: rest,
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

  it('clears only what was sent, keeping text and files added while sending', async () => {
    const wrapper = mountComposer({ initialPrompt: '分析库存' })
    const addFile = async (name: string) => {
      const input = wrapper.get('input[type="file"]')
      Object.defineProperty(input.element, 'files', { configurable: true, value: [new File(['x'], name)] })
      await input.trigger('change')
    }
    await addFile('已发送.csv')
    await wrapper.get('[aria-label="发送消息"]').trigger('click')
    await wrapper.get('textarea').setValue('分析库存 再看看华东')
    await addFile('新加.csv')
    submitPayload(wrapper).confirm()
    await wrapper.vm.$nextTick()
    expect(wrapper.get('textarea').element.value).toBe('再看看华东')
    expect(wrapper.text()).toContain('新加.csv')
    expect(wrapper.text()).not.toContain('已发送.csv')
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

  it('stoppable: offers stop only while there is nothing to send, and never blocks sending', async () => {
    const wrapper = mountComposer({ stoppable: true })
    const input = wrapper.get('textarea')
    // 空内容按回车不会停止。
    await input.trigger('keydown', { key: 'Enter' })
    expect(wrapper.emitted('stop')).toBeUndefined()
    await wrapper.get('[aria-label="停止本轮执行"]').trigger('click')
    expect(wrapper.emitted('stop')).toEqual([[]])

    await input.setValue('补充一句')
    expect(wrapper.find('[aria-label="停止本轮执行"]').exists()).toBe(false)
    // 正在停止时也能发送，发送按钮不显示停止的加载状态。
    await wrapper.setProps({ stopping: true })
    const send = wrapper.get('[aria-label="发送消息"]')
    expect(send.attributes('disabled')).toBeUndefined()
    expect(send.find('.is-loading').exists()).toBe(false)
    await send.trigger('click')
    expect(submitPayload(wrapper).prompt).toBe('补充一句')
    expect(wrapper.emitted('stop')).toHaveLength(1)
  })

  it('stoppable: keeps the send control while submitting or with files waiting to be sent', async () => {
    const wrapper = mountComposer({ stoppable: true, submitting: true })
    expect(wrapper.find('[aria-label="停止本轮执行"]').exists()).toBe(false)
    await wrapper.setProps({ submitting: false, reservedFileCount: 1 })
    expect(wrapper.find('[aria-label="停止本轮执行"]').exists()).toBe(false)
    await wrapper.setProps({ reservedFileCount: 0 })
    expect(wrapper.find('[aria-label="停止本轮执行"]').exists()).toBe(true)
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
    expect(attachments.nextElementSibling?.contains(input)).toBe(true)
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

    it('stoppable: keeps hold-to-talk and offers stop beside it, except while recording', async () => {
      narrowScreen()
      window.localStorage.setItem('dsh-work.composer.input-mode', 'voice')
      const wrapper = mountComposer({ compact: true, voiceAvailable: true, stoppable: true })
      expect(wrapper.find('[aria-label="按住说话"]').exists()).toBe(true)
      await wrapper.get('[aria-label="停止本轮执行"]').trigger('click')
      expect(wrapper.emitted('stop')).toEqual([[]])
      voiceHarness.voice.state.value = 'capturing'
      await wrapper.vm.$nextTick()
      expect(wrapper.find('[aria-label="停止本轮执行"]').exists()).toBe(false)
      expect(wrapper.find('[aria-label="发送消息"]').exists()).toBe(false)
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
      const wrapper = mountComposer({ compact: true, voiceAvailable: true, blockedReason: '请先选择 Agent', selectedAgentName: '群助手' })
      expect(wrapper.classes()).toContain('composer--voice')
      expect(wrapper.find('.composer__voice-context').text()).toContain('请先选择 Agent')
      expect(wrapper.find('.composer__voice-context').text()).toContain('群助手')
      expect(wrapper.findAll('[data-testid="composer-blocked"]')).toHaveLength(1)
      expect(wrapper.findAll('[aria-label="已选择 AI 同事"]')).toHaveLength(1)
    })

    it('a draft filled in by the page switches to text for now, without changing the remembered choice', async () => {
      narrowScreen()
      window.localStorage.setItem('dsh-work.composer.input-mode', 'voice')
      const wrapper = mountComposer({ compact: true, voiceAvailable: true })
      ;(wrapper.vm as unknown as { setDraft: (text: string) => void }).setDraft('@群助手 拆解项目')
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

  it('offers 从我的文件选择 from the + menu in single chats and counts referenced files toward the 5-file limit', async () => {
    const warning = vi.spyOn(ElMessage, 'warning').mockImplementation(() => ({ close: vi.fn() }) as never)
    const wrapper = mountComposer({ compact: true, canPickMyFiles: true, reservedFileCount: 4 })
    expect(wrapper.find('button[aria-label="上传本地文件"]').exists()).toBe(false)
    const dropdown = wrapper.getComponent({ name: 'ElDropdown' })

    const fileInput = wrapper.get<HTMLInputElement>('input[type="file"]')
    const clickSpy = vi.spyOn(fileInput.element, 'click').mockImplementation(() => undefined)
    dropdown.vm.$emit('command', 'local')
    expect(clickSpy).toHaveBeenCalledTimes(1)

    const files = ['一.pdf', '二.pdf'].map(name => new File(['x'], name, { type: 'application/pdf' }))
    Object.defineProperty(fileInput.element, 'files', { configurable: true, value: files })
    await fileInput.trigger('change')
    expect(wrapper.text()).toContain('一.pdf')
    expect(wrapper.text()).not.toContain('二.pdf')
    expect(warning).toHaveBeenCalledWith('每次对话最多添加 5 个文件')

    dropdown.vm.$emit('command', 'mine')
    expect(wrapper.emitted('pick-my-files')).toEqual([[1]])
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

  describe('一条消息只交给一个 Agent（GC-S1）', () => {
    const hint = '单条消息只能交给一位 AI 同事'
    const mentionOptions = [
      { id: 'wam-1', name: '采购助手', kind: 'agent' },
      { id: 'wam-2', name: '采购助手二号', kind: 'agent' },
      { id: 'wam-3', name: 'Bot', kind: 'agent' },
      { id: 'user:U2', name: '周航', kind: 'member' },
      { id: 'user:U3', name: '林岚', kind: 'member' },
    ]
    const mountGroup = () => {
      const wrapper = mountComposer({ mentionOptions })
      const input = wrapper.get<HTMLTextAreaElement>('[aria-label="对话输入"]')
      return {
        wrapper,
        input,
        /** 输入后光标在末尾；菜单在下一次更新时重算。 */
        type: async (text: string) => { await input.setValue(text); await wrapper.vm.$nextTick() },
        names: (selector: string) => wrapper.findAll(`${selector} .composer__mention-name`).map(item => item.text()),
        send: () => wrapper.get('[aria-label="发送消息"]'),
        alert: () => wrapper.find('[data-testid="composer-mention-hint"]'),
      }
    }
    const selectable = '.composer__mention-option:not([aria-disabled])'
    const blocked = '.composer__mention-option[aria-disabled="true"]'

    it('菜单：已有一个 Agent 时同事照常可选，其他 Agent 排在最后并置灰，上方提示一次；删掉已有的 @ 后恢复', async () => {
      const { wrapper, input, type, names } = mountGroup()
      await type('@采购助手 @')
      expect(names(selectable)).toEqual(['采购助手', '周航', '林岚'])
      expect(names(blocked)).toEqual(['采购助手二号', 'Bot'])
      const menu = wrapper.get('[data-testid="mention-options"]')
      expect(menu.text().split(hint)).toHaveLength(2)
      expect(menu.text().indexOf('林岚')).toBeLessThan(menu.text().indexOf(hint))
      expect(menu.text().indexOf(hint)).toBeLessThan(menu.text().indexOf('采购助手二号'))

      await wrapper.get(blocked).trigger('mousedown')
      expect(input.element.value).toBe('@采购助手 @')

      await type('@')
      expect(wrapper.find(blocked).exists()).toBe(false)
      expect(menu.text()).not.toContain(hint)
      // 只 @ 了同事时不限制 Agent。
      await type('@周航 @')
      expect(wrapper.find(blocked).exists()).toBe(false)
    })

    it('菜单：正在补全的那个 @ 不算已有的 Agent，可以换成另一个', async () => {
      const { wrapper, type, names } = mountGroup()
      await type('@采购助手')
      expect(names(selectable)).toEqual(['采购助手', '采购助手二号'])
      expect(wrapper.find(blocked).exists()).toBe(false)
    })

    it('用鼠标选中后菜单关闭', async () => {
      const { wrapper, input, type } = mountGroup()
      await type('@')
      await wrapper.get(selectable).trigger('mousedown')
      expect(input.element.value).toBe('@采购助手 ')
      expect(wrapper.find('[data-testid="mention-options"]').exists()).toBe(false)
    })

    it('键盘：方向键只在可选项里循环；只剩置灰项时 Enter、Tab 不选中也不发送', async () => {
      const { wrapper, input, type } = mountGroup()
      const active = () => wrapper.get('.composer__mention-option--active').text()
      await type('@采购助手 @')
      await input.trigger('keydown', { key: 'ArrowUp' })
      expect(active()).toContain('林岚')
      await input.trigger('keydown', { key: 'ArrowDown' })
      expect(active()).toContain('采购助手')

      await type('@采购助手 @Bo')
      expect(wrapper.findAll(selectable)).toHaveLength(0)
      expect(wrapper.findAll(blocked)).toHaveLength(1)
      expect(wrapper.text()).not.toContain('没有匹配')
      for (const key of ['ArrowDown', 'ArrowUp', 'Enter', 'Tab']) await input.trigger('keydown', { key })
      expect(input.element.value).toBe('@采购助手 @Bo')
      expect(wrapper.emitted('submit')).toBeUndefined()

      // Esc 关掉菜单后不再拦截，松开按键也不会重新打开。
      await input.trigger('keydown', { key: 'Escape' })
      await input.trigger('keyup', { key: 'Escape' })
      await wrapper.vm.$nextTick()
      expect(wrapper.find('[data-testid="mention-options"]').exists()).toBe(false)
      await input.trigger('keydown', { key: 'Enter' })
      expect(submitPayload(wrapper).mentions).toEqual(['wam-1'])
    })

    it.each([
      ['粘贴两个', '@采购助手 @Bot 看下排期'],
      ['顿号分隔', '@采购助手、@Bot 看下排期'],
      ['紧挨着', '@采购助手@Bot 看下排期'],
      ['英文名后紧挨着', '@Bot@采购助手 看下排期'],
      ['中间有字', '@采购助手和@Bot看下排期'],
      ['名称前缀相同', '@采购助手 @采购助手二号 看下排期'],
      ['夹着同事', '@采购助手 @周航 @Bot 看下排期'],
      ['大小写与名称不同', '@采购助手 @bot 看下排期'],
    ])('%s：输入框上方提示并禁止发送，删到只剩一个后恢复', async (_label, text) => {
      const { wrapper, input, type, send, alert } = mountGroup()
      await type(text)
      expect(alert().text()).toBe(hint)
      expect(alert().attributes('role')).toBe('alert')
      expect(send().attributes('disabled')).toBeDefined()
      await input.trigger('keydown', { key: 'Enter' })
      expect(wrapper.emitted('submit')).toBeUndefined()

      await type('@采购助手 看下排期')
      expect(alert().exists()).toBe(false)
      await send().trigger('click')
      expect(submitPayload(wrapper).mentions).toEqual(['wam-1'])
    })

    it('手打：第二个名称打完整时出现提示，打到一半不出现', async () => {
      const { type, alert, send } = mountGroup()
      await type('@采购助手 @Bo')
      expect(alert().exists()).toBe(false)
      await type('@采购助手 @Bot')
      expect(alert().text()).toBe(hint)
      expect(send().attributes('disabled')).toBeDefined()
    })

    it.each([
      ['同一个 Agent 写两次', '@采购助手 先看库存，@采购助手 再看排期', ['wam-1']],
      ['较长的名称不算成两个', '@采购助手二号 看下排期', ['wam-2']],
      ['一个 Agent 加多位同事', '@采购助手 @周航 @林岚 看下排期', ['wam-1', 'user:U2', 'user:U3']],
      ['Agent 紧挨着同事', '@采购助手@周航 看下排期', ['wam-1', 'user:U2']],
      ['邮箱里的 @ 不算', '@采购助手 发到 user@Bot 邮箱', ['wam-1']],
      ['邮箱后紧跟的 @ 不算', '@采购助手 发到 user@Bot@采购助手二号', ['wam-1']],
      ['以 Agent 名开头的另一个英文词不算', '@采购助手 看下 @Bottle 的口径', ['wam-1']],
      ['大小写与名称不同', '@bot 看下排期', ['wam-3']],
      ['英文名紧挨着同事', '@Bot@周航 看下排期', ['wam-3', 'user:U2']],
      ['写在括号里', '这个找对接人（@周航）确认', ['user:U2']],
      ['写在引号里', '请“@周航”和"@林岚"确认', ['user:U2', 'user:U3']],
      ['用斜杠、加号分开', '@周航/@林岚+@采购助手~看下', ['user:U2', 'user:U3', 'wam-1']],
      ['后面是句点、省略号', 'Thanks @林岚. @周航…', ['user:U3', 'user:U2']],
      ['后面是表情', '收到@周航👍', ['user:U2']],
    ])('%s可以发送', async (_label, text, mentions) => {
      const { wrapper, type, alert, send } = mountGroup()
      await type(text)
      expect(alert().exists()).toBe(false)
      await send().trigger('click')
      expect(submitPayload(wrapper).mentions).toEqual(mentions)
    })

    it.each([
      ['Agent 后漏空格', '@采购助手看下排期', '在“@采购助手”后加一个空格', '@采购助手 看下排期', ['wam-1']],
      ['同事后漏空格', '麻烦@周航看下', '在“@周航”后加一个空格', '麻烦@周航 看下', ['user:U2']],
      ['前一个写对、后一个漏了', '@采购助手 请@林岚确认', '在“@林岚”后加一个空格', '@采购助手 请@林岚 确认', ['wam-1', 'user:U3']],
      ['连字符后还有文字', '@采购助手-二期看下', '在“@采购助手”后加一个空格', '@采购助手 -二期看下', ['wam-1']],
      ['英文名后接版本号', '@Bot.v2 看下', '在“@Bot”后加一个空格', '@Bot v2 看下', ['wam-3']],
      ['按较长的名称提示', '@采购助手二号看下', '在“@采购助手二号”后加一个空格', '@采购助手二号 看下', ['wam-2']],
    ])('%s：提示并禁止发送，补上空格后恢复', async (_label, wrong, message, fixed, mentions) => {
      const { wrapper, input, type, alert, send } = mountGroup()
      await type(wrong)
      expect(alert().text()).toBe(message)
      expect(wrapper.find('[data-testid="mention-options"]').exists()).toBe(false)
      expect(wrapper.text()).not.toContain('没有匹配')
      expect(send().attributes('disabled')).toBeDefined()
      await input.trigger('keydown', { key: 'Enter' })
      expect(wrapper.emitted('submit')).toBeUndefined()
      await type(fixed)
      expect(alert().exists()).toBe(false)
      await send().trigger('click')
      expect(submitPayload(wrapper).mentions).toEqual(mentions)
    })

    it('名称带括号：手打或从菜单选了较短的名称后又改成较长的，都算较长的那个', async () => {
      const wrapper = mountComposer({ mentionOptions: [{ id: 'wam-1', name: '采购助手', kind: 'agent' }, { id: 'wam-2', name: '采购助手（华东）', kind: 'agent' }] })
      const input = wrapper.get<HTMLTextAreaElement>('[aria-label="对话输入"]')
      await input.setValue('@')
      await wrapper.vm.$nextTick()
      await wrapper.findAll('.composer__mention-option')[0]!.trigger('mousedown')
      expect(input.element.value).toBe('@采购助手 ')
      await input.setValue('@采购助手（华东） 看下排期')
      expect(wrapper.find('[data-testid="composer-mention-hint"]').exists()).toBe(false)
      await wrapper.get('[aria-label="发送消息"]').trigger('click')
      expect(submitPayload(wrapper).mentions).toEqual(['wam-2'])
    })

    it('漏空格：同时 @ 了两个 Agent 时只提示后者；菜单还有候选时不提示', async () => {
      const { type, alert } = mountGroup()
      await type('@采购助手和@Bot看下排期')
      expect(alert().text()).toBe(hint)
      await type('@采购助手看下 @周')
      expect(alert().exists()).toBe(false)
    })

    it('回复自动写的 @：重名时交给被回复的那一个，员工接着写的内容与已选的提及不受影响', async () => {
      const wrapper = mountComposer({ mentionOptions: [{ id: 'user:U2', name: '周航', kind: 'member' }, { id: 'user:U9', name: '周航', kind: 'member' }, { id: 'wam-1', name: '采购助手', kind: 'agent' }] })
      const input = wrapper.get<HTMLTextAreaElement>('[aria-label="对话输入"]')
      const composer = wrapper.vm as unknown as { setAutoMention: (option?: { id: string; name: string }) => void; mentionedAgentId?: string }
      await input.setValue('请确认')
      composer.setAutoMention({ id: 'user:U9', name: '周航' })
      await wrapper.vm.$nextTick()
      expect(input.element.value).toBe('@周航 请确认')
      composer.setAutoMention({ id: 'wam-1', name: '采购助手' })
      await wrapper.vm.$nextTick()
      expect(input.element.value).toBe('@采购助手 请确认')
      expect(composer.mentionedAgentId).toBe('wam-1')
      composer.setAutoMention({ id: 'user:U9', name: '周航' })
      await wrapper.vm.$nextTick()
      await wrapper.get('[aria-label="发送消息"]').trigger('click')
      expect(submitPayload(wrapper).mentions).toEqual(['user:U9'])
    })

    it('回复自动写的 @：正文已 @ 同一个对象时不重复写；员工改过开头后取消引用不再改动', async () => {
      const { wrapper, input, type } = mountGroup()
      const composer = wrapper.vm as unknown as { setAutoMention: (option?: { id: string; name: string }) => void }
      await type('请 @周航 确认')
      composer.setAutoMention({ id: 'user:U2', name: '周航' })
      await wrapper.vm.$nextTick()
      expect(input.element.value).toBe('请 @周航 确认')
      composer.setAutoMention({ id: 'wam-1', name: '采购助手' })
      await wrapper.vm.$nextTick()
      await type('你好 @采购助手 请 @周航 确认')
      composer.setAutoMention(undefined)
      await wrapper.vm.$nextTick()
      expect(input.element.value).toBe('你好 @采购助手 请 @周航 确认')
    })

    it('重名的 Agent：菜单选过一个后又手打同名，按两个处理，不悄悄换成另一个', async () => {
      const wrapper = mountComposer({ mentionOptions: [{ id: 'wam-1', name: '助手' }, { id: 'wam-2', name: '助手' }] })
      const input = wrapper.get<HTMLTextAreaElement>('[aria-label="对话输入"]')
      await input.setValue('@')
      await wrapper.vm.$nextTick()
      await wrapper.findAll(selectable)[1]!.trigger('mousedown')
      await input.setValue('@助手 汇总，@助手 再看')
      expect(wrapper.find('[data-testid="composer-mention-hint"]').exists()).toBe(true)
    })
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

  it('enhances only the body, keeps recipients and files, and sends edited text only on confirmation', async () => {
    stubEnhancementFetch({ ok: true, text: '@其他助手 请列出缺货项' })
    const wrapper = mountComposer({
      promptEnhancementEnabled: true, filesRequireMention: true,
      initialPrompt: '@周航 @库存助手 查库存',
      mentionOptions: [
        { id: 'user:U2', name: '周航', kind: 'member' },
        { id: 'agent1', name: '库存助手' },
        { id: 'agent2', name: '其他助手' },
      ],
    })
    const file = new File(['test'], '库存.xlsx')
    const upload = wrapper.get<HTMLInputElement>('input[type="file"]')
    Object.defineProperty(upload.element, 'files', { value: [file] })
    await upload.trigger('change')
    await wrapper.get('[aria-label="增强提问"]').trigger('click')
    await flushPromises()
    const request = vi.mocked(fetch).mock.calls[0]![1]!
    expect(JSON.parse(String(request.body))).toEqual({ draft: '查库存', requestId: expect.any(String) })
    const input = wrapper.get<HTMLTextAreaElement>('[aria-label="对话输入"]')
    expect(input.element.value).toBe('@周航 @库存助手 请列出缺货项')
    expect(wrapper.emitted('submit')).toBeUndefined()
    await input.setValue(input.element.value + '，按仓库分组')
    await wrapper.get('[aria-label="发送消息"]').trigger('click')
    expect(wrapper.emitted('submit')).toHaveLength(1)
    expect(submitPayload(wrapper)).toMatchObject({
      prompt: '@周航 @库存助手 请列出缺货项，按仓库分组', mentions: ['user:U2', 'agent1'],
    })
    expect(toRaw(submitPayload(wrapper).files[0])).toBe(file)
  })

  it.each([true, false])('preserves the selected same-name member when moved to the front (undo=%s)', async undo => {
    stubEnhancementFetch({ ok: true, text: '请汇总本周库存' })
    const wrapper = mountComposer({
      promptEnhancementEnabled: true,
      mentionOptions: [{ id: 'first', name: '助手' }, { id: 'second', name: '助手' }],
    })
    const input = wrapper.get<HTMLTextAreaElement>('[aria-label="对话输入"]')
    await input.setValue('请 @')
    await wrapper.vm.$nextTick()
    await wrapper.findAll('.composer__mention-option')[1]!.trigger('mousedown')
    await input.setValue('请 @助手 汇总')
    await wrapper.get('[aria-label="增强提问"]').trigger('click')
    await flushPromises()
    expect(input.element.value).toBe('@助手 请汇总本周库存')
    if (undo) {
      await wrapper.get('.composer__undo-enhance').trigger('click')
      expect(input.element.value).toBe('请 @助手 汇总')
    }
    await wrapper.get('[aria-label="发送消息"]').trigger('click')
    expect(submitPayload(wrapper).mentions).toEqual(['second'])
  })

  it('keeps the latest recipients on explicit apply after an edit and clears stale results on send', async () => {
    stubEnhancementFetch({ ok: true, text: '详细列出库存' })
    const wrapper = mountComposer({
      promptEnhancementEnabled: true, initialPrompt: '@甲 查库存',
      mentionOptions: [{ id: 'a', name: '甲' }, { id: 'b', name: '乙' }],
    })
    const input = wrapper.get<HTMLTextAreaElement>('[aria-label="对话输入"]')
    const enhance = wrapper.get('[aria-label="增强提问"]')
    await enhance.trigger('click')
    await input.setValue('@乙 改一下范围')
    await flushPromises()
    expect(input.element.value).toBe('@乙 改一下范围')
    await wrapper.get('.composer__enhance-result button').trigger('click')
    expect(input.element.value).toBe('@乙 详细列出库存')
    expect(wrapper.emitted('submit')).toBeUndefined()
    await enhance.trigger('click')
    await input.setValue('@乙 自己编辑')
    await flushPromises()
    await wrapper.get('[aria-label="发送消息"]').trigger('click')
    submitPayload(wrapper).confirm()
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.composer__enhance-result').exists()).toBe(false)
    expect(submitPayload(wrapper).mentions).toEqual(['b'])
  })

  it('does not enhance mentions alone or turn an email address into a recipient', async () => {
    stubEnhancementFetch({ ok: true, text: '联系 a@example.com' })
    const wrapper = mountComposer({
      promptEnhancementEnabled: true, initialPrompt: '@助手',
      mentionOptions: [{ id: 'a', name: '助手' }, { id: 'b', name: 'example.com' }],
    })
    const enhance = wrapper.get('[aria-label="增强提问"]')
    await enhance.trigger('click')
    expect(fetch).not.toHaveBeenCalled()
    await wrapper.get('[aria-label="对话输入"]').setValue('请联系 a@example.com')
    await enhance.trigger('click')
    await flushPromises()
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0]![1]!.body)).draft).toBe('请联系 a@example.com')
    await wrapper.get('[aria-label="发送消息"]').trigger('click')
    expect(submitPayload(wrapper).mentions).toEqual([])
  })

  it('keeps the narrow-screen capsule open while an enhancement is running', async () => {
    // 手机窄屏：增强进行中（或有增强结果）时不能收起，否则按钮与结果被藏进一行胶囊。
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('max-width'), addEventListener: () => undefined, removeEventListener: () => undefined }))
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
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

  describe('voice input', () => {
    const narrowScreen = () => vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }))

    it('desktop: the microphone sits beside send only when voice is available and nothing is running', async () => {
      expect(mountComposer().find('[aria-label="语音输入"]').exists()).toBe(false)
      const wrapper = mountComposer({ voiceAvailable: true })
      expect(wrapper.find('[aria-label="语音输入"]').exists()).toBe(true)
      await wrapper.setProps({ running: true })
      expect(wrapper.find('[aria-label="语音输入"]').exists()).toBe(false)
    })

    it('desktop: click starts and connects at once; a second click after 500 ms finishes, before 500 ms cancels', async () => {
      const wrapper = mountComposer({ voiceAvailable: true })
      await wrapper.get('[aria-label="语音输入"]').trigger('click')
      const voice = voiceHarness.voice
      expect(voice.press).toHaveBeenCalledTimes(1)
      expect(voice.connect).toHaveBeenCalledTimes(1)
      expect(wrapper.find('[data-testid="voice-overlay"]').exists()).toBe(true)
      voice.held = 300
      await wrapper.get('[aria-label="结束语音输入"]').trigger('click')
      expect(voice.cancel).toHaveBeenCalledTimes(1)
      expect(voice.release).not.toHaveBeenCalled()

      await wrapper.get('[aria-label="语音输入"]').trigger('click')
      voice.held = 1_200
      await wrapper.get('[aria-label="结束语音输入"]').trigger('click')
      expect(voice.release).toHaveBeenCalledTimes(1)
    })

    it('desktop: Esc cancels a recording', async () => {
      const wrapper = mountComposer({ voiceAvailable: true })
      await wrapper.get('[aria-label="语音输入"]').trigger('click')
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
      expect(voiceHarness.voice.cancel).toHaveBeenCalledTimes(1)
      wrapper.unmount()
    })

    it('a run starting mid-recording cancels it', async () => {
      const wrapper = mountComposer({ voiceAvailable: true })
      await wrapper.get('[aria-label="语音输入"]').trigger('click')
      await wrapper.setProps({ running: true })
      expect(voiceHarness.voice.cancel).toHaveBeenCalledTimes(1)
    })

    it('text typed during a desktop recording is kept: the result is appended, not sent over it', async () => {
      vi.spyOn(ElMessage, 'success').mockImplementation(() => ({ close: vi.fn() }) as never)
      const wrapper = mountComposer({ voiceAvailable: true })
      await wrapper.get('[aria-label="语音输入"]').trigger('click')
      await wrapper.get('[aria-label="对话输入"]').setValue('另外')
      voiceHarness.voice.options.onResult({ text: '查订单', complete: true })
      await wrapper.vm.$nextTick()
      expect(wrapper.emitted('submit')).toBeUndefined()
      expect(wrapper.get<HTMLTextAreaElement>('[aria-label="对话输入"]').element.value).toBe('另外 查订单')
    })

    it('voice switched off by the administrator mid-recording cancels it; the entry stays while recording', async () => {
      const wrapper = mountComposer({ voiceAvailable: true })
      await wrapper.get('[aria-label="语音输入"]').trigger('click')
      voiceHarness.voice.state.value = 'recording'
      voiceHarness.available.value = false
      await wrapper.vm.$nextTick()
      expect(voiceHarness.voice.cancel).toHaveBeenCalledTimes(1)
      expect(wrapper.find('[aria-label="语音输入"]').exists()).toBe(false)
    })

    it('completed with an empty composer waits for manual submission of the edited text', async () => {
      const wrapper = mountComposer({ voiceAvailable: true })
      await wrapper.get('[aria-label="语音输入"]').trigger('click')
      voiceHarness.voice.options.onResult({ text: '帮我查一下上周的订单。', complete: true })
      await wrapper.vm.$nextTick()
      const input = wrapper.get<HTMLTextAreaElement>('[aria-label="对话输入"]')
      expect(input.element.value).toBe('帮我查一下上周的订单。')
      expect(wrapper.emitted('submit')).toBeUndefined()
      await input.setValue('只查上周已完成的订单')
      await wrapper.get('[aria-label="发送消息"]').trigger('click')
      expect(wrapper.emitted('submit')).toHaveLength(1)
      expect(submitPayload(wrapper).prompt).toBe('只查上周已完成的订单')
    })

    it('a draft present at the start: the text is appended and not sent', async () => {
      const success = vi.spyOn(ElMessage, 'success').mockImplementation(() => ({ close: vi.fn() }) as never)
      const wrapper = mountComposer({ voiceAvailable: true, initialPrompt: '先看库存' })
      await wrapper.get('[aria-label="语音输入"]').trigger('click')
      voiceHarness.voice.options.onResult({ text: '再查订单', complete: true })
      await wrapper.vm.$nextTick()
      expect(wrapper.emitted('submit')).toBeUndefined()
      expect(wrapper.get<HTMLTextAreaElement>('[aria-label="对话输入"]').element.value).toBe('先看库存 再查订单')
      expect(success).toHaveBeenCalledWith('已追加到输入框')
    })

    it('a file chosen at the start: the text is filled and not sent', async () => {
      vi.spyOn(ElMessage, 'success').mockImplementation(() => ({ close: vi.fn() }) as never)
      const wrapper = mountComposer({ voiceAvailable: true })
      const input = wrapper.get<HTMLInputElement>('input[type="file"]')
      Object.defineProperty(input.element, 'files', { value: [new File(['a'], '库存.xlsx')] })
      await input.trigger('change')
      await wrapper.get('[aria-label="语音输入"]').trigger('click')
      voiceHarness.voice.options.onResult({ text: '分析一下', complete: true })
      await wrapper.vm.$nextTick()
      expect(wrapper.emitted('submit')).toBeUndefined()
      expect(wrapper.get<HTMLTextAreaElement>('[aria-label="对话输入"]').element.value).toBe('分析一下')
    })

    it('a fallback (not completed) result or a blocked composer only fills the box', async () => {
      const success = vi.spyOn(ElMessage, 'success').mockImplementation(() => ({ close: vi.fn() }) as never)
      const timedOut = mountComposer({ voiceAvailable: true })
      await timedOut.get('[aria-label="语音输入"]').trigger('click')
      voiceHarness.voice.options.onResult({ text: '查订单', complete: false })
      expect(timedOut.emitted('submit')).toBeUndefined()
      expect(success).toHaveBeenCalledWith('已填入输入框')

      const blocked = mountComposer({ voiceAvailable: true, blockedReason: '请先选择 Agent' })
      await blocked.get('[aria-label="语音输入"]').trigger('click')
      voiceHarness.voice.options.onResult({ text: '查订单', complete: true })
      await blocked.vm.$nextTick()
      expect(blocked.emitted('submit')).toBeUndefined()
      expect(blocked.get<HTMLTextAreaElement>('[aria-label="对话输入"]').element.value).toBe('查订单')
    })

    describe('mobile hold to talk', () => {
      const storage = new Map<string, string>()
      const original = Object.getOwnPropertyDescriptor(window, 'localStorage')
      beforeEach(() => {
        vi.useFakeTimers()
        narrowScreen()
        storage.clear()
        storage.set('dsh-work.composer.input-mode', 'voice')
        Object.defineProperty(window, 'localStorage', {
          configurable: true,
          value: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => void storage.set(key, value) },
        })
      })
      afterEach(() => {
        vi.useRealTimers()
        if (original) Object.defineProperty(window, 'localStorage', original)
        else Reflect.deleteProperty(window, 'localStorage')
      })

      const pointer = (type: string, clientY = 400, pointerId = 1) => Object.assign(new Event(type, { bubbles: true }), { pointerType: 'touch', button: 0, pointerId, clientY })

      it('press captures at once; the connection opens only after 500 ms; release finishes', async () => {
        const wrapper = mountComposer({ compact: true, voiceAvailable: true })
        const hold = wrapper.get('[aria-label="按住说话"]')
        hold.element.dispatchEvent(pointer('pointerdown'))
        const voice = voiceHarness.voice
        expect(voice.press).toHaveBeenCalledTimes(1)
        expect(voice.connect).not.toHaveBeenCalled()
        vi.advanceTimersByTime(500)
        expect(voice.connect).toHaveBeenCalledTimes(1)
        voice.held = 900
        hold.element.dispatchEvent(pointer('pointerup'))
        expect(voice.release).toHaveBeenCalledTimes(1)
        expect(voice.cancel).not.toHaveBeenCalled()
      })

      it('shorter than 500 ms: cancelled without connecting, with the too-short hint', async () => {
        const warning = vi.spyOn(ElMessage, 'warning').mockImplementation(() => ({ close: vi.fn() }) as never)
        const wrapper = mountComposer({ compact: true, voiceAvailable: true })
        const hold = wrapper.get('[aria-label="按住说话"]')
        hold.element.dispatchEvent(pointer('pointerdown'))
        voiceHarness.voice.held = 300
        hold.element.dispatchEvent(pointer('pointerup'))
        vi.advanceTimersByTime(1_000)
        expect(voiceHarness.voice.connect).not.toHaveBeenCalled()
        expect(voiceHarness.voice.cancel).toHaveBeenCalledTimes(1)
        expect(warning).toHaveBeenCalledWith('说话时间太短')
      })

      it('sliding up more than 56 px turns to cancel; releasing there cancels', async () => {
        const wrapper = mountComposer({ compact: true, voiceAvailable: true })
        const hold = wrapper.get('[aria-label="按住说话"]')
        hold.element.dispatchEvent(pointer('pointerdown', 400))
        vi.advanceTimersByTime(600)
        voiceHarness.voice.state.value = 'recording'
        hold.element.dispatchEvent(pointer('pointermove', 330))
        await wrapper.vm.$nextTick()
        expect(wrapper.get('[data-testid="voice-overlay"]').classes()).toContain('composer__voice-overlay--canceling')
        expect(hold.text()).toBe('松开取消')
        voiceHarness.voice.held = 1_500
        hold.element.dispatchEvent(pointer('pointerup', 330))
        expect(voiceHarness.voice.cancel).toHaveBeenCalledTimes(1)
        expect(voiceHarness.voice.release).not.toHaveBeenCalled()
      })

      it('only the first finger counts: a second finger can neither start, finish nor cancel', async () => {
        const wrapper = mountComposer({ compact: true, voiceAvailable: true })
        const hold = wrapper.get('[aria-label="按住说话"]')
        hold.element.dispatchEvent(pointer('pointerdown', 400, 1))
        hold.element.dispatchEvent(pointer('pointerdown', 400, 2))
        expect(voiceHarness.voice.press).toHaveBeenCalledTimes(1)
        vi.advanceTimersByTime(600)
        voiceHarness.voice.state.value = 'recording'
        hold.element.dispatchEvent(pointer('pointermove', 300, 1))
        voiceHarness.voice.held = 1_200
        hold.element.dispatchEvent(pointer('pointerup', 300, 2))
        hold.element.dispatchEvent(pointer('pointercancel', 300, 2))
        expect(voiceHarness.voice.release).not.toHaveBeenCalled()
        expect(voiceHarness.voice.cancel).not.toHaveBeenCalled()
        hold.element.dispatchEvent(pointer('pointerup', 300, 1))
        expect(voiceHarness.voice.cancel).toHaveBeenCalledTimes(1)
        expect(voiceHarness.voice.release).not.toHaveBeenCalled()
      })

      it('pointercancel (system gesture) and the page going to the background cancel the recording', async () => {
        const wrapper = mountComposer({ compact: true, voiceAvailable: true })
        const hold = wrapper.get('[aria-label="按住说话"]')
        hold.element.dispatchEvent(pointer('pointerdown'))
        vi.advanceTimersByTime(600)
        hold.element.dispatchEvent(pointer('pointercancel'))
        expect(voiceHarness.voice.cancel).toHaveBeenCalledTimes(1)

        hold.element.dispatchEvent(pointer('pointerdown'))
        vi.advanceTimersByTime(600)
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
        document.dispatchEvent(new Event('visibilitychange'))
        Reflect.deleteProperty(document, 'visibilityState')
        expect(voiceHarness.voice.cancel).toHaveBeenCalledTimes(2)
        wrapper.unmount()
      })

      it.each([true, false])('opens an editable draft without sending (complete=%s)', async complete => {
        vi.spyOn(ElMessage, 'success').mockImplementation(() => ({ close: vi.fn() }) as never)
        const wrapper = mountComposer({ compact: true, voiceAvailable: true })
        expect(wrapper.classes()).toContain('composer--voice')
        voiceHarness.voice.options.onResult({ text: '查订单', complete })
        await wrapper.vm.$nextTick()
        expect(wrapper.emitted('submit')).toBeUndefined()
        expect(wrapper.get<HTMLTextAreaElement>('[aria-label="对话输入"]').element.value).toBe('查订单')
        expect(wrapper.classes()).not.toContain('composer--voice')
        expect(wrapper.find('[aria-label="发送消息"]').attributes('disabled')).toBeUndefined()
        expect(storage.get('dsh-work.composer.input-mode')).toBe('voice')
      })
    })
  })
})

describe('TaskComposer 提示词预测', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  async function setup(props: Record<string, unknown> = {}) {
    const wrapper = mountComposer(props)
    const input = wrapper.get<HTMLTextAreaElement>('textarea')
    await input.trigger('focus')
    const suggested = () => {
      if (!input.attributes('aria-keyshortcuts')) return undefined
      return input.element.value ? wrapper.get('.composer__suffix').text() : input.attributes('placeholder')
    }
    const wait = (ms = 150) => vi.advanceTimersByTimeAsync(ms)
    return { wrapper, input, suggested, wait }
  }

  it('空框预测只替换占位文字，点击不会采纳，Esc 恢复原占位，Tab 才写入', async () => {
    const text = '哪些批次需要复核？'
    vi.spyOn(predictions, 'loadPredictions').mockResolvedValue([text])
    const { wrapper, input, wait } = await setup({
      placeholder: '发消息给 需求开发',
      predictionMessages: [{ id: '1', runId: 'r1', role: 'assistant', content: '已核对批次' }],
    })
    await wait()
    expect(wrapper.find('.composer__prediction').exists()).toBe(false)
    expect(input.attributes('placeholder')).toBe(text)
    await input.trigger('click')
    await input.trigger('keydown', { key: 'Enter' })
    expect(input.element.value).toBe('')
    expect(wrapper.emitted('submit')).toBeUndefined()
    await input.trigger('keydown', { key: 'Escape' })
    expect(input.attributes('placeholder')).toBe('发消息给 需求开发')
    await wrapper.setProps({ predictionMessages: [{ id: '2', runId: 'r2', role: 'assistant', content: '完成' }] })
    await wait()
    await input.trigger('keydown', { key: 'Tab' })
    expect(input.element.value).toBe(text)
    expect(input.attributes('aria-keyshortcuts')).toBeUndefined()
    expect(wrapper.emitted('submit')).toBeUndefined()
    wrapper.unmount()
  })

  it('连续输入只计算最后一次，候选与草稿、发送内容相互隔离', async () => {
    const predict = vi.spyOn(predictions, 'predictPrompt')
    const { wrapper, input, suggested, wait } = await setup()
    await input.setValue('请总结')
    await wait(120)
    await input.setValue('请分析')
    await wait(149)
    expect(predict).not.toHaveBeenCalled()
    await wait(1)
    expect(predict).toHaveBeenCalledTimes(1)
    expect(suggested()).toContain('主要问题')
    expect(input.element.value).toBe('请分析')
    await input.trigger('keydown', { key: 'Enter' })
    expect(wrapper.emitted('submit')).toHaveLength(1)
    expect(submitPayload(wrapper).prompt).toBe('请分析')
    expect(input.element.value).toBe('请分析')
    expect(suggested()).toBeUndefined()
    wrapper.unmount()
  })

  it('采纳不截断多行长文本，保留原光标之前的内容且不提交', async () => {
    const { wrapper, input, suggested, wait } = await setup()
    const draft = '前文🍀\n'.repeat(20_000) + '请总结'
    await input.setValue(draft)
    await wait()
    await input.trigger('keydown', { key: 'Tab', shiftKey: true })
    expect(input.element.value).toBe(draft)
    await input.trigger('keydown', { key: 'Tab' })
    expect(input.element.value).toBe(draft + '以下内容，并列出关键结论。')
    expect(input.element.selectionStart).toBe(input.element.value.length)
    expect(wrapper.emitted('submit')).toBeUndefined()
    await wait()
    expect(suggested()).toBeUndefined()
    wrapper.unmount()
  })

  it('有选区或光标不在末尾时禁止采纳，移动、忽略、清空、失焦及时取消', async () => {
    const { wrapper, input, suggested, wait } = await setup()
    await input.setValue('请总结')
    await wait()
    expect(suggested()).toBeTruthy()
    input.element.setSelectionRange(0, 3)
    await input.trigger('keydown', { key: 'Tab' })
    expect(input.element.value).toBe('请总结')
    await input.trigger('select')
    expect(suggested()).toBeUndefined()
    input.element.setSelectionRange(1, 1)
    await input.trigger('selectionchange')
    await wait()
    expect(suggested()).toBeUndefined()
    input.element.setSelectionRange(3, 3)
    await input.trigger('click')
    await wait()
    expect(suggested()).toBeTruthy()
    await input.trigger('keydown', { key: 'Escape' })
    await input.trigger('keyup', { key: 'Escape' })
    await wait()
    expect(suggested()).toBeUndefined()
    await input.setValue('请分析')
    await input.setValue('')
    await wait()
    expect(suggested()).toBeUndefined()
    await input.setValue('请分析')
    await input.trigger('blur')
    await wait()
    expect(suggested()).toBeUndefined()
    wrapper.unmount()
  })

  it('按当前会话更新空框追问，切换、清空和卸载后不回显旧预测', async () => {
    vi.spyOn(predictions, 'loadPredictions')
      .mockResolvedValueOnce(['请列出本期库存变化。'])
      .mockResolvedValueOnce(['请说明应对措施。'])
    const predict = vi.spyOn(predictions, 'predictPrompt')
    const { wrapper, input, suggested, wait } = await setup({ predictionScope: 'a' })
    await wait()
    expect(suggested()).toBeUndefined()
    await wrapper.setProps({ predictionMessages: [{ id: '1', runId: 'r1', role: 'assistant', content: '库存' }] })
    await wait()
    expect(suggested()).toContain('库存变化')
    await wrapper.setProps({ predictionScope: 'b', predictionMessages: [{ id: '2', runId: 'r2', role: 'assistant', content: '风险' }] })
    expect(suggested()).toBeUndefined()
    await wait()
    expect(suggested()).toContain('应对措施')
    await input.setValue('请总结')
    await input.setValue('')
    await wait()
    expect(suggested()).toBeUndefined()
    await input.setValue('请分析')
    await wrapper.setProps({ predictionScope: 'c', predictionMessages: [] })
    wrapper.unmount()
    predict.mockClear()
    await wait()
    expect(predict).not.toHaveBeenCalled()
  })

  it('同一会话内跟随新一轮和同 ID 结论变化，重复加载相同内容不打扰', async () => {
    const load = vi.spyOn(predictions, 'loadPredictions')
      .mockResolvedValueOnce(['华东仓下周需盘点哪些物料？'])
      .mockResolvedValueOnce(['华南仓需要补货多少？', '请总结华南仓缺货情况。'])
      .mockResolvedValueOnce(['请总结支付接口失败原因。'])
    const { wrapper, input, suggested, wait } = await setup({ predictionScope: 'same' })
    const update = (id: string, content: string) => wrapper.setProps({
      predictionMessages: [{ id, runId: 'r' + id, role: 'assistant', content }],
    })
    await update('1', '华东仓库存充足。')
    await wait()
    expect(suggested()).toContain('华东仓')
    await input.trigger('keydown', { key: 'Escape' })
    await update('1', '华东仓库存充足。')
    await wait()
    expect(suggested()).toBeUndefined()
    await update('1', '华南仓库存不足。')
    await wait()
    expect(suggested()).toContain('华南仓')
    expect(suggested()).toContain('补货')
    await input.setValue('请总结')
    await wait()
    expect(suggested()).toContain('华南仓')
    await update('2', '支付接口调用失败。')
    expect(suggested()).toBeUndefined()
    await wait()
    expect(suggested()).toContain('支付接口')
    expect(load).toHaveBeenCalledTimes(3)
    expect(input.element.value).toBe('请总结')
    wrapper.unmount()
  })

  it('切换会话中断旧请求，模型出错或迟到时不套用模板', async () => {
    let finish!: (items: string[]) => void
    const load = vi.spyOn(predictions, 'loadPredictions')
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockRejectedValueOnce(new Error('DSH unavailable'))
    const { wrapper, input, suggested, wait } = await setup({
      predictionScope: 'a', predictionMessages: [{ id: '1', runId: 'r1', role: 'assistant', content: '库存充足' }],
    })
    await wait()
    await input.setValue('请总结')
    await wait()
    expect(load).toHaveBeenCalledTimes(1)
    await wrapper.setProps({ predictionScope: 'b', predictionMessages: [{ id: '2', runId: 'r2', role: 'assistant', content: '风险' }] })
    expect(load.mock.calls[0][1].aborted).toBe(true)
    await wait()
    finish(['请总结上一轮库存。'])
    await wait()
    expect(load).toHaveBeenCalledTimes(2)
    expect(suggested()).toBeUndefined()
    expect(input.element.value).toBe('请总结')
    wrapper.unmount()
  })

  it('预测服务短暂不可用时不回退到模板，冷却后再次聚焦可以恢复', async () => {
    const load = vi.spyOn(predictions, 'loadPredictions')
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce(['本周有哪些批次即将到期？'])
    const { wrapper, input, suggested, wait } = await setup({
      predictionMessages: [{ id: '1', runId: 'r1', role: 'assistant', content: '库存' }],
    })
    await wait()
    expect(suggested()).toBeUndefined()
    expect(wrapper.text()).toContain('提示词预测暂不可用')
    await input.trigger('blur')
    await wait(60_000)
    await input.trigger('focus')
    await wait()
    expect(load).toHaveBeenCalledTimes(2)
    expect(suggested()).toContain('批次')
    wrapper.unmount()
  })

  it('无候选时 Tab 不拦截，等待期间按 Esc 或切换会话不会弹出旧补全', async () => {
    const { wrapper, input, suggested, wait } = await setup({
      predictionScope: 'a', predictionMessages: [{ id: '1', role: 'assistant', content: '库存充足。' }],
    })
    const tab = new KeyboardEvent('keydown', { key: 'Tab', cancelable: true })
    input.element.dispatchEvent(tab)
    expect(tab.defaultPrevented).toBe(false)
    await input.setValue('请举例')
    await wait(100)
    await input.trigger('keydown', { key: 'Escape' })
    await wait()
    expect(suggested()).toBeUndefined()
    await input.setValue('请举例说')
    await wait(100)
    await wrapper.setProps({ predictionScope: 'b', predictionMessages: [] })
    await wait()
    expect(suggested()).toBeUndefined()
    expect(input.element.value).toBe('请举例说')
    wrapper.unmount()
  })

  it('采纳后发送仍沿用原有附件、提及与确认清空流程', async () => {
    const { wrapper, input, suggested, wait } = await setup({
      mentionOptions: [{ id: 'agent', name: '助手' }], filesRequireMention: true,
    })
    const file = new File(['data'], '数据.txt')
    const picker = wrapper.get<HTMLInputElement>('input[type="file"]')
    Object.defineProperty(picker.element, 'files', { value: [file] })
    await picker.trigger('change')
    await input.setValue('@助手 请总结')
    await wait()
    expect(suggested()).toContain('以下内容')
    await input.trigger('keydown', { key: 'Tab' })
    await input.trigger('keydown', { key: 'Enter' })
    const payload = submitPayload(wrapper)
    expect(payload.prompt).toBe('@助手 请总结以下内容，并列出关键结论。')
    expect(payload.mentions).toEqual(['agent'])
    expect(payload.files).toEqual([file])
    expect(input.element.value).toBe(payload.prompt)
    payload.confirm()
    await wait()
    expect(input.element.value).toBe('')
    expect(suggested()).toBeUndefined()
    wrapper.unmount()
  })

  it('组字、运行、语音与 @ 面板优先，预测异常不影响发送', async () => {
    const { wrapper, input, suggested, wait } = await setup({ mentionOptions: [{ id: '1', name: '请总结' }] })
    await input.setValue('请总结')
    await input.trigger('compositionstart')
    await wait()
    await input.trigger('keydown', { key: 'Enter', isComposing: true })
    expect(wrapper.emitted('submit')).toBeUndefined()
    expect(suggested()).toBeUndefined()
    await input.trigger('compositionend')
    await wait()
    expect(suggested()).toBeTruthy()
    await wrapper.setProps({ running: true })
    expect(suggested()).toBeUndefined()
    await wrapper.setProps({ running: false })
    voiceHarness.voice.state.value = 'capturing'
    await wait()
    expect(suggested()).toBeUndefined()
    voiceHarness.voice.state.value = 'idle'
    await input.setValue('@请总结')
    await wait()
    expect(suggested()).toBeUndefined()
    await input.trigger('keydown', { key: 'Tab' })
    expect(input.element.value).toBe('@请总结 ')
    const predict = vi.spyOn(predictions, 'predictPrompt').mockImplementationOnce(() => { throw new Error('预测不可用') })
    await input.setValue('请总结')
    await wait()
    expect(predict).toHaveBeenCalledOnce()
    expect(suggested()).toBeUndefined()
    await input.trigger('keydown', { key: 'Enter' })
    expect(submitPayload(wrapper).prompt).toBe('请总结')
    wrapper.unmount()
  })
})
