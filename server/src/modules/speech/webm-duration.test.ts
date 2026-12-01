import assert from 'node:assert/strict'
import test from 'node:test'

import { validateSpeechAudio } from './speech-audio.ts'
import { webmDurationMs } from './webm-duration.ts'

const bytes = (...values: number[]) => new Uint8Array(values)
const webm = bytes(0x1a, 0x45, 0xdf, 0xa3, 0, 0)
const ogg = bytes(0x4f, 0x67, 0x67, 0x53, 0, 0)
const mp4 = bytes(0, 0, 0, 0, 0x66, 0x74, 0x79, 0x70, 0, 0)

test('语音音频：识别 WebM/Ogg/MP4 容器并拒绝 MIME 不匹配', () => {
  assert.throws(() => validateSpeechAudio(webm, 'audio/webm;codecs=opus'), /SPEECH_DURATION_UNVERIFIABLE/)
  assert.throws(() => validateSpeechAudio(ogg, 'audio/ogg;codecs=opus'), /SPEECH_DURATION_UNVERIFIABLE/)
  assert.throws(() => validateSpeechAudio(mp4, 'audio/mp4;codecs=aac'), /SPEECH_DURATION_UNVERIFIABLE/)
  assert.throws(() => validateSpeechAudio(webm, 'audio/ogg'), /格式与请求类型不匹配/)
  assert.throws(() => validateSpeechAudio(webm, 'audio/mp4'), /格式与请求类型不匹配/)
})

test('语音音频：拒绝空、伪装与超限请求', () => {
  assert.throws(() => validateSpeechAudio(new Uint8Array(), 'audio/webm'), /不能为空/)
  assert.throws(() => validateSpeechAudio(bytes(1, 2, 3, 4), 'audio/webm'), /格式与请求类型不匹配/)
  assert.throws(() => validateSpeechAudio(new Uint8Array(10 * 1024 * 1024 + 1), 'audio/webm'), /超过 10 MB/)
})

test('WebM 时长：读取 Info/Duration，拒绝超过 60 秒', () => {
  assert.equal(webmDurationMs(webmWithDuration(5_000)), 5_000)
  assert.deepEqual(validateSpeechAudio(webmWithDuration(60_000), 'audio/webm;codecs=opus'), { container: 'webm', durationMs: 60_000 })
  assert.throws(() => validateSpeechAudio(webmWithDuration(60_001), 'audio/webm;codecs=opus'), /超过 60 秒/)
  assert.equal(webmDurationMs(webmWithCluster(1_000, 2_000)), 3_000)
})

function webmWithDuration(milliseconds: number): Uint8Array {
  const scale = unsigned(1_000_000)
  const duration = float64(milliseconds)
  const info = element([0x15, 0x49, 0xa9, 0x66], concat(
    element([0x2a, 0xd7, 0xb1], scale),
    element([0x44, 0x89], duration),
  ))
  return concat(element([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array()), element([0x18, 0x53, 0x80, 0x67], info))
}

function webmWithCluster(clusterTimecode: number, relative: number): Uint8Array {
  const scale = unsigned(1_000_000)
  const info = element([0x15, 0x49, 0xa9, 0x66], element([0x2a, 0xd7, 0xb1], scale))
  const block = element([0xa3], bytes(0x81, (relative >> 8) & 0xff, relative & 0xff, 0x80))
  const cluster = element([0x1f, 0x43, 0xb6, 0x75], concat(
    element([0xe7], unsigned(clusterTimecode)),
    block,
  ))
  return concat(element([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array()), element([0x18, 0x53, 0x80, 0x67], concat(info, cluster)))
}

function element(id: number[], payload: Uint8Array): Uint8Array {
  const size = new Uint8Array(8)
  size[0] = 0x01
  let value = payload.length
  for (let index = 7; index >= 1; index -= 1) { size[index] = value & 0xff; value = Math.floor(value / 256) }
  return concat(new Uint8Array(id), size, payload)
}

function unsigned(value: number): Uint8Array {
  const result: number[] = []
  while (value > 0) { result.unshift(value & 0xff); value = Math.floor(value / 256) }
  return new Uint8Array(result.length ? result : [0])
}

function float64(value: number): Uint8Array {
  const result = new Uint8Array(8)
  new DataView(result.buffer).setFloat64(0, value)
  return result
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let offset = 0
  for (const part of parts) { result.set(part, offset); offset += part.length }
  return result
}
