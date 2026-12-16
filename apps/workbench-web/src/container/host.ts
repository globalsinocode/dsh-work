import { isAndroidAppContainer } from './android'
import { isDingTalkContainer } from './dingtalk'

/**
 * 宿主环境的界面差异（浏览器、钉钉、Android App）集中在这里判定，壳层与页面只问“宿主有什么”，不各自识别容器。
 *
 * 窄屏（≤820px）布局与导航在浏览器和钉钉中是同一套（底部“对话、通讯录、知识库、我的”，固定协作模式），
 * 只有宿主真正提供的东西不同：钉钉有自己的导航栏（显示页面标题、提供返回键），浏览器没有，所以浏览器里
 * 页面标题与页内返回照常显示。免登、JSAPI 等其余容器能力仍在各自的适配层（dingtalk.ts、android.ts）。
 */

/** 窄屏断点：壳层、页面与界面模式共用，不要在别处另写一份。 */
export const NARROW_SCREEN_QUERY = '(max-width: 820px)'

/** 宿主自带导航栏（标题 + 返回键）：只有钉钉。窄屏下页面标题交给它，页内返回可以省掉。 */
export function hostHasNavigationBar() {
  return isDingTalkContainer()
}

/** 导航完全由原生提供（Android App）：不渲染网页的图标栏、顶栏与底部标签栏。 */
export function hostHasNativeNavigation() {
  return isAndroidAppContainer()
}

/** 是否在任一容器内（钉钉或 Android App）：容器内固定协作模式、不提供下载手机 App。 */
export function isInContainer() {
  return isDingTalkContainer() || isAndroidAppContainer()
}
