import { inflateRawSync } from 'node:zlib'

const maxZipEntries = 2_048
const maxZipEntryBytes = 32 * 1024 * 1024
const maxZipTotalBytes = 64 * 1024 * 1024

/**
 * Bounded ZIP reader for OOXML: entry count, per-entry and total inflated size are capped.
 * Duplicate names and encrypted entries are refused (a duplicate would silently shadow a part).
 */
export function readZip(bytes: Buffer): Map<string, Buffer> {
  const signature = 0x06054b50
  let eocdOffset = -1
  for (let index = bytes.length - 22; index >= Math.max(0, bytes.length - 65_557); index -= 1) {
    if (bytes.readUInt32LE(index) === signature) { eocdOffset = index; break }
  }
  if (eocdOffset < 0) throw zipError('ZIP_STRUCTURE_INVALID', 'Office 文件不是有效的 ZIP 容器')
  const entryCount = bytes.readUInt16LE(eocdOffset + 10)
  if (entryCount > maxZipEntries) {
    throw zipError('ZIP_ENTRY_LIMIT_EXCEEDED', `Office 文件超过 ${maxZipEntries} 个 ZIP 条目限制`)
  }
  let offset = bytes.readUInt32LE(eocdOffset + 16)
  let totalUncompressedBytes = 0
  const entries = new Map<string, Buffer>()
  for (let entry = 0; entry < entryCount; entry += 1) {
    assertBufferRange(bytes, offset, 46, 'ZIP_DIRECTORY_INVALID', 'Office 文件目录结构无效')
    if (bytes.readUInt32LE(offset) !== 0x02014b50) throw zipError('ZIP_DIRECTORY_INVALID', 'Office 文件目录结构无效')
    const flags = bytes.readUInt16LE(offset + 8)
    const method = bytes.readUInt16LE(offset + 10)
    const compressedSize = bytes.readUInt32LE(offset + 20)
    const uncompressedSize = bytes.readUInt32LE(offset + 24)
    const nameLength = bytes.readUInt16LE(offset + 28)
    const extraLength = bytes.readUInt16LE(offset + 30)
    const commentLength = bytes.readUInt16LE(offset + 32)
    const localOffset = bytes.readUInt32LE(offset + 42)
    assertBufferRange(bytes, offset + 46, nameLength + extraLength + commentLength, 'ZIP_DIRECTORY_INVALID', 'Office 文件目录结构无效')
    const name = bytes.subarray(offset + 46, offset + 46 + nameLength).toString('utf8')
    if (uncompressedSize > maxZipEntryBytes) {
      throw zipError('ZIP_ENTRY_TOO_LARGE', `文件内容过大：${partLabel(name)}展开后约 ${toMegabytes(uncompressedSize)} MB，上限 ${toMegabytes(maxZipEntryBytes)} MB`)
    }
    totalUncompressedBytes += uncompressedSize
    if (totalUncompressedBytes > maxZipTotalBytes) {
      throw zipError('ZIP_TOTAL_SIZE_LIMIT_EXCEEDED', `文件内容过大：全部内容展开后超过 ${toMegabytes(maxZipTotalBytes)} MB 上限`)
    }
    if (flags & 0x1) throw zipError('ZIP_ENTRY_ENCRYPTED', `Office 文件条目已加密：${name}`)
    if (entries.has(name)) throw zipError('ZIP_DUPLICATE_ENTRY', `Office 文件条目重复：${name}`)
    assertBufferRange(bytes, localOffset, 30, 'ZIP_ENTRY_INVALID', `Office 文件条目无效：${name}`)
    if (bytes.readUInt32LE(localOffset) !== 0x04034b50) throw zipError('ZIP_ENTRY_INVALID', `Office 文件条目无效：${name}`)
    const localNameLength = bytes.readUInt16LE(localOffset + 26)
    const localExtraLength = bytes.readUInt16LE(localOffset + 28)
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength
    assertBufferRange(bytes, dataOffset, compressedSize, 'ZIP_ENTRY_INVALID', `Office 文件条目无效：${name}`)
    const compressed = bytes.subarray(dataOffset, dataOffset + compressedSize)
    let value: Buffer
    if (method === 0) {
      if (compressedSize !== uncompressedSize) throw zipError('ZIP_ENTRY_SIZE_MISMATCH', `Office 文件条目大小不一致：${name}`)
      value = Buffer.from(compressed)
    } else if (method === 8) {
      try {
        value = inflateRawSync(compressed, { maxOutputLength: maxZipEntryBytes })
      } catch (cause) {
        if (isOutputLimitExceeded(cause)) {
          throw zipError('ZIP_ENTRY_TOO_LARGE', `文件内容过大：${partLabel(name)}展开后超过 ${toMegabytes(maxZipEntryBytes)} MB 上限`)
        }
        throw zipError('ZIP_ENTRY_INVALID', `Office 文件条目无法解压：${name}`)
      }
    } else {
      throw zipError('ZIP_COMPRESSION_UNSUPPORTED', `Office 文件使用了不支持的压缩方法：${method}`)
    }
    if (value.length !== uncompressedSize) throw zipError('ZIP_ENTRY_SIZE_MISMATCH', `Office 文件条目大小不一致：${name}`)
    entries.set(name, value)
    offset += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

/** 大小超限的提示直接给员工看：用工作表、正文等说法，不出现压缩包内部路径。 */
function partLabel(name: string) {
  if (/^xl\/worksheets\//i.test(name)) return '单个工作表'
  if (/^word\/document\.xml$/i.test(name)) return '文档正文'
  return '单项内容'
}

/** 向上取整：刚超过上限时不会显示成与上限相同。 */
function toMegabytes(bytes: number) {
  return Math.ceil(bytes / 1024 / 1024)
}

function zipError(code: string, message: string) {
  const error = new Error(message) as Error & { code?: string }
  error.code = code
  return error
}

function assertBufferRange(
  bytes: Buffer,
  offset: number,
  length: number,
  code: string,
  message: string,
) {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > bytes.length) {
    throw zipError(code, message)
  }
}

function isOutputLimitExceeded(cause: unknown) {
  return cause instanceof Error && 'code' in cause && cause.code === 'ERR_BUFFER_TOO_LARGE'
}
