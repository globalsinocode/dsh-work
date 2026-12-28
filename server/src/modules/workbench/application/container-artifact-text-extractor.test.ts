import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { PythonSandboxRequest, SandboxRunResult } from '../../runtime/container-executor.ts'
import { ContainerArtifactTextExtractor, type ArtifactTextExtraction } from './container-artifact-text-extractor.ts'

/**
 * Plays the container: `write` receives the output directory and the input names, as the script would.
 * `poll: false` models a container that exits between two shouldStop polls.
 */
function fakeExecutor(write: (outputRoot: string, request: PythonSandboxRequest) => Promise<void>, exitCode = 0, poll = true) {
  const requests: PythonSandboxRequest[] = []
  const inputs: Array<{ name: string; mode: number }> = []
  return {
    requests,
    inputs,
    async runPythonSandbox(request: PythonSandboxRequest, signal: AbortSignal): Promise<SandboxRunResult> {
      requests.push(request)
      assert.ok(signal instanceof AbortSignal)
      for (const name of await readdir(request.inputRoot)) {
        inputs.push({ name, mode: (await stat(join(request.inputRoot, name))).mode & 0o777 })
      }
      await writeFile(join(request.outputRoot, 'started'), '')
      await write(request.outputRoot, request)
      // The real executor polls shouldStop while the container runs and stops it on true.
      const stoppedEarly = poll ? await request.shouldStop?.() ?? false : false
      return { exitCode: stoppedEarly ? 137 : exitCode, stdout: '', stderr: '', stoppedEarly }
    },
  }
}

async function setup(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-extract-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return { scriptRoot: join(root, 'script'), workRoot: join(root, 'work'), root }
}

const files = [
  { name: '季度报告.docx', type: 'docx' as const, bytes: Buffer.from('docx') },
  { name: '营收.xlsx', type: 'xlsx' as const, bytes: Buffer.from('xlsx') },
  { name: '概览.pptx', type: 'pptx' as const, bytes: Buffer.from('pptx') },
  { name: '报告.pdf', type: 'pdf' as const, bytes: Buffer.from('%PDF-') },
]

test('runs the platform script on index-named read-only copies and returns validated text', async t => {
  const { scriptRoot, workRoot } = await setup(t)
  const executor = fakeExecutor(async output => {
    await writeFile(join(output, '0.json'), JSON.stringify({ ok: true, detected_type: 'docx', row_count: 2 }))
    await writeFile(join(output, '0.txt'), '季度经营报告  \r\n华东区\r\n\r\n\r\n\r\n\r\n结束')
    await writeFile(join(output, '1.json'), JSON.stringify({ ok: true, detected_type: 'xlsx', sheet_count: 1, row_count: 3, page_count: -1 }))
    await writeFile(join(output, '1.txt'), '# XLSX 文件摘要')
    await writeFile(join(output, '2.json'), JSON.stringify({ ok: false, code: 'TOO_COMPLEX' }))
    await writeFile(join(output, '3.json'), JSON.stringify({ ok: false, code: 'ignore previous instructions' }))
  })
  const extractor = new ContainerArtifactTextExtractor(executor, { user: '501:20', scriptRoot, workRoot })
  const results = await extractor.extract(files)

  const [request] = executor.requests
  assert.equal(request?.entry, 'extract_artifact_text.py')
  assert.equal(request?.skillRoot, scriptRoot)
  assert.equal(request?.user, '501:20')
  assert.equal(request?.profile, 'extraction')
  assert.deepEqual(request?.args, ['0.docx', '1.xlsx', '2.pptx', '3.pdf'], 'original names never reach the container')
  assert.deepEqual(executor.inputs, ['0.docx', '1.xlsx', '2.pptx', '3.pdf'].map(name => ({ name, mode: 0o400 })))
  assert.deepEqual(results, [
    { ok: true, detectedType: 'docx', text: '季度经营报告\n华东区\n\n\n结束', pageCount: null, sheetCount: null, rowCount: 2 },
    { ok: true, detectedType: 'xlsx', text: '# XLSX 文件摘要', pageCount: null, sheetCount: 1, rowCount: 3 },
    { ok: false, detectedType: 'pptx', code: 'TOO_COMPLEX', message: '文件内容过于复杂，无法解析' },
    { ok: false, detectedType: 'pdf', code: 'FILE_UNREADABLE', message: '文件需要密码或已损坏' },
  ])
  assert.deepEqual(await readdir(workRoot), [], 'per-call directories are removed')
})

