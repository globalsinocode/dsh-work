import { createHash } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { extname, join, posix, resolve } from 'node:path'
import {
  ARTIFACT_LIMITS,
  artifactFormat,
  checkArtifactContent,
  checkArtifactName,
  type ArtifactSkipReason,
} from '../../domain/artifact-file-policy.ts'
import { readZip } from '../../domain/zip-reader.ts'
import { EXECUTION_CONTAINER_LIMITS, type ContainerCommand, type ContainerCommandResult } from './execution-backend.ts'
import { toolPreconditionFailed } from './platform-tool-contract.ts'

export interface ArtifactVerificationIssue {
  severity: 'error' | 'warning'
  code: string
  message: string
  suggestion: string
}

export interface VerifiedArtifactFile {
  name: string
  format: string | null
  sizeBytes: number
  status: 'pass' | 'warning' | 'error'
  metrics: Record<string, string | number | boolean>
  issues: ArtifactVerificationIssue[]
  previewImages: string[]
  previewError?: string
}

export interface ArtifactVerificationResult {
  ok: boolean
  checkedCount: number
  totalBytes: number
  summary: string
  files: VerifiedArtifactFile[]
}

export interface VerifyArtifactOptions {
  workspaceDirectory: string
  attemptId: string
  remoteExecution?: {
    exec(attemptId: string, workspace: string, command: ContainerCommand, signal: AbortSignal): Promise<ContainerCommandResult>
  }
  /** 本次运行能否用 read_image 看图；不能时不渲染预览图。 */
  imageReading: boolean
  signal: AbortSignal
}

const MAX_ISSUES_PER_FILE = 20
const DEFAULT_MAX_PREVIEW_PAGES = 6
const MAX_PREVIEW_PAGES_LIMIT = 12
const SOFFICE_TIMEOUT_MS = 60_000
const PDFTOPPM_TIMEOUT_MS = 45_000
const PREVIEWABLE_TYPES = new Set(['docx', 'pptx', 'xlsx', 'pdf'])
const OFFICE_CONVERTIBLE_TYPES = new Set(['docx', 'pptx', 'xlsx'])
const EXCEL_FORMULA_ERRORS = new Set(['#REF!', '#DIV/0!', '#VALUE!', '#NAME?', '#N/A', '#NUM!', '#NULL!'])
const PLACEHOLDER_PATTERNS: readonly { pattern: RegExp; label: string }[] = [
  { pattern: /\b(?:TODO|TBD|FIXME)\b/, label: 'TODO/TBD/FIXME' },
  { pattern: /\blorem\s+ipsum\b/i, label: 'Lorem ipsum' },
  { pattern: /\[(?:待补充|待填写|占位|此处填写[^\]]*)\]/, label: '[待补充/占位]' },
  { pattern: /\{\{[^}\n]{1,40}\}\}/, label: '未替换模板变量 {{...}}' },
]

const SKIP_REASON_GUIDE: Record<ArtifactSkipReason, { message: string; suggestion: string }> = {
  invalid_name: {
    message: '文件名不合法（包含控制字符、斜杠或超过 200 字节）',
    suggestion: '请重命名为简洁的顶层文件名，不含路径分隔符和控制字符。',
  },
  hidden_file: {
    message: '文件名以点号开头（隐藏文件），平台不会作为成果交付',
    suggestion: '请移除文件名前导点号后重新写入 output/。',
  },
  unsupported_format: {
    message: '文件扩展名不在平台支持的成果格式内',
    suggestion: '请输出为 .md、.txt、.csv、.html、.xlsx、.docx、.pptx、.pdf、.png 或 .jpg 格式。',
  },
  empty_file: {
    message: '文件为空（0 字节），平台会跳过交付',
    suggestion: '请检查生成脚本是否正确写入并关闭文件流。',
  },
  too_large: {
    message: `单文件超过平台上限（${Math.round(ARTIFACT_LIMITS.maxFileBytes / (1024 * 1024))} MB）`,
    suggestion: '请压缩图片、精简明细或拆分文件后再保存。',
  },
  content_mismatch: {
    message: '文件内容头与扩展名不匹配，平台会拒收',
    suggestion: '请确认使用对应格式的库重新生成（例如 openpyxl / python-docx / python-pptx / reportlab / LibreOffice）。',
  },
  active_content: {
    message: '文件包含宏、脚本、外部链接资源或危险域代码，平台安全策略会拦截',
    suggestion: '请移除宏/ActiveX/外部模板链接/PDF JavaScript 或 Word DDE 域后重新生成。',
  },
  unverifiable: {
    message: '文件已加密、ZIP/PDF 结构损坏或使用了不支持的压缩方式，平台无法校验',
    suggestion: '请移除密码保护并用标准库重新生成未损坏的文件。',
  },
  not_regular_file: {
    message: '目标不是普通文件（目录或符号链接），平台不会收集',
    suggestion: '请直接将普通文件写入 output/ 顶层目录。',
  },
  too_many_files: {
    message: `output/ 文件数量超过上限（最多 ${ARTIFACT_LIMITS.maxFiles} 个）`,
    suggestion: '请合并零散文件或清理临时文件，只保留最终成果。',
  },
  total_too_large: {
    message: `output/ 总大小超过上限（${Math.round(ARTIFACT_LIMITS.maxTotalBytes / (1024 * 1024))} MB）`,
    suggestion: '请压缩图片或删减冗余输出。',
  },
  security_scan_failed: {
    message: '文件触发安全检查拦截或扫描不可用',
    suggestion: '请重新生成纯文本或标准文档内容，确保不含可疑宏或外链。',
  },
}

