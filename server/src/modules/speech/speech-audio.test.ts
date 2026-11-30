import assert from 'node:assert/strict'
import test from 'node:test'

import { validateSpeechAudio } from './speech-audio.ts'

const bytes = (...values: number[]) => new Uint8Array(values)
const webm = bytes(0x1a, 0x45, 0xdf, 0xa3, 0, 0)
const ogg = bytes(0x4f, 0x67, 0x67, 0x53, 0, 0)
const mp4 = bytes(0, 0, 0, 0, 0x66, 0x74, 0x79, 0x70, 0, 0)

test('语音音频：识别 WebM/Ogg/MP4 容器并拒绝 MIME 不匹配', () => {
  assert.equal(validateSpeechAudio(webm, 'audio/webm'), 'webm')
  assert.equal(validateSpeechAudio(ogg, 'audio/ogg'), 'ogg')
  assert.equal(validateSpeechAudio(mp4, 'audio/mp4'), 'mp4')
  assert.throws(() => validateSpeechAudio(webm, 'audio/ogg'), /格式与请求类型不匹配/)
  assert.throws(() => validateSpeechAudio(webm, 'audio/mp4'), /格式与请求类型不匹配/)
})

test('语音音频：拒绝空、伪装与超限请求', () => {
  assert.throws(() => validateSpeechAudio(new Uint8Array(), 'audio/webm'), /不能为空/)
  assert.throws(() => validateSpeechAudio(bytes(1, 2, 3, 4), 'audio/webm'), /格式与请求类型不匹配/)
  assert.throws(() => validateSpeechAudio(new Uint8Array(10 * 1024 * 1024 + 1), 'audio/webm'), /超过 10 MB/)
})
