import { computed, nextTick, onScopeDispose, ref, watch, type Ref } from 'vue'
import { loadPredictions, predictionHistory, predictPrompt, type PredictionMessage } from '@/utils/promptPrediction'

export function usePromptPrediction(
  input: Ref<HTMLTextAreaElement | undefined>,
  prompt: Ref<string>,
  scope: () => string,
  messages: () => readonly PredictionMessage[] | undefined,
  blocked: () => boolean,
) {
  const history = computed(() => predictionHistory(messages()))
  const focused = ref(false)
  const composing = ref(false)
  const atEnd = ref(false)
  const dismissed = ref(false)
  const suggestion = ref('')

  function isAtEnd() {
    const field = input.value
    return !!field && field.selectionStart === prompt.value.length && field.selectionEnd === prompt.value.length
  }

  function syncCaret() {
    atEnd.value = isAtEnd()
  }

  function focus() {
    if (unavailable.value && Date.now() >= retryAfter) reset()
    focused.value = true
    syncCaret()
  }

  function blur() {
    focused.value = false
    composing.value = false
  }

  function dismiss() {
    suggestion.value = ''
    dismissed.value = true
  }

  // 清空后等新回复再给追问。忽略后，移动光标或重新聚焦都不重复打扰。
  watch(prompt, value => { dismissed.value = !value }, { flush: 'sync' })
  // 流式回复和最终回复可能共用消息 ID。相同内容的轮询刷新则保留忽略状态。
  const context = [scope, () => history.value.revision, () => history.value.runId, () => history.value.reply]
  const unavailable = ref(false)
  let retryAfter = 0
  let controller: AbortController | undefined
  let candidates: Promise<string[]> | undefined
  function reset() {
    controller?.abort()
    unavailable.value = false
    controller = undefined
    candidates = undefined
  }
  onScopeDispose(reset)
  watch(context, () => {
    reset()
    dismissed.value = false
  })
  function forRun(runId: string) {
    if (!candidates) {
      const request = new AbortController()
      controller = request
      const timeout = setTimeout(() => request.abort(), 30_000)
      candidates = loadPredictions(runId, request.signal).catch(() => {
        if (controller === request) {
          unavailable.value = true
          retryAfter = Date.now() + 60_000
        }
        return []
      }).finally(() => clearTimeout(timeout))
    }
    return candidates
  }
  const eligible = computed(() => focused.value && atEnd.value && !composing.value && !dismissed.value && !blocked())
  watch([eligible, prompt, ...context], (_, __, onCleanup) => {
    suggestion.value = ''
    if (!eligible.value) return
    let stale = false
    const current = () => !stale && eligible.value && isAtEnd() && input.value?.value === prompt.value
    const timer = setTimeout(async () => {
      if (!current()) return
      try {
        const { runId } = history.value
        const items = runId ? await forRun(runId) : []
        if (current()) suggestion.value = predictPrompt(prompt.value, history.value, items)
      } catch {
        // 预测不可用时，保留原生编辑和发送。
        suggestion.value = ''
      }
    }, 150)
    onCleanup(() => {
      stale = true
      clearTimeout(timer)
    })
  })

  function accept() {
    const field = input.value
    const suffix = suggestion.value
    if (!field || !suffix || !eligible.value || !isAtEnd() || field.value !== prompt.value) return false
    const before = field.value
    // 原生编辑保留浏览器撤销栈。部分 WebView 不支持 insertText，退回普通追加。
    try {
      if (document.activeElement === field) document.execCommand?.('insertText', false, suffix)
    } catch { /* 由下方按实际插入结果回退 */ }
    if (field.value === before) field.setRangeText(suffix, before.length, before.length, 'end')
    prompt.value = field.value
    dismiss()
    void nextTick(() => {
      field.focus()
      field.setSelectionRange(field.value.length, field.value.length)
      field.scrollTop = field.scrollHeight
    })
    return true
  }

  function handleKey(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229 || composing.value || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false
    if (event.key === 'Tab' && accept()) {
      event.preventDefault()
      return true
    }
    if (event.key === 'Escape' && eligible.value) {
      if (suggestion.value) event.preventDefault()
      dismiss()
    }
    return false
  }

  const showUnavailable = computed(() => unavailable.value && eligible.value && !prompt.value)
  return { suggestion, showUnavailable, composing, syncCaret, focus, blur, dismiss, handleKey }
}
