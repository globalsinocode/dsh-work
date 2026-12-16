import assert from 'node:assert/strict'
import http from 'node:http'
import https from 'node:https'
import { test } from 'node:test'

import {
  APP_SHORTCUT_DESCRIPTION_MAX_LENGTH,
  APP_SHORTCUT_HASH_MAX_LENGTH,
  APP_SHORTCUT_KEY_MAX_LENGTH,
  APP_SHORTCUT_NAME_MAX_LENGTH,
  APP_SHORTCUT_URL_MAX_LENGTH,
  normalizeAppShortcutDescription,
  normalizeAppShortcutKey,
  normalizeAppShortcutName,
  normalizeAppShortcutUrl,
} from './app-shortcut.ts'

test('normalizeAppShortcutUrl accepts valid HTTP/HTTPS URLs and returns canonical href without network calls', () => {
  const originalFetch = globalThis.fetch
  const originalHttpRequest = http.request
  const originalHttpsRequest = https.request
  let networkCalls = 0
  globalThis.fetch = (async () => {
    networkCalls += 1
    throw new Error('fetch must never be called')
  }) as typeof fetch
  http.request = (() => {
    networkCalls += 1
    throw new Error('http.request must never be called')
  }) as typeof http.request
  https.request = (() => {
    networkCalls += 1
    throw new Error('https.request must never be called')
  }) as typeof https.request

  try {
    assert.equal(
      normalizeAppShortcutUrl('HTTPS://Team-Signup.Ferry.Example.COM:443/form?tab=1#top'),
      'https://team-signup.ferry.example.com/form?tab=1#top',
    )
    assert.equal(
      normalizeAppShortcutUrl('https://ferry.internal/apps/device-ledger'),
      'https://ferry.internal/apps/device-ledger',
    )
    assert.equal(
      normalizeAppShortcutUrl('https://apps.example.com/path/with/中文'),
      'https://apps.example.com/path/with/%E4%B8%AD%E6%96%87',
    )
    assert.equal(
      normalizeAppShortcutUrl('http://time-show.apps.localhost'),
      'http://time-show.apps.localhost/',
    )
    assert.equal(
      normalizeAppShortcutUrl('HTTP://Time-Show.Apps.Localhost:80/v1?lang=zh'),
      'http://time-show.apps.localhost/v1?lang=zh',
    )
    assert.equal(
      normalizeAppShortcutUrl('http://localhost:3000'),
      'http://localhost:3000/',
    )
    assert.equal(
      normalizeAppShortcutUrl('http://127.0.0.1:8081/app'),
      'http://127.0.0.1:8081/app',
    )
    assert.equal(
      normalizeAppShortcutUrl('http://192.168.31.46:18081/app'),
      'http://192.168.31.46:18081/app',
    )
    assert.equal(
      normalizeAppShortcutUrl('https://192.168.31.46:18443/app'),
      'https://192.168.31.46:18443/app',
    )
    assert.equal(
      normalizeAppShortcutUrl('http://[::1]:8080/dashboard'),
      'http://[::1]:8080/dashboard',
    )
    assert.equal(
      normalizeAppShortcutUrl('http://apps.example.com/path/@ok'),
      'http://apps.example.com/path/@ok',
    )
    assert.equal(networkCalls, 0, '零 SSRF：URL 校验绝不发起任何网络请求')
  } finally {
    globalThis.fetch = originalFetch
    http.request = originalHttpRequest
    https.request = originalHttpsRequest
  }
})

test('normalizeAppShortcutUrl rejects non-HTTP(S) schemes, missing host, userinfo, whitespace/control chars, excessive length, and long hash fragments', () => {
  for (const bad of [
    '',
    '   ',
    'not-a-url',
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'ftp://example.com/file',
    'mailto:user@example.com',
    'ws://example.com/socket',
    'http://',
    'https://',
    'http://:8080/',
    'http:time-show.apps.localhost',
    'https:/example.com/',
    'https://user:pass@example.com/',
    'http://user:pass@192.168.31.46:18081/app',
    'https://user@example.com/',
    'http://@time-show.apps.localhost/',
    'https://@example.com/',
    'https://example.com/a b',
    ' https://example.com/',
    'http://time-show.apps.localhost/\tpath',
    'https://exa\nmple.com/',
    'https://example.com/\r\n',
    'https://example.com/\u0000',
    'https://example.com/\u007f',
    `https://example.com/${'a'.repeat(APP_SHORTCUT_URL_MAX_LENGTH)}`,
    // 原始字符未超限但 percent-encoding 后规范化 href 超出 2048 字符
    `https://example.com/${'中'.repeat(700)}`,
    `https://example.com/#${'x'.repeat(APP_SHORTCUT_HASH_MAX_LENGTH)}`,
  ]) {
    assert.throws(() => normalizeAppShortcutUrl(bad), { status: 422 }, `expected rejection for: ${JSON.stringify(bad)}`)
  }
  assert.doesNotThrow(() => normalizeAppShortcutUrl(`https://example.com/#${'x'.repeat(APP_SHORTCUT_HASH_MAX_LENGTH - 1)}`))
})

test('appKey, name, and description validators enforce trimming, control-char rejection, and length bounds', () => {
  assert.equal(normalizeAppShortcutKey(' team-signup '), 'team-signup')
  assert.equal(normalizeAppShortcutName(' 部门团建报名表 '), '部门团建报名表')
  assert.equal(normalizeAppShortcutDescription(undefined), '')
  assert.equal(normalizeAppShortcutDescription(null), '')
  assert.equal(normalizeAppShortcutDescription(' 报名收集 '), '报名收集')

  assert.throws(() => normalizeAppShortcutKey(''), { status: 422 })
  assert.throws(() => normalizeAppShortcutKey('a'.repeat(APP_SHORTCUT_KEY_MAX_LENGTH + 1)), { status: 422 })
  assert.throws(() => normalizeAppShortcutKey('bad\nkey'), { status: 422 })

  assert.throws(() => normalizeAppShortcutName(''), { status: 422 })
  assert.throws(() => normalizeAppShortcutName('名'.repeat(APP_SHORTCUT_NAME_MAX_LENGTH + 1)), { status: 422 })
  assert.throws(() => normalizeAppShortcutName('bad\tname'), { status: 422 })

  assert.throws(() => normalizeAppShortcutDescription(123), { status: 422 })
  assert.throws(() => normalizeAppShortcutDescription('说'.repeat(APP_SHORTCUT_DESCRIPTION_MAX_LENGTH + 1)), { status: 422 })
  assert.throws(() => normalizeAppShortcutDescription('bad\u0000desc'), { status: 422 })
})
