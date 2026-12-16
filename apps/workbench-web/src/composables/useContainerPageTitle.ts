import { nextTick, onBeforeUnmount, watch } from 'vue'
import { useRouter } from 'vue-router'

import { setContainerTitle } from '@/container/dingtalk'

/**
 * 页面打开期间把标题设为对话对象的名称（AI 同事、群组或“通讯录”）：浏览器里是 document.title（标签页标题），
 * 钉钉内同时设到钉钉导航栏（钉钉接入方案 4.3 容器适配，钉钉内对话页不显示页内对话头）。
 * 路由的 afterEach 每次导航都会改回通用标题，所以导航后再设一次。返回 undefined 时不覆盖路由标题。
 *
 * 离开本页时，vue-router 先调用 afterEach、后卸载组件，`nextTick` 里的重设会晚于卸载执行；
 * 用 `active` 拦住，否则会把下一页刚设好的标题又盖回本页的名称。
 */
export function useContainerPageTitle(title: () => string | undefined) {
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
  // 单独挂载组件（没有路由）时只设一次。
  const stop = router?.afterEach(() => void nextTick(apply))
  onBeforeUnmount(() => {
    active = false
    stop?.()
  })
}
