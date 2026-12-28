/** Text kept per file: five attachments always fit the 1 MB a Run may carry. */
export const MAX_EXTRACTED_TEXT_BYTES = 200 * 1024

/** Line endings, trailing blanks and runs of blank lines, as every stored extraction is normalized. */
export function normalizeExtractedText(value: string) {
  // 开头只去掉整行空白：首行的前导制表符是空单元格的占位（例如以左上角为空的表格开头的 DOCX），去掉会让该行整体左移。
  return value.replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n').map(trimLineEnd).join('\n').replaceAll(/\n{4,}/g, '\n\n\n')
    .replace(/^\s*\n/, '').trimEnd()
}

/** Not a regular expression: `[ \t]+$` takes quadratic time on a long run of blanks inside a line. */
function trimLineEnd(line: string) {
  let end = line.length
  while (end > 0 && (line[end - 1] === ' ' || line[end - 1] === '\t')) end -= 1
  return line.slice(0, end)
}

/** The longest beginning within `maxBytes` of UTF-8 that does not split a character. */
export function cutUtf8(value: string, maxBytes: number) {
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.length <= maxBytes) return value
  let end = Math.max(maxBytes, 0)
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1
  return bytes.subarray(0, end).toString('utf8')
}