/**
 * Run-time quality verification for artifacts under `<workspace>/output/`.
 * Performs platform compliance checks, format-specific deep inspections, and
 * optional LibreOffice + pdftoppm PNG rendering for visual review via `read_image`.
 */
export async function verifyWorkspaceArtifacts(
  input: Record<string, unknown>,
  options: VerifyArtifactOptions,
): Promise<ArtifactVerificationResult> {
  const { workspaceDirectory, attemptId, remoteExecution, signal } = options
  signal.throwIfAborted()

  const requestedPath = typeof input['path'] === 'string' && input['path'].trim()
    ? normalizeRequestedArtifactName(input['path'])
    : undefined
  const previewRequested = input['renderPreview'] === true
  const renderPreview = previewRequested && options.imageReading
  const rawMaxPages = typeof input['maxPreviewPages'] === 'number' && Number.isInteger(input['maxPreviewPages'])
    ? input['maxPreviewPages']
    : DEFAULT_MAX_PREVIEW_PAGES
  const maxPreviewPages = Math.min(Math.max(rawMaxPages, 1), MAX_PREVIEW_PAGES_LIMIT)

  const outputDir = resolve(workspaceDirectory, 'output')
  let targetNames: string[]
  let directoryTotalCount = 0

  if (requestedPath) {
    targetNames = [requestedPath]
  } else {
    const entries = await readdir(outputDir).catch(() => null)
    if (!entries || entries.length === 0) {
      return {
        ok: false,
        checkedCount: 0,
        totalBytes: 0,
        summary: 'output/ 目录尚无任何成果文件。请先将最终成果写入 output/ 后再调用 verify_artifact。',
        files: [],
      }
    }
    const regularNames: string[] = []
    for (const name of [...entries].sort((left, right) => left.localeCompare(right))) {
      const info = await lstat(join(outputDir, name)).catch(() => null)
      if (info?.isFile()) regularNames.push(name)
    }
    if (regularNames.length === 0) {
      return {
        ok: false,
        checkedCount: 0,
        totalBytes: 0,
        summary: 'output/ 目录下没有顶层普通文件（子目录与符号链接不会被平台收集）。请将成果直接放在 output/ 顶层目录。',
        files: [],
      }
    }
    directoryTotalCount = regularNames.length
    targetNames = regularNames.slice(0, ARTIFACT_LIMITS.maxFiles)
  }

  const files: VerifiedArtifactFile[] = []
  let totalBytes = 0
  let hasGlobalError = false

  for (const name of targetNames) {
    signal.throwIfAborted()
    const fullPath = join(outputDir, name)
    const info = await lstat(fullPath).catch(() => null)
    if (!info) {
      throw toolPreconditionFailed(`output/ 下不存在成果文件：${name}`)
    }
    if (!info.isFile()) {
      throw toolPreconditionFailed(`output/${name} 不是普通文件（目录或符号链接不会被平台收集）`)
    }
    const bytes = await readFile(fullPath)
    totalBytes += bytes.length
    const verified = await verifySingleArtifact({
      name,
      fullPath,
      bytes,
      renderPreview,
      maxPreviewPages,
      workspaceDirectory,
      attemptId,
      remoteExecution,
      signal,
    })
    files.push(verified)
  }

  if (!requestedPath && directoryTotalCount > ARTIFACT_LIMITS.maxFiles) {
    hasGlobalError = true
    const last = files[files.length - 1]
    if (last && last.issues.length < MAX_ISSUES_PER_FILE) {
      last.issues.push({
        severity: 'error',
        code: 'too_many_files',
        message: `output/ 中共有 ${directoryTotalCount} 个文件，超过平台上限 ${ARTIFACT_LIMITS.maxFiles} 个`,
        suggestion: SKIP_REASON_GUIDE.too_many_files.suggestion,
      })
      last.status = 'error'
    }
  }

  if (totalBytes > ARTIFACT_LIMITS.maxTotalBytes) {
    hasGlobalError = true
    const last = files[files.length - 1]
    if (last && last.issues.length < MAX_ISSUES_PER_FILE) {
      last.issues.push({
        severity: 'error',
        code: 'total_too_large',
        message: `output/ 成果总大小 ${(totalBytes / (1024 * 1024)).toFixed(2)} MB，超过平台上限 ${Math.round(ARTIFACT_LIMITS.maxTotalBytes / (1024 * 1024))} MB`,
        suggestion: SKIP_REASON_GUIDE.total_too_large.suggestion,
      })
      last.status = 'error'
    }
  }

  const errorFiles = files.filter(file => file.status === 'error')
  const warningFiles = files.filter(file => file.status === 'warning')
  const previewCount = files.reduce((sum, file) => sum + file.previewImages.length, 0)
  const ok = !hasGlobalError && errorFiles.length === 0 && files.length > 0

  const summaryParts = [
    `已校验 ${files.length} 个成果文件（共 ${formatBytes(totalBytes)}）：`,
    errorFiles.length > 0
      ? `${errorFiles.length} 个存在阻塞错误（必须修复后重新校验）`
      : warningFiles.length > 0
        ? `全部通过平台合规检查，${warningFiles.length} 个存在质量提醒建议复核`
        : '全部通过合规与内容质检',
  ]
  if (previewCount > 0) {
    summaryParts.push(`已生成 ${previewCount} 张视觉预览图，请立即使用 read_image 逐页核对排版与清晰度。`)
  } else if (previewRequested && !options.imageReading) {
    summaryParts.push('当前模型不能看图，未生成视觉预览图')
  }

  return {
    ok,
    checkedCount: files.length,
    totalBytes,
    summary: summaryParts.join('；'),
    files,
  }
}

