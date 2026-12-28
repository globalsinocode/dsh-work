import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { zip } from '../../testing/office-fixtures.ts'
import { verifyWorkspaceArtifacts } from './artifact-verifier.ts'
import { commandEnvironment } from './docker-execution-backend.ts'

async function withWorkspace(fn: (workspace: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-verify-artifact-'))
  try {
    await mkdir(join(dir, 'output'), { recursive: true })
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function makeXlsx(sheets: { name: string; xml: string }[], sharedStrings: string[] = []): Buffer {
  const rels = sheets.map((_, index) =>
    `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`,
  ).join('')
  const sheetNodes = sheets.map((sheet, index) =>
    `<sheet name="${sheet.name}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`,
  ).join('')
  const entries: Record<string, string | Buffer> = {
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    'xl/workbook.xml': `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheetNodes}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`,
  }
  if (sharedStrings.length > 0) {
    entries['xl/sharedStrings.xml'] = `<sst>${sharedStrings.map(value => `<si><t>${value}</t></si>`).join('')}</sst>`
  }
  sheets.forEach((sheet, index) => {
    entries[`xl/worksheets/sheet${index + 1}.xml`] = `<worksheet><sheetData>${sheet.xml}</sheetData></worksheet>`
  })
  return zip(entries)
}

function makeDocx(bodyXml: string): Buffer {
  return zip({
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    'word/document.xml': `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${bodyXml}</w:body></w:document>`,
  })
}

function makePptx(slides: string[]): Buffer {
  const entries: Record<string, string | Buffer> = {
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    'ppt/presentation.xml': '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>',
  }
  slides.forEach((slideXml, index) => {
    entries[`ppt/slides/slide${index + 1}.xml`] = `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">${slideXml}</p:sld>`
  })
  return zip(entries)
}

function minimalPng(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0)
  buffer.writeUInt32BE(13, 8)
  buffer.write('IHDR', 12, 'ascii')
  buffer.writeUInt32BE(width, 16)
  buffer.writeUInt32BE(height, 20)
  return buffer
}

test('verifyWorkspaceArtifacts reports empty output/ and rejects traversal or symlink paths', async () => {
  await withWorkspace(async workspace => {
    const empty = await verifyWorkspaceArtifacts({}, {
      workspaceDirectory: workspace,
      attemptId: 'attempt-1',
      imageReading: true,
      signal: new AbortController().signal,
    })
    assert.equal(empty.ok, false)
    assert.equal(empty.checkedCount, 0)
    assert.match(empty.summary, /尚无任何成果文件/)

    await assert.rejects(
      verifyWorkspaceArtifacts({ path: '../secret.txt' }, {
        workspaceDirectory: workspace,
        attemptId: 'attempt-1',
        imageReading: true,
        signal: new AbortController().signal,
      }),
      /顶层目录下的单个文件名/,
    )

    await writeFile(join(workspace, 'outside.txt'), 'secret')
    await symlink(join(workspace, 'outside.txt'), join(workspace, 'output', 'link.txt'))
    await assert.rejects(
      verifyWorkspaceArtifacts({ path: 'link.txt' }, {
        workspaceDirectory: workspace,
        attemptId: 'attempt-1',
        imageReading: true,
        signal: new AbortController().signal,
      }),
      /不是普通文件/,
    )
  })
})

test('verifyWorkspaceArtifacts catches platform compliance errors before completion', async () => {
  await withWorkspace(async workspace => {
    await writeFile(join(workspace, 'output', 'empty.md'), '')
    await writeFile(join(workspace, 'output', 'bad.exe'), 'MZ')
    await writeFile(join(workspace, 'output', 'fake.pdf'), 'not a pdf')

    const result = await verifyWorkspaceArtifacts({}, {
      workspaceDirectory: workspace,
      attemptId: 'attempt-1',
      imageReading: true,
      signal: new AbortController().signal,
    })
    assert.equal(result.ok, false)
    assert.equal(result.checkedCount, 3)
    const byName = new Map(result.files.map(file => [file.name, file]))
    assert.equal(byName.get('empty.md')?.issues[0]?.code, 'empty_file')
    assert.equal(byName.get('bad.exe')?.issues[0]?.code, 'unsupported_format')
    assert.equal(byName.get('fake.pdf')?.issues[0]?.code, 'content_mismatch')
  })
})

test('verifyWorkspaceArtifacts validates HTML external resources, allows normal links and flags placeholders', async () => {
  await withWorkspace(async workspace => {
    await writeFile(
      join(workspace, 'output', 'clean.html'),
      '<!DOCTYPE html><html><head><meta charset="UTF-8"><title>报告</title></head><body><h1>销售总结</h1><p>本季度收入增长 18%，详见 <a href="https://example.com/ref">公开说明</a>。</p></body></html>',
    )
    await writeFile(
      join(workspace, 'output', 'external.html'),
      '<!DOCTYPE html><html><head><meta charset="UTF-8"><script src="https://cdn.example.com/chart.js"></script><style>.bg{background:url(//cdn.example.com/a.png)}</style></head><body><p>核心数据 TODO 待补充，此处正文长度超过二十个字用于测试。</p></body></html>',
    )

    const clean = await verifyWorkspaceArtifacts({ path: 'output/clean.html' }, {
      workspaceDirectory: workspace,
      attemptId: 'attempt-1',
      imageReading: true,
      signal: new AbortController().signal,
    })
    assert.equal(clean.ok, true)
    assert.equal(clean.files[0]?.status, 'pass')
    assert.equal(clean.files[0]?.metrics['externalResourceCount'], 0)

    const broken = await verifyWorkspaceArtifacts({ path: 'external.html' }, {
      workspaceDirectory: workspace,
      attemptId: 'attempt-1',
      imageReading: true,
      signal: new AbortController().signal,
    })
    assert.equal(broken.ok, false)
    assert.equal(broken.files[0]?.status, 'error')
    assert.ok(broken.files[0]?.issues.some(issue => issue.code === 'html_external_resource' && issue.severity === 'error'))
    assert.ok(broken.files[0]?.issues.some(issue => issue.code === 'placeholder_detected' && issue.severity === 'warning'))
  })
})

test('verifyWorkspaceArtifacts detects Excel formula errors, uncached formulas and empty sheets', async () => {
  await withWorkspace(async workspace => {
    const xlsx = makeXlsx([
      {
        name: '总览',
        xml: '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><f>SUM(B2:B3)</f><v>100</v></c></row>'
          + '<row r="2"><c r="B2" t="e"><v>#DIV/0!</v></c><c r="C2"><f>B2/0</f></c></row>',
      },
      { name: '空表', xml: '' },
    ], ['收入'])
    await writeFile(join(workspace, 'output', 'summary.xlsx'), xlsx)

    const result = await verifyWorkspaceArtifacts({ path: 'summary.xlsx' }, {
      workspaceDirectory: workspace,
      attemptId: 'attempt-1',
      imageReading: true,
      signal: new AbortController().signal,
    })
    assert.equal(result.ok, false)
    const file = result.files[0]!
    assert.equal(file.status, 'error')
    assert.equal(file.metrics['sheetCount'], 2)
    assert.equal(file.metrics['formulaErrorCount'], 1)
    assert.ok(file.issues.some(issue => issue.code === 'xlsx_formula_error' && issue.message.includes('总览!B2: #DIV/0!')))
    assert.ok(file.issues.some(issue => issue.code === 'xlsx_uncached_formulas'))
    assert.ok(file.issues.some(issue => issue.code === 'xlsx_empty_sheet' && issue.message.includes('空表')))
  })
})

test('verifyWorkspaceArtifacts checks DOCX, PPTX, CSV, Markdown and PNG quality metrics', async () => {
  await withWorkspace(async workspace => {
    await writeFile(join(workspace, 'output', 'doc.docx'), makeDocx('<w:p><w:r><w:t>季度分析正文内容</w:t></w:r></w:p><w:tbl><w:tr/></w:tbl>'))
    await writeFile(join(workspace, 'output', 'empty.docx'), makeDocx('<w:p/>'))
    await writeFile(join(workspace, 'output', 'deck.pptx'), makePptx([
      '<a:t>第一页核心结论</a:t>',
      `<a:t>${'高密度文字'.repeat(110)}</a:t>`,
      '',
    ]))
    await writeFile(join(workspace, 'output', 'table.csv'), '部门,金额\n销售,100\n研发,200,多余列\n')
    await writeFile(join(workspace, 'output', 'notes.md'), '# 标题\n```python\nprint(1)\n')
    await writeFile(join(workspace, 'output', 'chart.png'), minimalPng(800, 600))

    const result = await verifyWorkspaceArtifacts({}, {
      workspaceDirectory: workspace,
      attemptId: 'attempt-1',
      imageReading: true,
      signal: new AbortController().signal,
    })
    assert.equal(result.ok, false)
    const byName = new Map(result.files.map(file => [file.name, file]))
    assert.equal(byName.get('doc.docx')?.status, 'pass')
    assert.equal(byName.get('doc.docx')?.metrics['tables'], 1)
    assert.equal(byName.get('empty.docx')?.status, 'error')
    assert.ok(byName.get('deck.pptx')?.issues.some(issue => issue.code === 'pptx_dense_slides'))
    assert.ok(byName.get('deck.pptx')?.issues.some(issue => issue.code === 'pptx_empty_slides'))
    assert.ok(byName.get('table.csv')?.issues.some(issue => issue.code === 'csv_column_mismatch'))
    assert.ok(byName.get('notes.md')?.issues.some(issue => issue.code === 'markdown_unclosed_fence'))
    assert.equal(byName.get('chart.png')?.metrics['width'], 800)
    assert.equal(byName.get('chart.png')?.metrics['height'], 600)
  })
})

test('verifyWorkspaceArtifacts renders visual preview PNGs via execution container and reports cleanly when unavailable', async () => {
  await withWorkspace(async workspace => {
    await writeFile(join(workspace, 'output', 'report.docx'), makeDocx('<w:p><w:r><w:t>正式季度报告</w:t></w:r></w:p>'))

    const noContainer = await verifyWorkspaceArtifacts({ path: 'report.docx', renderPreview: true }, {
      workspaceDirectory: workspace,
      attemptId: 'attempt-1',
      imageReading: true,
      signal: new AbortController().signal,
    })
    assert.equal(noContainer.ok, true)
    assert.deepEqual(noContainer.files[0]?.previewImages, [])
    assert.match(noContainer.files[0]?.previewError ?? '', /未启用执行容器/)

    const commands: string[][] = []
    const rendered = await verifyWorkspaceArtifacts({ path: 'report.docx', renderPreview: true, maxPreviewPages: 4 }, {
      workspaceDirectory: workspace,
      attemptId: 'attempt-1',
      remoteExecution: {
        async exec(_attemptId, _ws, command) {
          commandEnvironment(command) // 真实容器会拒绝不允许的环境变量
          commands.push(command.argv)
          if (command.argv[0] === 'soffice') {
            const outdir = command.argv[command.argv.indexOf('--outdir') + 1]!
            await writeFile(join(outdir, 'report.pdf'), '%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n')
          } else if (command.argv[0] === 'pdftoppm') {
            const prefix = command.argv[command.argv.length - 1]!
            await writeFile(`${prefix}-2.png`, minimalPng(1200, 900))
            await writeFile(`${prefix}-1.png`, minimalPng(1200, 900))
          }
          return { exitCode: 0, stdout: '', stderr: '', timedOut: false, truncated: false, durationMs: 12 }
        },
      },
      imageReading: true,
      signal: new AbortController().signal,
    })
    assert.equal(rendered.ok, true)
    assert.equal(commands.length, 2)
    assert.equal(commands[0]?.[0], 'soffice')
    assert.equal(commands[1]?.[0], 'pdftoppm')
    assert.equal(rendered.files[0]?.previewError, undefined)
    assert.equal(rendered.files[0]?.previewImages.length, 2)
    assert.match(rendered.files[0]?.previewImages[0] ?? '', /^work\/verify-preview\/report-[0-9a-f]{8}\/page-1\.png$/)
    assert.match(rendered.files[0]?.previewImages[1] ?? '', /^work\/verify-preview\/report-[0-9a-f]{8}\/page-2\.png$/)
    assert.match(rendered.summary, /read_image/)

    // 模型不能看图：即使传了 renderPreview 也不渲染、不要求看图，静态质检照常。
    const textOnly = await verifyWorkspaceArtifacts({ path: 'report.docx', renderPreview: true }, {
      workspaceDirectory: workspace,
      attemptId: 'attempt-1',
      remoteExecution: { exec: async () => { throw new Error('不应渲染预览') } },
      imageReading: false,
      signal: new AbortController().signal,
    })
    assert.equal(textOnly.ok, true)
    assert.deepEqual(textOnly.files[0]?.previewImages, [])
    assert.equal(textOnly.files[0]?.previewError, undefined)
    assert.doesNotMatch(JSON.stringify(textOnly), /read_image/)
  })
})
