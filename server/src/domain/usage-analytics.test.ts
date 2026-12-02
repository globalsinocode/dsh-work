import assert from 'node:assert/strict'
import { test } from 'node:test'

import { classifyTerminal } from './usage-analytics.ts'

/** 终端判定（运营概览改版方案 UO10、UO-E2E-01）。 */
test('classifyTerminal maps login source and user agent to a terminal category', () => {
  const cases: Array<[string | undefined, string | undefined, string]> = [
    ['dingtalk', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 AliApp(DingTalk/7.6.0)', 'dingtalk-mobile'],
    ['dingtalk', 'Mozilla/5.0 (Linux; Android 14; V2309A) AppleWebKit/537.36 Chrome/117.0 Mobile Safari/537.36 AliApp(DingTalk/7.6.5)', 'dingtalk-mobile'],
    ['dingtalk', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0 Safari/537.36 dingtalk-win/1.0.0 DingTalk(7.6.0)', 'dingtalk-desktop'],
    ['dingtalk', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36 DingTalk(7.6.0-Release)', 'dingtalk-desktop'],
    ['local-password', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1', 'mobile-browser'],
    ['local-password', 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36', 'mobile-browser'],
    ['local-password', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36', 'desktop-browser'],
    ['local-password', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36 Edg/131.0', 'desktop-browser'],
    ['local-password', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 Version/17.5 Safari/605.1.15', 'desktop-browser'],
    ['dingtalk', 'Mozilla/5.0 (Phone; OpenHarmony 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Safari/537.36 ArkWeb/4.1.6.1 Mobile AliApp(DingTalk/7.6.10)', 'dingtalk-mobile'],
    ['local-password', 'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 DingTalk(7.6.0)', 'dingtalk-mobile'],
    ['local-password', 'Mozilla/5.0 (Phone; OpenHarmony 5.0) AppleWebKit/537.36 Chrome/114.0.0.0 Safari/537.36 ArkWeb/4.1.6.1 Mobile', 'mobile-browser'],
    ['mobile-app', 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36', 'android-app'],
    ['mobile-app', undefined, 'android-app'],
    ['prototype-sso', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36', 'desktop-browser'],
    ['local-password', undefined, 'desktop-browser'],
    [undefined, '', 'desktop-browser'],
  ]
  for (const [provider, userAgent, expected] of cases) {
    assert.equal(classifyTerminal(provider, userAgent), expected, `${provider} / ${userAgent}`)
  }
  assert.equal(classifyTerminal('local-password', ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) Mobile', 'x']), 'mobile-browser')
})