function normalizeRequestedArtifactName(raw: string): string {
  let trimmed = raw.trim().replaceAll('\\', '/')
  if (trimmed.startsWith('./')) trimmed = trimmed.slice(2)
  if (trimmed.startsWith('output/')) trimmed = trimmed.slice('output/'.length)
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\0') || trimmed === '.' || trimmed === '..') {
    throw toolPreconditionFailed('path 必须是 output/ 顶层目录下的单个文件名，不能包含子目录或上级路径')
  }
  return trimmed
}

async function verifySingleArtifact(params: {
  name: string
  fullPath: string
  bytes: Buffer
  renderPreview: boolean
  maxPreviewPages: number
  workspaceDirectory: string
  attemptId: string
  remoteExecution?: VerifyArtifactOptions['remoteExecution']
  signal: AbortSignal
}): Promise<VerifiedArtifactFile> {
  const { name, fullPath, bytes, renderPreview, maxPreviewPages, workspaceDirectory, attemptId, remoteExecution, signal } = params
  const format = artifactFormat(name)
  const issues: ArtifactVerificationIssue[] = []
  const metrics: Record<string, string | number | boolean> = {}
  const pushIssue = (issue: ArtifactVerificationIssue) => {
    if (issues.length < MAX_ISSUES_PER_FILE) issues.push(issue)
  }

  const nameReason = checkArtifactName(name)
  if (nameReason) {
    const guide = SKIP_REASON_GUIDE[nameReason]
    pushIssue({ severity: 'error', code: nameReason, message: guide.message, suggestion: guide.suggestion })
  }

  const contentReason = nameReason ? null : checkArtifactContent(name, bytes)
  if (contentReason) {
    const guide = SKIP_REASON_GUIDE[contentReason]
    pushIssue({ severity: 'error', code: contentReason, message: guide.message, suggestion: guide.suggestion })
  }

  const compliancePassed = !nameReason && !contentReason && format !== null
  if (compliancePassed) {
    switch (format.type) {
      case 'html':
        inspectHtml(bytes, metrics, pushIssue)
        break
      case 'xlsx':
        inspectXlsx(bytes, metrics, pushIssue)
        break
      case 'docx':
        inspectDocx(bytes, metrics, pushIssue)
        break
      case 'pptx':
        inspectPptx(bytes, metrics, pushIssue)
        break
      case 'pdf':
        inspectPdf(bytes, metrics, pushIssue)
        break
      case 'csv':
        inspectCsv(bytes, metrics, pushIssue)
        break
      case 'markdown':
      case 'text':
        inspectTextDocument(bytes, format.type, metrics, pushIssue)
        break
      case 'png':
      case 'jpg':
        inspectImage(bytes, format.type, metrics, pushIssue)
        break
    }
  }

  let previewImages: string[] = []
  let previewError: string | undefined
  if (renderPreview && compliancePassed && PREVIEWABLE_TYPES.has(format.type)) {
    const preview = await renderDocumentPreview({
      name,
      formatType: format.type,
      sourceFile: fullPath,
      workspaceDirectory,
      attemptId,
      maxPreviewPages,
      remoteExecution,
      signal,
    })
    previewImages = preview.images
    previewError = preview.error
  }

  const hasError = issues.some(issue => issue.severity === 'error')
  const hasWarning = issues.some(issue => issue.severity === 'warning')
  return {
    name,
    format: format?.type ?? null,
    sizeBytes: bytes.length,
    status: hasError ? 'error' : hasWarning ? 'warning' : 'pass',
    metrics,
    issues,
    previewImages,
    ...(previewError ? { previewError } : {}),
  }
}

// ---------------------------------------------------------------------------
// Format-specific deep inspections
// ---------------------------------------------------------------------------