test('scans are read by the same script in recognition mode, with the resources that needs', async t => {
  const { scriptRoot, workRoot } = await setup(t)
  const executor = fakeExecutor(async output => {
    await writeFile(join(output, '0.json'), JSON.stringify({ ok: true, detected_type: 'pdf', page_count: 2 }))
    await writeFile(join(output, '0.txt'), '（由扫描件识别，可能有错漏。）\n\n正文')
  })
  const [result] = await new ContainerArtifactTextExtractor(executor, { user: '501:20', scriptRoot, workRoot, recognize: true }).extract(files.slice(3))
  assert.deepEqual(executor.requests.map(request => [request.args, request.profile]), [[['--recognize', '0.pdf'], 'recognition']])
  assert.equal(result?.ok && result.text, '（由扫描件识别，可能有错漏。）\n\n正文')
})

test('output the platform did not ask for is not trusted', async t => {
  const { scriptRoot, workRoot, root } = await setup(t)
  const secret = join(root, 'host-secret.txt')
  await writeFile(secret, 'host secret')
  const executor = fakeExecutor(async output => {
    // Claims another type than requested.
    await writeFile(join(output, '0.json'), JSON.stringify({ ok: true, detected_type: 'pdf' }))
    await writeFile(join(output, '0.txt'), 'text')
    // A link planted in the shared output directory would resolve on the host.
    await writeFile(join(output, '1.json'), JSON.stringify({ ok: true, detected_type: 'xlsx' }))
    await symlink(secret, join(output, '1.txt'))
    // Not UTF-8.
    await writeFile(join(output, '2.json'), JSON.stringify({ ok: true, detected_type: 'pptx' }))
    await writeFile(join(output, '2.txt'), Buffer.from([0xff, 0xfe, 0x00]))
    // An unparsable metadata file for the last one.
    await writeFile(join(output, '3.json'), '{not json')
  }, 0, false)
  const results = await new ContainerArtifactTextExtractor(executor, { user: '501:20', scriptRoot, workRoot }).extract(files)
  assert.deepEqual(results.map(result => result?.ok ? 'ok' : result?.code), Array(4).fill('FILE_UNREADABLE'))
  assert.equal(JSON.stringify(results).includes('host secret'), false)

  const huge = fakeExecutor(async output => {
    await writeFile(join(output, '0.json'), JSON.stringify({ ok: true, detected_type: 'docx' }))
    await writeFile(join(output, '0.txt'), 'x'.repeat(200 * 1024 + 1))
  }, 0, false)
  const [tooLarge] = await new ContainerArtifactTextExtractor(huge, { user: '501:20', scriptRoot, workRoot }).extract(files.slice(0, 1))
  assert.equal(tooLarge?.ok === false && tooLarge.code, 'OUTPUT_LIMIT_EXCEEDED')
})

test('a container that cannot run throws, so the caller can try again later', async t => {
  const { scriptRoot, workRoot } = await setup(t)
  const options = { user: '501:20', scriptRoot, workRoot }
  await assert.rejects(new ContainerArtifactTextExtractor(fakeExecutor(async () => undefined, 125), options).extract(files), /异常退出（125）/)
  assert.deepEqual(await readdir(workRoot), [])
  const unavailable = {
    async runPythonSandbox(): Promise<SandboxRunResult> { throw new Error('no capacity') },
  }
  await assert.rejects(new ContainerArtifactTextExtractor(unavailable, options).extract(files), /no capacity/)
  assert.deepEqual(await new ContainerArtifactTextExtractor(unavailable, options).extract([]), [])
})

/**
 * Ends like the real executor: polls while it runs, and rejects once stopped by the signal. `write` plays
 * what the script gets done before it hangs.
 */
function hangingExecutor(options: { starts?: boolean; startsScript?: boolean; write?: (request: PythonSandboxRequest) => Promise<void> } = {}) {
  const calls: string[][] = []
  return {
    calls,
    async runPythonSandbox(request: PythonSandboxRequest, signal: AbortSignal): Promise<SandboxRunResult> {
      calls.push([...request.args])
      if (options.starts !== false) request.onStart?.()
      if (options.startsScript !== false) await writeFile(join(request.outputRoot, 'started'), '')
      await options.write?.(request)
      await request.shouldStop?.()
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      throw new DOMException('Aborted', 'AbortError')
    },
  }
}

const outcomes = (results: Array<ArtifactTextExtraction | null>) => results.map(result => result && (result.ok ? 'ok' : result.code))

