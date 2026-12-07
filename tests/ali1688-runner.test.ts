import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { runAli1688DetailTask } from '../apps/server/src/ali1688-detail-runner'
import { runAli1688ImageTask } from '../apps/server/src/ali1688-image-runner'
import { RunFiles } from '../apps/server/src/output'
import { createPaths, ensureDirs, type Paths } from '../apps/server/src/paths'
import { parseTask, type Task } from '../apps/server/src/schema'
import { startFixture, type Fixture } from './fixture-server'

let fixture: Fixture
let root: string
let paths: Paths

beforeAll(async () => {
  fixture = await startFixture()
  root = mkdtempSync(join(tmpdir(), 'webspider-ali1688-'))
  paths = createPaths(root)
  ensureDirs(paths)
})

afterAll(async () => {
  await fixture?.close()
  rmSync(root, { recursive: true, force: true })
})

afterEach(() => {
  fixture.ali1688.reset()
})

let n = 0

function ali1688ImageTask(body: string, profile: string): Task {
  const text = `
name: ali1688-image-test
ali1688Image:
  profile: ${profile}
  baseUrl: "${fixture.url}/ali1688-home"
  timeoutMs: 15000
  limits: { antibotTimeout: 10000 }
${body}
`
  const r = parseTask(text)
  if (!r.ok) throw new Error(r.errors.join('; '))
  return r.task
}

function startAli1688Image(body: string) {
  const profile = `p${++n}`
  const task = ali1688ImageTask(body, profile)
  const files = new RunFiles(join(root, 'runs', profile))
  const logs: string[] = []
  const resultPromise = runAli1688ImageTask(task, {
    files,
    paths,
    signal: new AbortController().signal,
    onEvent: (e) => {
      if (e.type === 'log') logs.push(`${e.level}: ${e.message}`)
    },
  })
  return { resultPromise, files, logs }
}

function ali1688DetailTask(body: string, profile: string): Task {
  const text = `
name: ali1688-detail-test
ali1688Detail:
  profile: ${profile}
  timeoutMs: 15000
  delayMs: 0
  limits: { antibotTimeout: 10000 }
${body}
`
  const r = parseTask(text)
  if (!r.ok) throw new Error(r.errors.join('; '))
  return r.task
}

function startAli1688Detail(body: string) {
  const profile = `p${++n}`
  const task = ali1688DetailTask(body, profile)
  const files = new RunFiles(join(root, 'runs', profile))
  const logs: string[] = []
  const resultPromise = runAli1688DetailTask(task, {
    files,
    paths,
    signal: new AbortController().signal,
    onEvent: (e) => {
      if (e.type === 'log') logs.push(`${e.level}: ${e.message}`)
    },
  })
  return { resultPromise, files, logs }
}

describe('1688 识图搜索', () => {
  it('uploads a local file and opens the result page', async () => {
    const file = join(root, 'local-sample.png')
    writeFileSync(
      file,
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64',
      ),
    )
    const { resultPromise, files } = startAli1688Image(`  image: "${file.replace(/\\/g, '/')}"`)
    const result = await resultPromise
    expect(result).toMatchObject({ status: 'succeeded', items: 1, errors: 0 })
    const items = files.readItems()
    expect(items).toHaveLength(1)
    expect(items[0].source).toBe('file')
    expect(String(items[0].url)).toContain('/youyuan?imageId=')
  }, 60_000)

  it('waits out the verification page before uploading', async () => {
    fixture.ali1688.verifyHits = 1
    const { resultPromise, files, logs } = startAli1688Image(`  image: "${fixture.url}/sample.jpg"`)
    const result = await resultPromise
    expect(result.status).toBe('succeeded')
    expect(files.readItems()).toHaveLength(1)
    expect(logs.some((l) => l.includes('验证'))).toBe(true)
  }, 60_000)

  it('fails when the local path does not exist', async () => {
    const { resultPromise } = startAli1688Image(`  image: "${join(root, 'missing.jpg').replace(/\\/g, '/')}"`)
    const result = await resultPromise
    expect(result.status).toBe('failed')
    expect(result.error).toContain('图片文件不存在')
  }, 60_000)
})

describe('1688 商品信息爬取', () => {
  it('reads a detail-page URL as-is', async () => {
    const { resultPromise, files } = startAli1688Detail(`  urls: "${fixture.url}/offer/900001.html"`)
    const result = await resultPromise
    expect(result).toMatchObject({ status: 'succeeded', items: 1, errors: 0 })
    const items = files.readItems()
    expect(items).toHaveLength(1)
    expect(items[0].offerId).toBe('900001')
    expect(items[0].title).toContain('900001')
    expect(items[0].moq).toContain('起批')
    expect(JSON.parse(String(items[0].priceTiers))).toHaveLength(2)
    expect(JSON.parse(String(items[0].skus))).toHaveLength(1)
  }, 60_000)

  it('expands a result page into up to maxItems offer links', async () => {
    const { resultPromise, files } = startAli1688Detail(`  urls: "${fixture.url}/youyuan?imageId=fake"\n  maxItems: 2`)
    const result = await resultPromise
    expect(result.status).toBe('succeeded')
    const items = files.readItems()
    expect(items).toHaveLength(2)
    expect(items.map((i) => i.offerId)).toEqual(['900001', '900002'])
  }, 60_000)

  it('reads several URLs separated by the configured separator', async () => {
    const { resultPromise, files } = startAli1688Detail(
      `  urls: "${fixture.url}/offer/900001.html##${fixture.url}/offer/900002.html"\n  separator: "##"`,
    )
    const result = await resultPromise
    expect(result.status).toBe('succeeded')
    expect(files.readItems()).toHaveLength(2)
  }, 60_000)

  it('does not re-read a URL already saved in this run folder', async () => {
    const profile = `p${++n}`
    const task = ali1688DetailTask(`  urls: "${fixture.url}/offer/900001.html"`, profile)
    const dir = join(root, 'runs', profile)
    const files = new RunFiles(dir)
    files.init()
    files.appendItem({ url: `${fixture.url}/offer/900001.html`, offerId: '900001', title: 'old', _key: `${fixture.url}/offer/900001.html` })
    const result = await runAli1688DetailTask(task, { files, paths, signal: new AbortController().signal })
    expect(result).toMatchObject({ status: 'succeeded', items: 1, errors: 0 })
    expect(files.readItems()).toHaveLength(1)
  }, 60_000)

  it('records a failed URL as an error and keeps going', async () => {
    const { resultPromise, files } = startAli1688Detail(
      `  urls: "${fixture.url}/offer/900001.html；http://127.0.0.1:1/unreachable"`,
    )
    const result = await resultPromise
    expect(result.status).toBe('succeeded')
    expect(result.errors).toBe(1)
    expect(files.readItems()).toHaveLength(1)
  }, 60_000)

  it('waits out the verification page before reading', async () => {
    fixture.ali1688.verifyHits = 1
    const { resultPromise, files, logs } = startAli1688Detail(`  urls: "${fixture.url}/offer/900001.html"`)
    const result = await resultPromise
    expect(result.status).toBe('succeeded')
    expect(files.readItems()).toHaveLength(1)
    expect(logs.some((l) => l.includes('验证'))).toBe(true)
  }, 60_000)
})