function inspectHtml(
  bytes: Buffer,
  metrics: Record<string, string | number | boolean>,
  pushIssue: (issue: ArtifactVerificationIssue) => void,
) {
  const html = bytes.toString('utf8')
  metrics['charCount'] = html.length
  if (html.includes('\uFFFD')) {
    pushIssue({
      severity: 'error',
      code: 'invalid_utf8',
      message: 'HTML 中包含无效 UTF-8 字符（乱码替换符 U+FFFD）',
      suggestion: '请以 UTF-8 编码重新写出 HTML 文件。',
    })
  }
  const hasDoctype = /<!doctype\s+html/i.test(html)
  const hasCharset = /<meta\b[^>]*charset\s*=\s*["']?\s*utf-8/i.test(html)
  const hasBody = /<body\b/i.test(html)
  metrics['hasDoctype'] = hasDoctype
  metrics['hasCharsetUtf8'] = hasCharset
  if (!hasDoctype) {
    pushIssue({
      severity: 'warning',
      code: 'html_missing_doctype',
      message: '缺少 <!DOCTYPE html> 声明，浏览器可能以怪异模式渲染',
      suggestion: '在文件首行添加 <!DOCTYPE html>。',
    })
  }
  if (!hasCharset) {
    pushIssue({
      severity: 'warning',
      code: 'html_missing_charset',
      message: '缺少 <meta charset="UTF-8"> 声明',
      suggestion: '在 <head> 内添加 <meta charset="UTF-8"> 防止中文乱码。',
    })
  }

  // External resource checks: block scripts, stylesheets, media, fonts, CSS url()/@import.
  // Regular <a href="https://..."> navigation hyperlinks are intentionally allowed.
  const externalResources: string[] = []
  const resourceMatchers = [
    /<script\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
    /<link\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
    /<(?:img|iframe|audio|video|source|embed|object)\b[^>]*\b(?:src|data)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
    /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)/gi,
    /@import\s+(?:url\(\s*)?(?:"([^"]*)"|'([^']*)'|([^\s;)]+))/gi,
  ]
  for (const matcher of resourceMatchers) {
    for (const match of html.matchAll(matcher)) {
      const target = (match[1] ?? match[2] ?? match[3] ?? '').trim()
      if (/^(?:https?:)?\/\//i.test(target)) {
        externalResources.push(target.slice(0, 120))
      }
    }
  }
  metrics['externalResourceCount'] = externalResources.length
  if (externalResources.length > 0) {
    const sample = externalResources.slice(0, 3).join('、')
    pushIssue({
      severity: 'error',
      code: 'html_external_resource',
      message: `检测到 ${externalResources.length} 处外部资源引用（例如：${sample}），预览沙箱禁止外网请求会导致加载失败`,
      suggestion: '请将 CSS、JS、图标与图表全部内联到单文件 HTML（使用内联 SVG/Canvas 与系统字体栈），移除所有外部 CDN 链接。',
    })
  }

  const visibleText = stripHtmlToText(html)
  metrics['visibleTextChars'] = visibleText.length
  if (hasBody && visibleText.length < 20) {
    pushIssue({
      severity: 'warning',
      code: 'html_sparse_body',
      message: `页面可见正文极短（仅 ${visibleText.length} 字），请确认内容未遗漏或未依赖被拦截的脚本渲染`,
      suggestion: '确保核心结论、指标与图表直接呈现在 HTML 中。',
    })
  }
  checkPlaceholders(visibleText, pushIssue)
}

