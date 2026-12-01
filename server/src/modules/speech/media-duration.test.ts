import assert from 'node:assert/strict'
import test from 'node:test'

import { validateSpeechAudio } from './speech-audio.ts'
import { mp4DurationMs, oggDurationMs } from './media-duration.ts'

test('Ogg/Opus 与 MP4 时长：读取 granule / mvhd 并拒绝超过 60 秒', () => {
  const ogg = concat(oggPage(0), oggPage(240_000))
  assert.equal(oggDurationMs(ogg), 5_000)
  assert.deepEqual(validateSpeechAudio(ogg, 'audio/ogg;codecs=opus'), { container: 'ogg', durationMs: 5_000 })

  const mp4 = mp4File(5_000)
  assert.equal(mp4DurationMs(mp4), 5_000)
  assert.deepEqual(validateSpeechAudio(mp4, 'audio/mp4;codecs=aac'), { container: 'mp4', durationMs: 5_000 })
  assert.deepEqual(validateSpeechAudio(mp4File(60_000), 'audio/mp4;codecs=aac'), { container: 'mp4', durationMs: 60_000 })
  assert.throws(() => validateSpeechAudio(mp4File(60_001), 'audio/mp4;codecs=aac'), /超过 60 秒/)
})

function oggPage(granule: number): Uint8Array {
  const page = new Uint8Array(27)
  page.set([0x4f, 0x67, 0x67, 0x53, 0, 0])
  for (let index = 0; index < 8; index += 1) page[6 + index] = Math.floor(granule / 2 ** (8 * index)) & 0xff
  page[26] = 0
  return page
}

function mp4File(durationMs: number): Uint8Array {
  const mvhd = new Uint8Array(20)
  writeUint32(mvhd, 12, 1_000)
  writeUint32(mvhd, 16, durationMs)
  const moov = box('moov', box('mvhd', mvhd))
  return concat(box('ftyp', new Uint8Array([0x69, 0x73, 0x6f, 0x6d])), moov)
}

function box(type: string, payload: Uint8Array): Uint8Array {
  const result = new Uint8Array(8 + payload.length)
  writeUint32(result, 0, result.length)
  for (let index = 0; index < 4; index += 1) result[4 + index] = type.charCodeAt(index)
  result.set(payload, 8)
  return result
}

function writeUint32(bytes: Uint8Array, offset: number, value: number) {
  bytes[offset] = (value >>> 24) & 0xff
  bytes[offset + 1] = (value >>> 16) & 0xff
  bytes[offset + 2] = (value >>> 8) & 0xff
  bytes[offset + 3] = value & 0xff
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let offset = 0
  for (const part of parts) { result.set(part, offset); offset += part.length }
  return result
}
