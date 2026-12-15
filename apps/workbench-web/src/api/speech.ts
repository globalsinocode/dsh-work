import { baseUrl } from './client'

/** 语音流地址：与接口同源，https 页面用 wss://（语音输入方案 3.2）。 */
export function speechStreamUrl(location: Pick<Location, 'href'> = window.location): string {
  const url = new URL(`${baseUrl.replace(/\/$/, '')}/speech/stream`, location.href)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.toString()
}