function inspectXlsx(
  bytes: Buffer,
  metrics: Record<string, string | number | boolean>,
  pushIssue: (issue: ArtifactVerificationIssue) => void,
) {
  let parts: Map<string, Buffer>
  try {
    const entries = readZip(bytes)
    parts = new Map([...entries.entries()].map(([key, value]) => [key.toLowerCase(), value]))
  } catch {
    pushIssue({
      severity: 'error',
      code: 'xlsx_unreadable',
      message: '无法解析 XLSX ZIP 结构',
      suggestion: '请使用 openpyxl 重新生成标准 .xlsx 文件。',
    })
    return
  }

  const sharedStrings = parseXlsxSharedStrings(parts.get('xl/sharedstrings.xml'))
  const sheets = resolveXlsxSheets(parts)
  metrics['sheetCount'] = sheets.length
  metrics['sheetNames'] = sheets.map(sheet => sheet.name).join(', ')

  let totalCells = 0
  let formulaCells = 0
  let uncachedFormulaCells = 0
  const formulaErrors: string[] = []
  const emptySheets: string[] = []

  for (const sheet of sheets) {
    const xml = sheet.xml
    let sheetCells = 0
    for (const cellMatch of xml.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cellMatch[1] ?? ''
      const body = cellMatch[2] ?? ''
      const ref = /\br="([A-Za-z]{1,3}\d+)"/.exec(attrs)?.[1] ?? '?'
      const cellType = /\bt="([^"]+)"/.exec(attrs)?.[1]
      const hasFormula = /<f(?:\s[^>]*)?>/.test(body)
      const valueMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(body)
      const rawValue = valueMatch ? decodeXmlEntities(valueMatch[1] ?? '').trim() : ''
      const hasInline = cellType === 'inlineStr' && /<t\b[^>]*>/.test(body)

      if (hasFormula) {
        formulaCells += 1
        if (!valueMatch || rawValue === '') uncachedFormulaCells += 1
      }
      if (rawValue !== '' || hasFormula || hasInline) sheetCells += 1

      let resolvedValue = rawValue
      if (cellType === 's' && rawValue && Number.isInteger(Number(rawValue))) {
        resolvedValue = (sharedStrings[Number(rawValue)] ?? '').trim()
      }

      if (cellType === 'e' || EXCEL_FORMULA_ERRORS.has(resolvedValue)) {
        if (formulaErrors.length < 15) {
          formulaErrors.push(`${sheet.name}!${ref}: ${resolvedValue || 'ERROR'}`)
        }
      }
    }
    totalCells += sheetCells
    if (sheetCells === 0) emptySheets.push(sheet.name)
  }

  metrics['nonEmptyCells'] = totalCells
  metrics['formulaCells'] = formulaCells
  metrics['formulaErrorCount'] = formulaErrors.length

  if (sheets.length === 0 || totalCells === 0) {
    pushIssue({
      severity: 'error',
      code: 'xlsx_empty',
      message: 'Excel 工作簿中没有任何有效数据单元格',
      suggestion: '请确认脚本正确写入数据并调用 wb.save(...)。',
    })
  }
  if (formulaErrors.length > 0) {
    pushIssue({
      severity: 'error',
      code: 'xlsx_formula_error',
      message: `检测到公式计算错误：${formulaErrors.join('；')}`,
      suggestion: '请检查相关单元格公式引用、除零保护（如 IFERROR）与区域范围，修复后重新保存并校验。',
    })
  }
  if (uncachedFormulaCells > 0) {
    pushIssue({
      severity: 'warning',
      code: 'xlsx_uncached_formulas',
      message: `工作簿含 ${uncachedFormulaCells} 个未写入缓存计算值的公式（openpyxl 直接生成时常见）`,
      suggestion: '建议用 LibreOffice 重算转换，确认公式计算无报错。',
    })
  }
  if (emptySheets.length > 0) {
    pushIssue({
      severity: 'warning',
      code: 'xlsx_empty_sheet',
      message: `存在空白工作表：${emptySheets.join('、')}`,
      suggestion: '请删除多余的默认空 Sheet（如未使用的 Sheet）或补充对应数据。',
    })
  }
}

function inspectDocx(
  bytes: Buffer,
  metrics: Record<string, string | number | boolean>,
  pushIssue: (issue: ArtifactVerificationIssue) => void,
) {
  let parts: Map<string, Buffer>
  try {
    const entries = readZip(bytes)
    parts = new Map([...entries.entries()].map(([key, value]) => [key.toLowerCase(), value]))
  } catch {
    pushIssue({
      severity: 'error',
      code: 'docx_unreadable',
      message: '无法解析 DOCX ZIP 结构',
      suggestion: '请使用 python-docx 重新生成标准 .docx 文件。',
    })
    return
  }

  const documentXml = parts.get('word/document.xml')?.toString('utf8') ?? ''
  const paragraphs = (documentXml.match(/<w:p(?:\s|>)/g) ?? []).length
  const tables = (documentXml.match(/<w:tbl(?:\s|>)/g) ?? []).length
  const text = [...documentXml.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)]
    .map(match => decodeXmlEntities(match[1] ?? ''))
    .join('')
    .trim()

  metrics['paragraphs'] = paragraphs
  metrics['tables'] = tables
  metrics['textChars'] = text.length

  if (text.length === 0) {
    pushIssue({
      severity: 'error',
      code: 'docx_empty_text',
      message: 'Word 文档正文文本为空',
      suggestion: '请确认文档段落与表格已正确写入并保存。',
    })
    return
  }
  checkPlaceholders(text, pushIssue)
}

function inspectPptx(
  bytes: Buffer,
  metrics: Record<string, string | number | boolean>,
  pushIssue: (issue: ArtifactVerificationIssue) => void,
) {
  let parts: Map<string, Buffer>
  try {
    const entries = readZip(bytes)
    parts = new Map([...entries.entries()].map(([key, value]) => [key.toLowerCase(), value]))
  } catch {
    pushIssue({
      severity: 'error',
      code: 'pptx_unreadable',
      message: '无法解析 PPTX ZIP 结构',
      suggestion: '请使用 python-pptx 重新生成标准 .pptx 文件。',
    })
    return
  }

  const slideEntries = [...parts.entries()]
    .filter(([key]) => /^ppt\/slides\/slide\d+\.xml$/.test(key))
    .sort(([left], [right]) => slideNumber(left) - slideNumber(right))

  metrics['slideCount'] = slideEntries.length
  if (slideEntries.length === 0) {
    pushIssue({
      severity: 'error',
      code: 'pptx_no_slides',
      message: '演示文稿不包含任何幻灯片页',
      suggestion: '请确认使用 python-pptx 正确添加幻灯片并保存。',
    })
    return
  }

  const emptySlides: number[] = []
  const denseSlides: number[] = []
  const allTexts: string[] = []
  let totalChars = 0

  for (const [key, buffer] of slideEntries) {
    const pageNo = slideNumber(key)
    const xml = buffer.toString('utf8')
    const text = [...xml.matchAll(/<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g)]
      .map(match => decodeXmlEntities(match[1] ?? ''))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
    const hasPicture = /<p:pic\b|<a:blip\b|<c:chart\b|<a:tbl\b/.test(xml)
    totalChars += text.length
    allTexts.push(text)
    if (text.length === 0 && !hasPicture) emptySlides.push(pageNo)
    if (text.length > 450) denseSlides.push(pageNo)
  }

  metrics['totalTextChars'] = totalChars
  if (emptySlides.length > 0) {
    pushIssue({
      severity: 'warning',
      code: 'pptx_empty_slides',
      message: `检测到空白幻灯片：第 ${emptySlides.join('、')} 页`,
      suggestion: '请删除空白页或补充该页内容。',
    })
  }
  if (denseSlides.length > 0) {
    pushIssue({
      severity: 'warning',
      code: 'pptx_dense_slides',
      message: `第 ${denseSlides.join('、')} 页文字超过 450 字，存在文本框溢出或排版拥挤风险`,
      suggestion: '建议精简要点或拆分为多页。',
    })
  }
  checkPlaceholders(allTexts.join('\n'), pushIssue)
}

