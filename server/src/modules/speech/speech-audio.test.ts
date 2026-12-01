import assert from 'node:assert/strict'
import test from 'node:test'

import { validateSpeechAudio } from './speech-audio.ts'

const bytes = (...values: number[]) => new Uint8Array(values)
const webm = bytes(0x1a, 0x45, 0xdf, 0xa3, 0, 0)
const ogg = bytes(0x4f, 0x67, 0x67, 0x53, 0, 0)
const mp4 = bytes(0, 0, 0, 0, 0x66, 0x74, 0x79, 0x70, 0, 0)

test('语音音频：拒绝 MIME 不匹配与无法可靠核实时长的容器', () => {
  for (const [audio, mime] of [[webm, 'audio/webm;codecs=opus'], [ogg, 'audio/ogg;codecs=opus'], [mp4, 'audio/mp4;codecs=aac']] as const) {
    assert.throws(() => validateSpeechAudio(audio, mime), /SPEECH_DURATION_UNVERIFIABLE/)
  }
  assert.throws(() => validateSpeechAudio(webm, 'audio/ogg'), /格式与请求类型不匹配/)
  assert.throws(() => validateSpeechAudio(webm, 'audio/mp4'), /格式与请求类型不匹配/)
})

test('语音音频：要求 MIME 参数与容器 codec 一致', () => {
  assert.throws(() => validateSpeechAudio(webm, 'audio/webm;codecs=vorbis'), /codec|编码/)
  assert.throws(() => validateSpeechAudio(ogg, 'audio/ogg;codecs=vorbis'), /codec|编码/)
  assert.throws(() => validateSpeechAudio(mp4, 'audio/mp4;codecs=opus'), /codec|编码/)
  assert.throws(() => validateSpeechAudio(webm, 'audio/webm'), /codec|编码/)
  assert.throws(() => validateSpeechAudio(ogg, 'audio/ogg'), /codec|编码/)
  assert.throws(() => validateSpeechAudio(mp4, 'audio/mp4'), /codec|编码/)
})

test('语音音频：拒绝空、伪装与超限请求', () => {
  assert.throws(() => validateSpeechAudio(new Uint8Array(), 'audio/webm'), /不能为空/)
  assert.throws(() => validateSpeechAudio(bytes(1, 2, 3, 4), 'audio/webm'), /格式与请求类型不匹配/)
  assert.throws(() => validateSpeechAudio(new Uint8Array(10 * 1024 * 1024 + 1), 'audio/webm'), /超过 10 MB/)
})
