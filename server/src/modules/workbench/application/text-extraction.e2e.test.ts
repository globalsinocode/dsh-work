import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { zip } from '../../../testing/office-fixtures.ts'
import { resolveExecutionContainerUser } from '../../runtime/attempt-execution-containers.ts'
import type { ArtifactTextExtraction, BinaryTextType } from './container-artifact-text-extractor.ts'
import { createTextExtractor, type RecoveringTextExtractor } from './extraction-container.ts'
import { MAX_EXTRACTED_TEXT_BYTES } from './extracted-text.ts'

// 附件解析方案 P1：平台解析脚本在真实执行镜像中的结果。需要 Docker 与 DSH_WORK_EXECUTION_E2E_IMAGE。
const image = process.env.DSH_WORK_EXECUTION_E2E_IMAGE
const skip = !image ? 'DSH_WORK_EXECUTION_E2E_IMAGE is not set'
  : spawnSync('docker', ['info'], { timeout: 15_000 }).status !== 0 ? 'Docker is not available' : false
const projectRoot = resolve(import.meta.dirname, '../../../../..')

describe('text extraction in the execution image', { skip, timeout: 300_000 }, () => {
  let root: string
  let samples: string
  let extractor: RecoveringTextExtractor

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-text-extraction-'))
    samples = join(root, 'samples')
    await mkdir(samples)
    const user = resolveExecutionContainerUser()
    const made = spawnSync('docker', [
      'run', '--rm', '--pull', 'never', '--network', 'none', '--user', user, '--tmpfs', '/home/exec:mode=1777', '-e', 'HOME=/home/exec',
      '--mount', `type=bind,src=${join(import.meta.dirname, 'testing')},dst=/testing,readonly`,
      '--mount', `type=bind,src=${samples},dst=/samples`, '--workdir', '/samples', '--entrypoint', 'python', image!, '-B', '/testing/extraction_samples.py',
    ], { encoding: 'utf8', timeout: 180_000 })
    assert.equal(made.status, 0, made.stderr)
    extractor = createTextExtractor({ image, scriptRoot: join(projectRoot, 'server/config/execution'), workRoot: join(root, 'work'), maxContainers: 2 })
  })

  after(async () => {
    extractor?.close()
    if (root) await rm(root, { recursive: true, force: true })
  })

  async function parse(name: string, bytes?: Buffer): Promise<ArtifactTextExtraction> {
    const type = name.split('.').at(-1) as BinaryTextType
    const [result] = await extractor.extract([{ name, type, bytes: bytes ?? await readFile(join(samples, name)) }])
    assert.ok(result)
    return result
  }
  async function text(name: string, bytes?: Buffer) {
    const result = await parse(name, bytes)
    assert.ok(result.ok, `${name}: ${result.ok ? '' : result.code}`)
    assert.ok(Buffer.byteLength(result.text) <= MAX_EXTRACTED_TEXT_BYTES, name)
    return { ...result, lines: result.text.split('\n') }
  }
  async function failure(name: string, bytes?: Buffer) {
    const result = await parse(name, bytes)
    return result.ok ? `parsed: ${result.text.slice(0, 80)}` : result.code
  }

  it('reads Chinese PDFs, also with a predefined encoding, and PDFs that only restrict editing', async () => {
    assert.match((await text('embedded.pdf')).text, /第 ?399 ?段，应收账款与库存/)
    assert.equal((await text('gbk.pdf')).text, '增值税发票')
    assert.match((await text('restricted.pdf', await readFile(join(samples, 'restricted/embedded.pdf')))).text, /应收账款与库存/)
  })

  it('tells scans, undecodable text and locked or damaged PDFs apart', async () => {
    assert.equal(await failure('scan.pdf'), 'PDF_SCANNED')
    assert.equal(await failure('nomap.pdf'), 'PDF_TEXT_UNDECODABLE')
    assert.equal(await failure('locked.pdf', await readFile(join(samples, 'locked/embedded.pdf'))), 'PDF_UNREADABLE')
    assert.equal(await failure('damaged.pdf', Buffer.from('%PDF-1.7 broken')), 'PDF_UNREADABLE')
    assert.equal(await failure('brackets.pdf'), 'PDF_SCANNED', 'used to block the parser for a minute')
    assert.match((await text('slides.pdf')).text, /Quarterly revenue/, 'full-page pictures with real text are not a scan')
  })

  describe('with recognition of scans', () => {
    let plain: RecoveringTextExtractor
    before(() => {
      plain = extractor
      extractor = createTextExtractor({ image, scriptRoot: join(projectRoot, 'server/config/execution'), workRoot: join(root, 'scans'), maxContainers: 2, recognizeScans: true })
    })
    after(() => {
      extractor.close()
      extractor = plain
    })
    const page = [
      '本合同自双方签字盖章之日起生效，有效期为三年，期满前可以书面续签。',
      '物料名称\t数量\t金额', '不锈钢法兰\t334\t66,539.48', '无缝钢管\t567\t316,340.64', '密封垫片\t53\t15,437.31',
    ]

    it('reads the pages of a scan in rows, says where the text comes from and names pages without text', async () => {
      const { lines, pageCount } = await text('recognized.pdf')
      assert.deepEqual(lines, ['（由扫描件识别，可能有错漏。）', '', '## 第 1 页', ...page, '', '## 第 2 页', '（没有识别出可用的文字）'])
      assert.equal(pageCount, 2)
    })

    it('turns pages that were scanned upside down or sideways', async () => {
      for (const angle of [180, 90, 270]) assert.deepEqual((await text(`turned-${angle}.pdf`)).lines.slice(3), page, `${angle}`)
      assert.deepEqual((await text('few-turned.pdf')).lines.slice(3), ['编号 HT-48806', '908'])
    })

    it('reads at most ten pages and says how many, and still refuses scans without readable text', async () => {
      const { lines } = await text('many-scans.pdf')
      // Fewer than ten when the machine is too busy to read them in time.
      const read = Number(/^（由扫描件识别，可能有错漏；仅含部分内容：共 12 页，只识别了前 (\d+) 页。）$/.exec(lines[0]!)?.[1])
      assert.ok(read >= 1 && read <= 10, lines[0])
      assert.equal(lines.filter(line => line.startsWith('## 第 ')).length, read)
      assert.equal(await failure('blank-scans.pdf'), 'PDF_SCANNED')
      assert.equal(await failure('nomap.pdf'), 'PDF_TEXT_UNDECODABLE', 'not a scan')
    })

    it('reads two columns one after the other', async () => {
      const column = (side: string) => [...'一二三四五六七八'].map(row => `${side}栏第${row}行，双方应当按照约定履行义务`)
      assert.deepEqual((await text('columns.pdf')).lines.slice(3), ['采购框架合同双栏排版补充条款', ...column('左'), ...column('右')])
    })

    it('keeps the pages it read when a later one cannot be read or takes too long', async () => {
      assert.deepEqual((await text('strip.pdf')).lines.slice(2), ['## 第 1 页', ...page, '', '## 第 2 页', '（没有识别出可用的文字）'])
      // The first page counts as read at once, the second never ends.
      const output = join(root, 'late')
      await mkdir(output)
      const slow = [
        'import runpy, time', 'script = runpy.run_path("/skill/extract_artifact_text.py")', 'scope = script["recognize_pdf"].__globals__',
        'box = [[0, 0], [90, 0], [90, 9], [0, 9]]', 'calls = []',
        'def read(engine, image):', '    calls.append(1)', '    if len(calls) > 1: time.sleep(60)', '    return [(1.0, "第一页正文", box)]',
        'scope["recognize_page"] = read', 'scope["FILE_SECONDS"] = 12', 'script["main"](["--recognize", "recognized.pdf"])',
      ].join('\n')
      const run = spawnSync('docker', [
        'run', '--rm', '--pull', 'never', '--network', 'none', '--user', resolveExecutionContainerUser(), '--tmpfs', '/tmp:mode=1777', '-e', 'HOME=/tmp',
        '--mount', `type=bind,src=${join(projectRoot, 'server/config/execution')},dst=/skill,readonly`,
        '--mount', `type=bind,src=${samples},dst=/input,readonly`, '--mount', `type=bind,src=${output},dst=/output`,
        '--entrypoint', 'python', image!, '-I', '-B', '-c', slow,
      ], { encoding: 'utf8', timeout: 60_000 })
      assert.equal(run.status, 0, run.stderr)
      assert.equal(await readFile(join(output, '0.txt'), 'utf8'), '（由扫描件识别，可能有错漏；仅含部分内容：共 2 页，只识别了前 1 页。）\n\n## 第 1 页\n第一页正文')
    })

    it('holds the container to its memory, swap included', async () => {
      const scan = text('recognized.pdf')
      const docker = (...args: string[]) => spawnSync('docker', args, { encoding: 'utf8', timeout: 15_000 }).stdout.trim()
      let limits = ''
      for (const until = Date.now() + 20_000; !limits && Date.now() < until;) {
        for (const name of docker('ps', '--filter', 'name=dsh-py-', '--format', '{{.Names}}').split('\n').filter(Boolean)) {
          const found = docker('inspect', name, '--format', '{{.HostConfig.Memory}} {{.HostConfig.MemorySwap}}')
          if (found.startsWith('1610612736')) limits = found
        }
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      await scan
      assert.equal(limits, '1610612736 1610612736')
    })

    it('parses other files while a scan is being read', async () => {
      const scan = text('turned-90.pdf').then(() => 'scan')
      assert.equal(await Promise.race([scan, text('small.xlsx').then(() => 'workbook')]), 'workbook')
      await scan
    })
  })

  it('keeps the beginning of long documents and says so in the first line', async () => {
    const pages = await text('pages.pdf')
    assert.equal(pages.pageCount, 260)
    assert.match(pages.lines[0]!, /仅含部分内容/)
    assert.equal(pages.text.match(/page text/g)?.length, 200)
    const long = await text('long.docx')
    assert.match(long.lines[0]!, /仅含部分内容/)
    assert.ok(Buffer.byteLength(long.text) > MAX_EXTRACTED_TEXT_BYTES - 1000)
  })

  it('shows small workbooks whole and large ones as counts plus the first rows of every sheet', async () => {
    const small = await text('small.xlsx')
    assert.equal(small.lines.slice(0, 2).join('|'), '# XLSX 文件摘要|工作表：1；数据行：51；单元格：204')
    assert.equal(small.lines.at(-1), '0\t49\t98\t147')
    for (const name of ['large.xlsx', 'unique.xlsx']) {
      const large = await text(name)
      assert.equal(large.lines.slice(0, 3).join('|'), '# XLSX 文件摘要（仅含部分内容）|完整数据请读取原始文件。|工作表：2；数据行：98002；单元格：1960040')
      assert.deepEqual(large.lines.filter(line => line.startsWith('## ')), ['## 明细1（49001 行 × 20 列，以下为前 100 行）', '## 明细2（49001 行 × 20 列，以下为前 100 行）'])
      assert.equal(large.rowCount, 98_002)
    }
    const sheets = await text('sheets.xlsx')
    assert.equal(sheets.sheetCount, 40)
    assert.equal(sheets.lines.filter(line => /^## 明细\d+（6 行 × 3 列）$/.test(line)).length, 30)
    assert.equal(sheets.lines.at(-1), '- 明细40（6 行 × 3 列）')
    const wide = await text('wide.xlsx')
    assert.ok(wide.lines.filter(line => line.includes('\t')).length >= 6, 'the header and at least five rows, however wide')
  })

  it('reads workbooks with styles, properties or namespaces the library rejects, dates included', async () => {
    for (const name of ['plain.xlsx', 'fill.xlsx', 'color.xlsx', 'properties.xlsx', 'strict.xlsx']) {
      assert.match((await text(name)).lines.at(-1)!, /^日期\t2026-01-02/, name)
    }
  })

  it('cuts wide rows between cells and says how many columns are shown', async () => {
    const { lines } = await text('many-wide.xlsx')
    const heading = lines.find(line => line.startsWith('## 表0'))!
    const shown = Number(/较长的行只显示前几列（至少 (\d+) 列）/.exec(heading)?.[1])
    assert.ok(shown > 5 && shown < 120, heading)
    const row = lines[lines.indexOf(heading) + 1]!.split('\t')
    assert.equal(row.length, shown)
    assert.equal(row.at(-1), String(1234567.25 + shown - 1))
  })

  it('refuses archives that unpack beyond the limit, encrypted and damaged Office files', async () => {
    assert.equal(await failure('bomb.xlsx'), 'TOO_COMPLEX')
    assert.equal(await failure('encrypted.docx', Buffer.from([0xd0, 0xcf, 0x11, 0xe0])), 'FILE_UNREADABLE')
    assert.equal(await failure('empty.docx', zip({ 'other.xml': '<a/>' })), 'FILE_UNREADABLE')
  })

  const cell = (value: string, properties = '') => `<w:tc>${properties ? `<w:tcPr>${properties}</w:tcPr>` : ''}<w:p>${value ? `<w:r><w:t>${value}</w:t></w:r>` : ''}</w:p></w:tc>`
  const word = (body: string) => zip({ 'word/document.xml': `<?xml version="1.0"?><w:document xmlns:w="urn:w"><w:body>${body}</w:body></w:document>` })

  it('keeps DOCX tables aligned: merged, skipped and leading empty cells, several paragraphs, nested tables', async () => {
    const { lines } = await text('contract.docx', word([
      '<w:p><w:pPr><w:tabs><w:tab w:val="left"/></w:tabs></w:pPr><w:r><w:t>合同条款</w:t></w:r></w:p>',
      '<w:tbl><w:tblPr/>',
      `<w:tr>${cell('')}${cell('金额')}${cell('期限')}</w:tr>`,
      `<w:tr>${cell('付款与交付', '<w:gridSpan w:val="2"/>')}${cell('30 天')}</w:tr>`,
      `<w:tr><w:trPr><w:gridBefore w:val="1"/></w:trPr>${cell('1,200')}<w:tc><w:p><w:r><w:t>第一段</w:t></w:r></w:p><w:p><w:r><w:t>第二段</w:t></w:r></w:p></w:tc></w:tr>`,
      `<w:tr>${cell('附表')}<w:tc><w:tbl><w:tr>${cell('甲')}${cell('乙')}</w:tr></w:tbl><w:p/></w:tc>${cell('')}</w:tr>`,
      '</w:tbl><w:p><w:r><w:t>以上 &amp; 以下</w:t></w:r></w:p>',
    ].join('')))
    assert.deepEqual(lines, ['合同条款', '', '\t金额\t期限', '付款与交付\t\t30 天', '\t1,200\t第一段 第二段', '附表\t甲 乙', '以上 & 以下'])
  })

  it('reads DOCX content controls and tracked insertions, not deletions', async () => {
    const { lines } = await text('form.docx', word([
      '<w:sdt><w:sdtContent><w:p><w:r><w:t>整段控件</w:t></w:r></w:p></w:sdtContent></w:sdt>',
      '<w:p><w:r><w:t>甲方：</w:t></w:r><w:sdt><w:sdtContent><w:r><w:t>控件内容</w:t></w:r></w:sdtContent></w:sdt></w:p>',
      '<w:p><w:r><w:t>ABC</w:t><w:noBreakHyphen/><w:t>001</w:t></w:r></w:p>',
      '<w:p><w:ins><w:r><w:t>新增条款</w:t></w:r></w:ins><w:del><w:r><w:delText>删除条款</w:delText></w:r></w:del></w:p>',
      `<w:sdt><w:sdtContent><w:tbl><w:tr><w:sdt><w:sdtContent>${cell('控件单元格')}</w:sdtContent></w:sdt>${cell('乙')}</w:tr></w:tbl></w:sdtContent></w:sdt>`,
    ].join('')))
    assert.deepEqual(lines, ['整段控件', '甲方：控件内容', 'ABC-001', '新增条款', '', '控件单元格\t乙'])
  })

  it('places XLSX values by column, skips phonetic text and shows formulas without a saved value', async () => {
    const phonetic = '<r><t>東京</t></r><rPh sb="0" eb="2"><t>トウキョウ</t></rPh>'
    const { lines, rowCount } = await text('contracts.xlsx', workbook([
      `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>签约金额</t></is></c><c r="C1" t="inlineStr"><is>${phonetic}</is></c></row>`,
      '<row r="3"><c r="A3" t="inlineStr"><is><t>C2</t></is></c><c r="B3" s="0"/><c r="C3"><v>70</v></c></row>',
      '<row r="4"><c r="C4"><f>SUM(C1:C3)</f></c><c r="D4"><f>1+1</f><v>2</v></c></row>',
      '<row r="5"/>',
    ].join(''), `<si>${phonetic}</si>`))
    assert.deepEqual(lines.slice(1), ['工作表：1；数据行：3；单元格：7', '', '## 合同', '東京\t签约金额\t東京', 'C2\t\t70', '\t\t=SUM(C1:C3)\t2'])
    assert.equal(rowCount, 3)
  })
})

function workbook(rows: string, strings = '') {
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  const relations = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const packageRelations = 'http://schemas.openxmlformats.org/package/2006/relationships'
  const part = 'application/vnd.openxmlformats-officedocument.spreadsheetml'
  return zip({
    '[Content_Types].xml': `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="${part}.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${part}.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="${part}.sharedStrings+xml"/></Types>`,
    '_rels/.rels': `<Relationships xmlns="${packageRelations}"><Relationship Id="rId1" Type="${relations}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<workbook xmlns="${main}" xmlns:r="${relations}"><sheets><sheet name="合同" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${packageRelations}"><Relationship Id="rId1" Type="${relations}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${relations}/sharedStrings" Target="sharedStrings.xml"/></Relationships>`,
    'xl/sharedStrings.xml': `<sst xmlns="${main}">${strings}</sst>`,
    // The declared range claims every column of the sheet.
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="${main}"><dimension ref="A1:XFD1048576"/><sheetData>${rows}</sheetData></worksheet>`,
  })
}