function inspectPdf(
  bytes: Buffer,
  metrics: Record<string, string | number | boolean>,
  pushIssue: (issue: ArtifactVerificationIssue) => void,
) {
  const source = bytes.toString('latin1')
  const pageCount = (source.match(/\/Type\s*\/Page(?![sA-Za-z])/g) ?? []).length
  metrics['estimatedPages'] = pageCount
  if (pageCount === 0) {
    pushIssue({
      severity: 'warning',
      code: 'pdf_no_pages_detected',
      message: '未检测到标准 PDF 页面对象，请确认文档可正常打开',
      suggestion: '建议检查生成过程是否报错，必要时重新生成。',
    })
  }
}

function inspectCsv(
  bytes: Buffer,
  metrics: Record<string, string | number | boolean>,
  pushIssue: (issue: ArtifactVerificationIssue) => void,
) {
  const text = bytes.toString('utf8').replace(/^\uFEFF/, '')
  if (text.includes('\uFFFD')) {
    pushIssue({
      severity: 'error',
      code: 'invalid_utf8',
      message: 'CSV 中包含无效 UTF-8 字符（乱码替换符 U+FFFD）',
      suggestion: '请使用 UTF-8（建议 utf-8-sig）重新保存 CSV。',
    })
  }
  const rows = parseCsvSample(text, 500)
  metrics['sampledRows'] = rows.length
  if (rows.length === 0) {
    pushIssue({
      severity: 'error',
      code: 'csv_empty',
      message: 'CSV 文件没有任何有效行',
      suggestion: '请确认已写入表头与数据行。',
    })
    return
  }
  const expectedColumns = rows[0]!.length
  metrics['columns'] = expectedColumns
  if (rows.length === 1) {
    pushIssue({
      severity: 'warning',
      code: 'csv_header_only',
      message: 'CSV 仅包含表头行，没有数据行',
      suggestion: '请确认筛选条件是否过严或忘记写入数据。',
    })
  }
  const mismatchedRows: number[] = []
  for (let index = 1; index < rows.length; index += 1) {
    if (rows[index]!.length !== expectedColumns) {
      if (mismatchedRows.length < 5) mismatchedRows.push(index + 1)
    }
  }
  if (mismatchedRows.length > 0) {
    pushIssue({
      severity: 'warning',
      code: 'csv_column_mismatch',
      message: `CSV 第 ${mismatchedRows.join('、')} 行列数与表头（${expectedColumns} 列）不一致`,
      suggestion: '请使用标准 csv.writer / pandas.to_csv 输出，确保含逗号或换行的字段正确加引号转义。',
    })
  }
  checkPlaceholders(text.slice(0, 65_536), pushIssue)
}

function inspectTextDocument(
  bytes: Buffer,
  formatType: 'markdown' | 'text',
  metrics: Record<string, string | number | boolean>,
  pushIssue: (issue: ArtifactVerificationIssue) => void,
) {
  const text = bytes.toString('utf8')
  const trimmed = text.trim()
  metrics['charCount'] = text.length
  metrics['lineCount'] = text ? text.split(/\r?\n/).length : 0
  if (text.includes('\uFFFD')) {
    pushIssue({
      severity: 'error',
      code: 'invalid_utf8',
      message: '文本文件包含无效 UTF-8 字符（乱码替换符 U+FFFD）',
      suggestion: '请以 UTF-8 编码重新保存。',
    })
  }
  if (!trimmed) {
    pushIssue({
      severity: 'error',
      code: 'text_blank',
      message: '文件内容全为空白字符',
      suggestion: '请写入完整内容后保存。',
    })
    return
  }
  if (formatType === 'markdown') {
    const fences = (text.match(/^[ \t]*```/gm) ?? []).length
    if (fences % 2 !== 0) {
      pushIssue({
        severity: 'warning',
        code: 'markdown_unclosed_fence',
        message: 'Markdown 存在未闭合的代码块围栏（``` 数量为奇数）',
        suggestion: '请补齐缺失的 ``` 闭合行，避免后续正文渲染异常。',
      })
    }
  }
  checkPlaceholders(text.slice(0, 65_536), pushIssue)
}

