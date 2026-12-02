import ElementPlus from 'element-plus'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'

import AndroidDownloadView from './AndroidDownloadView.vue'

vi.mock('qrcode', () => ({ default: { toDataURL: vi.fn(async () => 'data:image/png;base64,qr') } }))

afterEach(() => vi.unstubAllGlobals())

function render(body: unknown, ok = true) {
  const fetchMock = vi.fn(async () => ({ ok, status: ok ? 200 : 503, json: async () => body }))
  vi.stubGlobal('fetch', fetchMock)
  const wrapper = mount(AndroidDownloadView, { global: { plugins: [ElementPlus] } })
  return { wrapper, fetchMock }
}

describe('Android App download page', () => {
  it('offers the latest signed APK and a QR code for phones without requiring a session', async () => {
    const { wrapper, fetchMock } = render({
      available: true,
      versionName: '0.2.0',
      releaseNotes: '新增应用内更新',
      publishedAt: '2026-11-29T10:00:00Z',
      size: 12 * 1024 * 1024,
      downloadPath: '/auth/workbench/mobile-app/android/dsh-work-android-0.2.0.apk',
    })
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledWith('/auth/workbench/mobile-app/android', expect.anything())
    expect(wrapper.text()).toContain('最新版本 0.2.0')
    expect(wrapper.text()).toContain('12.0 MB')
    expect(wrapper.text()).toContain('新增应用内更新')
    const link = wrapper.get('a.android-download__button')
    expect(link.attributes('href')).toBe('/auth/workbench/mobile-app/android/dsh-work-android-0.2.0.apk')
    expect(wrapper.get('img[alt="下载页二维码"]').attributes('src')).toBe('data:image/png;base64,qr')
  })

  it('explains when no package has been published yet and when the server cannot be reached', async () => {
    const empty = render({ available: false })
    await flushPromises()
    expect(empty.wrapper.text()).toContain('安装包还没有发布')
    expect(empty.wrapper.find('a.android-download__button').exists()).toBe(false)

    const failed = render({}, false)
    await flushPromises()
    expect(failed.wrapper.get('[role="alert"]').text()).toContain('暂时无法获取安装包信息')
  })
})
