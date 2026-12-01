/**
 * 最小 WebM/EBML 时长读取（功能规则第 2.5 节）：优先读取 Info/Duration；
 * MediaRecorder 产出的 WebM 常无 Duration，则扫描 Cluster Timecode 与 SimpleBlock 相对时间码，
 * 取最大绝对时间戳。读不出时返回 undefined，由上层按保守上限处理。
 */
export function webmDurationMs(bytes: Uint8Array): number | undefined {
  const segment = findElement(bytes, 0, bytes.length, 0x18538067)
  if (!segment) return undefined
  const end = segment.end === Number.POSITIVE_INFINITY ? bytes.length : Math.min(segment.end, bytes.length)
  let timecodeScale = 1_000_000
  let duration: number | undefined
  let maxTimestamp = 0
  for (const child of elements(bytes, segment.start, end)) {
    if (child.id === 0x1549a966) {
      for (const field of elements(bytes, child.start, child.end)) {
        if (field.id === 0x2ad7b1) timecodeScale = readUnsigned(bytes, field.start, field.end) ?? timecodeScale
        if (field.id === 0x4489) duration = readFloat(bytes, field.start, field.end)
      }
    } else if (child.id === 0x1f43b675) {
      let clusterTimecode = 0
      for (const field of elements(bytes, child.start, child.end)) {
        if (field.id === 0xe7) clusterTimecode = readUnsigned(bytes, field.start, field.end) ?? 0
        else if (field.id === 0xa3) maxTimestamp = Math.max(maxTimestamp, clusterTimecode + simpleBlockTimestamp(bytes, field.start, field.end))
        else if (field.id === 0xa0) {
          for (const block of elements(bytes, field.start, field.end)) {
            if (block.id === 0xa1) maxTimestamp = Math.max(maxTimestamp, clusterTimecode + simpleBlockTimestamp(bytes, block.start, block.end))
          }
        }
      }
    }
  }
  const fromDuration = duration === undefined ? undefined : duration * timecodeScale / 1_000_000
  const fromClusters = maxTimestamp ? maxTimestamp * timecodeScale / 1_000_000 : undefined
  if (fromDuration === undefined && fromClusters === undefined) return undefined
  return Math.max(fromDuration ?? 0, fromClusters ?? 0)
}

interface Element { id: number; start: number; end: number }

function findElement(bytes: Uint8Array, start: number, end: number, wanted: number): Element | undefined {
  for (const element of elements(bytes, start, end)) if (element.id === wanted) return element
  return undefined
}

function* elements(bytes: Uint8Array, start: number, end: number): Generator<Element> {
  let offset = start
  while (offset < end) {
    const id = readVint(bytes, offset, true)
    if (!id) return
    const size = readVint(bytes, offset + id.length, false)
    if (!size) return
    const dataStart = offset + id.length + size.length
    const dataEnd = size.unknown ? end : Math.min(dataStart + size.value, end)
    yield { id: id.value, start: dataStart, end: dataEnd }
    offset = dataEnd
  }
}

function readVint(bytes: Uint8Array, offset: number, id: boolean): { value: number; length: number; unknown: boolean } | undefined {
  if (offset >= bytes.length) return undefined
  const first = bytes[offset]!
  let length = 1
  for (let mask = 0x80; mask > 0 && !(first & mask); mask >>= 1) length += 1
  if (length > 8 || offset + length > bytes.length) return undefined
  let value = id ? first : first & (0xff >> length)
  let unknown = !id && value === (0xff >> length)
  for (let index = 1; index < length; index += 1) {
    const byte = bytes[offset + index]!
    value = value * 256 + byte
    if (!id && byte !== 0xff) unknown = false
  }
  return { value, length, unknown }
}

function readUnsigned(bytes: Uint8Array, start: number, end: number): number | undefined {
  if (end <= start || end - start > 8) return undefined
  let value = 0
  for (let index = start; index < end; index += 1) value = value * 256 + bytes[index]!
  return value
}

function readFloat(bytes: Uint8Array, start: number, end: number): number | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset + start, end - start)
  if (end - start === 4) return view.getFloat32(0)
  if (end - start === 8) return view.getFloat64(0)
  return undefined
}

function simpleBlockTimestamp(bytes: Uint8Array, start: number, end: number): number {
  const track = readVint(bytes, start, false)
  if (!track) return 0
  const timecodeOffset = start + track.length
  if (timecodeOffset + 2 > end) return 0
  const value = (bytes[timecodeOffset]! << 8) | bytes[timecodeOffset + 1]!
  return value & 0x8000 ? value - 0x10000 : value
}