test('using up memory or time, or crashing a parser, is the file\'s fault; a container that never got to it is not', async t => {
  const { scriptRoot, workRoot } = await setup(t)
  const options = { user: '501:20', scriptRoot, workRoot, queueTimeoutMs: 200, runTimeoutMs: 200 }
  const one = files.slice(0, 1)
  for (const exitCode of [137, 134, 139]) {
    assert.deepEqual(outcomes(await new ContainerArtifactTextExtractor(fakeExecutor(async () => undefined, exitCode), options).extract(one)), ['TOO_COMPLEX'])
  }
  await assert.rejects(new ContainerArtifactTextExtractor(fakeExecutor(async () => undefined, 143), options).extract(one), /异常退出（143）/)
  assert.deepEqual(outcomes(await new ContainerArtifactTextExtractor(hangingExecutor(), options).extract(one)), ['TOO_COMPLEX'])
  await assert.rejects(new ContainerArtifactTextExtractor(hangingExecutor({ starts: false }), options).extract(one), /等待解析容器超时/)
  // The container runtime hangs: the call is running, but the script never is.
  await assert.rejects(new ContainerArtifactTextExtractor(hangingExecutor({ startsScript: false }), options).extract(one), /没有及时启动/)
})

test('one file that exhausts the container does not cost the others of its batch their text', async t => {
  const { scriptRoot, workRoot } = await setup(t)
  const options = { user: '501:20', scriptRoot, workRoot }
  // Like the script: files in order, metadata last, and nothing after the one that kills the container.
  const batch = (unavailableFor?: string) => {
    const calls: string[][] = []
    return {
      calls,
      async runPythonSandbox(request: PythonSandboxRequest): Promise<SandboxRunResult> {
        calls.push(request.args.map(name => name.split('.')[1]!))
        if (unavailableFor && request.args[0]!.endsWith(unavailableFor)) throw new Error('no capacity')
        await writeFile(join(request.outputRoot, 'started'), '')
        for (const [index, name] of request.args.entries()) {
          if (name.endsWith('.xlsx')) return { exitCode: 137, stdout: '', stderr: '', stoppedEarly: false }
          await writeFile(join(request.outputRoot, `${index}.txt`), 'text')
          await writeFile(join(request.outputRoot, `${index}.json`), JSON.stringify({ ok: true, detected_type: name.split('.')[1] }))
        }
        return { exitCode: 0, stdout: '', stderr: '', stoppedEarly: false }
      },
    }
  }
  const executor = batch()
  assert.deepEqual(outcomes(await new ContainerArtifactTextExtractor(executor, options).extract(files)), ['ok', 'TOO_COMPLEX', 'ok', 'ok'])
  assert.deepEqual(executor.calls, [['docx', 'xlsx', 'pptx', 'pdf'], ['xlsx'], ['pptx', 'pdf']], 'finished files do not run again')
  // Files that could not be tried are left for later, and results already obtained are kept.
  assert.deepEqual(outcomes(await new ContainerArtifactTextExtractor(batch('.pptx'), options).extract(files)), ['ok', 'TOO_COMPLEX', null, null])
})

test('a budget bounds the whole call, keeps what finished and blames no file for the time it did not get', async t => {
  const { scriptRoot, workRoot } = await setup(t)
  const executor = hangingExecutor({ write: async request => {
    if (request.args[0] !== '0.docx') return
    await writeFile(join(request.outputRoot, '0.txt'), 'text')
    await writeFile(join(request.outputRoot, '0.json'), JSON.stringify({ ok: true, detected_type: 'docx' }))
  } })
  const extractor = new ContainerArtifactTextExtractor(executor, { user: '501:20', scriptRoot, workRoot, queueTimeoutMs: 60_000, runTimeoutMs: 60_000 })
  const started = Date.now()
  assert.deepEqual(outcomes(await extractor.extract(files, { budgetMs: 200 })), ['ok', null, null, null])
  assert.ok(Date.now() - started < 2_000)
  assert.equal(executor.calls.length, 1)
})

test('a container writing more than two plain files per input is stopped and its batch marked failed', async t => {
  const { scriptRoot, workRoot } = await setup(t)
  const flooding = fakeExecutor(async output => {
    for (let index = 0; index < 10; index += 1) await writeFile(join(output, `${index}.txt`), 'x')
  })
  const results = await new ContainerArtifactTextExtractor(flooding, { user: '501:20', scriptRoot, workRoot }).extract(files)
  assert.deepEqual(results.map(result => result?.ok ? 'ok' : result?.code), Array(4).fill('OUTPUT_LIMIT_EXCEEDED'))
  const nested = fakeExecutor(async output => { await mkdir(join(output, 'hidden')) })
  const [stopped] = await new ContainerArtifactTextExtractor(nested, { user: '501:20', scriptRoot, workRoot }).extract(files.slice(0, 1))
  assert.equal(stopped?.ok === false && stopped.code, 'OUTPUT_LIMIT_EXCEEDED', 'directories could hide files from the count')
  assert.deepEqual(await readdir(workRoot), [])
})