function inspectImage(
  bytes: Buffer,
  formatType: 'png' | 'jpg',
  metrics: Record<string, string | number | boolean>,
  pushIssue: (issue: ArtifactVerificationIssue) => void,
) {
  const dimensions = formatType === 'png' ? readPngDimensions(bytes) : readJpegDimensions(bytes)
  if (dimensions) {
    metrics['width'] = dimensions.width
    metrics['height'] = dimensions.height
    if (dimensions.width < 16 || dimensions.height < 16) {
      pushIssue({
        severity: 'warning',
        code: 'image_too_small',
        message: `图片尺寸异常偏小（${dimensions.width}×${dimensions.height} px）`,
        suggestion: '请检查图表导出分辨率（建议 dpi >= 150）。',
      })
    }
  }
}

// ---------------------------------------------------------------------------
// Visual preview rendering (soffice + pdftoppm inside execution container)
// ---------------------------------------------------------------------------

async function renderDocumentPreview(params: {
  name: string
  formatType: string
  sourceFile: string
  workspaceDirectory: string
  attemptId: string
  maxPreviewPages: number
  remoteExecution?: VerifyArtifactOptions['remoteExecution']
  signal: AbortSignal
}): Promise<{ images: string[]; error?: string }> {
  const { name, formatType, sourceFile, workspaceDirectory, attemptId, maxPreviewPages, remoteExecution, signal } = params
  if (!remoteExecution) {
    return { images: [], error: '当前运行未启用执行容器，无法渲染视觉预览图' }
  }

  const stem = safePreviewFolderName(name)
  const relativePreviewDir = posix.join('work', 'verify-preview', stem)
  const previewDir = resolve(workspaceDirectory, 'work', 'verify-preview', stem)
  await rm(previewDir, { recursive: true, force: true }).catch(() => undefined)
  await mkdir(previewDir, { recursive: true })

  let pdfPath = sourceFile
  if (OFFICE_CONVERTIBLE_TYPES.has(formatType)) {
    const convertResult = await remoteExecution.exec(attemptId, workspaceDirectory, {
      argv: [
        'soffice',
        '--headless',
        '--nologo',
        '--nodefault',
        '--norestore',
        '--nofirststartwizard',
        '-env:UserInstallation=file:///tmp/lo-verify',
        '--convert-to',
        'pdf',
        '--outdir',
        previewDir,
        sourceFile,
      ],
      cwd: workspaceDirectory,
      maxOutputBytes: Math.min(EXECUTION_CONTAINER_LIMITS.maxOutputBytes, 128 * 1024),
      timeoutMs: SOFFICE_TIMEOUT_MS,
      mayLeaveProcesses: true,
    }, signal)
    if (convertResult.timedOut || convertResult.exitCode !== 0) {
      const detail = (convertResult.stderr || convertResult.stdout || '').trim().slice(0, 240)
      return {
        images: [],
        error: convertResult.timedOut
          ? 'LibreOffice 转 PDF 超时（60s），未能生成视觉预览图'
          : `LibreOffice 转 PDF 失败（exit=${convertResult.exitCode ?? 'unknown'}）${detail ? `：${detail}` : ''}`,
      }
    }
    const generatedFiles = await readdir(previewDir).catch(() => [])
    const pdfFile = generatedFiles.find(file => file.toLowerCase().endsWith('.pdf'))
    if (!pdfFile) {
      return { images: [], error: 'LibreOffice 未产出 PDF 文件，未能生成视觉预览图' }
    }
    pdfPath = join(previewDir, pdfFile)
  }

  const renderResult = await remoteExecution.exec(attemptId, workspaceDirectory, {
    argv: [
      'pdftoppm',
      '-png',
      '-r',
      '150',
      '-f',
      '1',
      '-l',
      String(maxPreviewPages),
      pdfPath,
      join(previewDir, 'page'),
    ],
    cwd: workspaceDirectory,
    maxOutputBytes: Math.min(EXECUTION_CONTAINER_LIMITS.maxOutputBytes, 128 * 1024),
    timeoutMs: PDFTOPPM_TIMEOUT_MS,
  }, signal)

  if (renderResult.timedOut || renderResult.exitCode !== 0) {
    const detail = (renderResult.stderr || renderResult.stdout || '').trim().slice(0, 240)
    return {
      images: [],
      error: renderResult.timedOut
        ? 'pdftoppm 渲染 PNG 超时（45s）'
        : `pdftoppm 渲染 PNG 失败（exit=${renderResult.exitCode ?? 'unknown'}）${detail ? `：${detail}` : ''}`,
    }
  }

  const renderedFiles = (await readdir(previewDir).catch(() => []))
    .filter(file => /^page-\d+\.png$/i.test(file))
    .sort((left, right) => extractTrailingNumber(left) - extractTrailingNumber(right))

  if (renderedFiles.length === 0) {
    return { images: [], error: '未生成任何 PNG 预览图' }
  }

  return {
    images: renderedFiles.map(file => posix.join(relativePreviewDir, file)),
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function safePreviewFolderName(fileName: string): string {
  const base = fileName.slice(0, fileName.length - extname(fileName).length)
  const slug = base.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'artifact'
  const hash = createHash('sha256').update(fileName).digest('hex').slice(0, 8)
  return `${slug}-${hash}`
}

function checkPlaceholders(text: string, pushIssue: (issue: ArtifactVerificationIssue) => void) {
  for (const { pattern, label } of PLACEHOLDER_PATTERNS) {
    if (pattern.test(text)) {
      pushIssue({
        severity: 'warning',
        code: 'placeholder_detected',
        message: `内容中检测到疑似未替换占位符（${label}）`,
        suggestion: '请确认所有章节、数据与模板占位文本均已替换为真实内容。',
      })
      return
    }
  }
}

function stripHtmlToText(html: string): string {
  return html
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function parseXlsxSharedStrings(bytes: Buffer | undefined): string[] {
  if (!bytes) return []
  const xml = bytes.toString('utf8')
  return [...xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map(match => {
    const inner = (match[1] ?? '').replace(/<rPh\b[\s\S]*?<\/rPh>/g, '')
    return [...inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map(item => decodeXmlEntities(item[1] ?? '')).join('')
  })
}

function resolveXlsxSheets(parts: Map<string, Buffer>): { name: string; xml: string }[] {
  const workbookXml = parts.get('xl/workbook.xml')?.toString('utf8') ?? ''
  const relsXml = parts.get('xl/_rels/workbook.xml.rels')?.toString('utf8') ?? ''
  const relTargets = new Map<string, string>()
  for (const match of relsXml.matchAll(/<(?:\w+:)?Relationship\b([^>]*)>/g)) {
    const attrs = match[1] ?? ''
    const id = /\bId="([^"]+)"/.exec(attrs)?.[1]
    const target = /\bTarget="([^"]+)"/.exec(attrs)?.[1]
    if (id && target) {
      const normalized = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`
      relTargets.set(id, normalized.toLowerCase())
    }
  }

  const sheets: { name: string; xml: string }[] = []
  for (const match of workbookXml.matchAll(/<(?:\w+:)?sheet\b([^>]*)\/?>/g)) {
    const attrs = match[1] ?? ''
    const name = decodeXmlEntities(/\bname="([^"]+)"/.exec(attrs)?.[1] ?? 'Sheet')
    const relId = /\b(?:r:)?id="([^"]+)"/.exec(attrs)?.[1]
    const target = relId ? relTargets.get(relId) : undefined
    const buffer = target ? parts.get(target) : undefined
    if (buffer) sheets.push({ name, xml: buffer.toString('utf8') })
  }

  if (sheets.length > 0) return sheets

  // Fallback: enumerate xl/worksheets/sheet*.xml directly if rels were omitted.
  return [...parts.entries()]
    .filter(([key]) => /^xl\/worksheets\/sheet\d+\.xml$/.test(key))
    .sort(([left], [right]) => extractTrailingNumber(left) - extractTrailingNumber(right))
    .map(([key, buffer], index) => ({
      name: `Sheet${index + 1}`,
      xml: buffer.toString('utf8'),
      key,
    }))
    .map(({ name, xml }) => ({ name, xml }))
}

function slideNumber(path: string): number {
  const match = /slide(\d+)\.xml$/.exec(path)
  return match ? Number(match[1]) : 0
}

function extractTrailingNumber(value: string): number {
  const match = /(\d+)(?:\.[^.]+)?$/.exec(value)
  return match ? Number(match[1]) : 0
}

function decodeXmlEntities(value: string): string {
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', '\'')
    .replaceAll('&amp;', '&')
}

function parseCsvSample(text: string, maxRows: number): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!
    if (inQuotes) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"'
          index += 1
        } else {
          inQuotes = false
        }
      } else {
        field += char
      }
      continue
    }
    if (char === '"') {
      inQuotes = true
    } else if (char === ',') {
      row.push(field)
      field = ''
    } else if (char === '\r' || char === '\n') {
      if (char === '\r' && text[index + 1] === '\n') index += 1
      row.push(field)
      if (row.some(cell => cell.trim() !== '')) rows.push(row)
      row = []
      field = ''
      if (rows.length >= maxRows) return rows
    } else {
      field += char
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field)
    if (row.some(cell => cell.trim() !== '')) rows.push(row)
  }
  return rows
}

function readPngDimensions(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 24) return null
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
  }
}

function readJpegDimensions(bytes: Buffer): { width: number; height: number } | null {
  let offset = 2
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) break
    const marker = bytes[offset + 1]!
    if (marker === 0xd9 || marker === 0xda) break
    const segmentLength = bytes.readUInt16BE(offset + 2)
    if (segmentLength < 2 || offset + 2 + segmentLength > bytes.length) break
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)
      || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      return {
        height: bytes.readUInt16BE(offset + 5),
        width: bytes.readUInt16BE(offset + 7),
      }
    }
    offset += 2 + segmentLength
  }
  return null
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}
