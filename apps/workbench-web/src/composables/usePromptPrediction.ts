import { computed, nextTick, ref, watch, type Ref } from 'vue'
import { predictionHistory, predictPrompt, type PredictionMessage } from '@/utils/promptPrediction'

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
  watch([scope, () => history.value.id], () => { dismissed.value = false })
  const eligible = computed(() => focused.value && atEnd.value && !composing.value && !dismissed.value && !blocked())
  watch([eligible, prompt, scope, history], (_, __, onCleanup) => {
    suggestion.value = ''
    if (!eligible.value) return
    const timer = setTimeout(() => {
      if (!eligible.value || !isAtEnd() || input.value?.value !== prompt.value) return
      try {
        suggestion.value = predictPrompt(prompt.value, history.value)
      } catch {
        // 预测不可用时，保留原生编辑和发送。
        suggestion.value = ''
      }
    }, 150)
    onCleanup(() => clearTimeout(timer))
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

  return { suggestion, composing, syncCaret, focus, blur, accept, dismiss, handleKey }
}
