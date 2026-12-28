import { onBeforeUnmount, shallowRef } from 'vue'

const HOLD_MS = 420
const MOVE_PX = 10

/**
 * 手机上长按一条内容弹出菜单：只认手指（鼠标与触控笔有悬停按钮可用），按在按钮、链接上不触发，
 * 移动、滚动或抬起即取消。`open` 是长按到的内容与手指位置。
 */
export function useLongPress<T>() {
  const open = shallowRef<{ target: T; x: number; y: number }>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let start = { x: 0, y: 0 }

  function cancel() {
    if (timer) clearTimeout(timer)
    timer = undefined
  }

  function close() {
    cancel()
    open.value = undefined
  }

  function onPointerDown(event: PointerEvent, target: T) {
    cancel()
    if (event.pointerType !== 'touch' || (event.target as HTMLElement | null)?.closest('button, a')) return
    start = { x: event.clientX, y: event.clientY }
    timer = setTimeout(() => {
      timer = undefined
      open.value = { target, ...start }
    }, HOLD_MS)
  }

  function onPointerMove(event: PointerEvent) {
    if (timer && Math.hypot(event.clientX - start.x, event.clientY - start.y) > MOVE_PX) cancel()
  }

  /** 长按期间不弹浏览器自己的菜单。 */
  function onContextMenu(event: Event) {
    if (timer || open.value) event.preventDefault()
  }

  onBeforeUnmount(cancel)
  return { open, close, cancel, onPointerDown, onPointerMove, onContextMenu }
}
