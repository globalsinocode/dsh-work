import { nextTick, onBeforeUnmount, watch } from 'vue'
import { useRouter } from 'vue-router'

import { isDingTalkContainer, setContainerTitle } from '@/container/dingtalk'

/**
 * 钉钉内的对话页不显示页内对话头，标题交给钉钉导航栏（钉钉接入方案 4.3 容器适配）：
 * 页面打开期间把导航栏标题与 document.title 设为对话对象的名称（AI 同事、群组或“通讯录”），
 * 路由的 afterEach 每次导航都会改回通用标题，所以导航后再设一次。返回 undefined 时不覆盖路由标题。
 * 钉钉外不做任何事。
 *
 * 离开本页时，vue-router 先调用 afterEach、后卸载组件，`nextTick` 里的重设会晚于卸载执行；
 * 用 `active` 拦住，否则会把下一页刚设好的标题又盖回本页的名称。
 */
export function useContainerPageTitle(title: () => string | undefined) {
  if (!isDingTalkContainer()) return
  const router = useRouter()
  let active = true

  function apply() {
    if (!active) return
    const value = title()?.trim()
    if (!value) return
    document.title = `${value} · dsh-work`
    setContainerTitle(value)
  }

  watch(title, apply, { immediate: true })
  const stop = router.afterEach(() => void nextTick(apply))
  onBeforeUnmount(() => {
    active = false
    stop()
  })
}
