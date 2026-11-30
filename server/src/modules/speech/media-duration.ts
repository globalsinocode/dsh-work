/** Ogg/Opus 与 MP4 时长读取（功能规则第 2.5 节）；读不出时返回 undefined，由上层保守处理。 */
export function oggDurationMs(bytes: Uint8Array): number | undefined {
  let first: number | undefined
  let last: number | undefined
  for (let offset = 0; offset + 27 <= bytes.length; offset += 1) {
    if (bytes[offset] !== 0x4f || bytes[offset + 1] !== 0x67 || bytes[offset + 2] !== 0x67 || bytes[offset + 3] !== 0x53) continue
    const granule = readUint64LE(bytes, offset + 6)
    if (granule === undefined) continue
    first = first === undefined ? granule : Math.min(first, granule)
    last = last === undefined ? granule : Math.max(last, granule)
  }
  return first === undefined || last === undefined ? undefined : Math.max(0, (last - first) / 48)
}

export function mp4DurationMs(bytes: Uint8Array): number | undefined {
  const moov = findBox(bytes, 0, bytes.length, 'moov')
  if (!moov) return undefined
  const mvhd = findBox(bytes, moov.start, moov.end, 'mvhd')
  if (!mvhd) return undefined
  const body = mvhd.start
  if (body + 4 > mvhd.end) return undefined
  const version = bytes[body]!
  if (version === 1) {
    if (body + 32 > mvhd.end) return undefined
    const timescale = readUint32BE(bytes, body + 20)
    const duration = readUint64BE(bytes, body + 24)
    return timescale && duration !== undefined ? duration / timescale * 1000 : undefined
  }
  if (body + 20 > mvhd.end) return undefined
  const timescale = readUint32BE(bytes, body + 12)
  const duration = readUint32BE(bytes, body + 16)
  return timescale && duration !== undefined ? duration / timescale * 1000 : undefined
}

interface Box { start: number; end: number }

function findBox(bytes: Uint8Array, start: number, end: number, type: string): Box | undefined {
  let offset = start
  while (offset + 8 <= end) {
    const boxStart = offset
    let size = readUint32BE(bytes, offset)
    if (size === undefined) return undefined
    let header = 8
    if (size === 1) {
      const extended = readUint64BE(bytes, offset + 8)
      if (extended === undefined) return undefined
      size = extended
      header = 16
    }
    if (!size || size < header) return undefined
    const boxEnd = Math.min(end, boxStart + size)
    const boxType = String.fromCharCode(bytes[offset + 4]!, bytes[offset + 5]!, bytes[offset + 6]!, bytes[offset + 7]!)
    if (boxType === type) return { start: boxStart + header, end: boxEnd }
    offset = boxEnd
  }
  return undefined
}

function readUint32BE(bytes: Uint8Array, offset: number): number | undefined {
  if (offset + 4 > bytes.length) return undefined
  return bytes[offset]! * 0x1000000 + bytes[offset + 1]! * 0x10000 + bytes[offset + 2]! * 0x100 + bytes[offset + 3]!
}

function readUint64LE(bytes: Uint8Array, offset: number): number | undefined {
  if (offset + 8 > bytes.length) return undefined
  let value = 0
  for (let index = 7; index >= 0; index -= 1) value = value * 256 + bytes[offset + index]!
  return value
}

function readUint64BE(bytes: Uint8Array, offset: number): number | undefined {
  if (offset + 8 > bytes.length) return undefined
  let value = 0
  for (let index = 0; index < 8; index += 1) value = value * 256 + bytes[offset + index]!
  return value
}
