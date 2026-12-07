import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { RunFiles } from '../apps/server/src/output'
import { createPaths, ensureDirs, type Paths } from '../apps/server/src/paths'
import { runOzonImageTask } from '../apps/server/src/ozon-image-runner'
import { parseTask, type Task } from '../apps/server/src/schema'
import { startFixture, type Fixture } from './fixture-server'

let fixture: Fixture
let root: string
let paths: Paths

beforeAll(async () => {
  fixture = await startFixture()
  root = mkdtempSync(join(tmpdir(), 'webspider-ozon-image-'))
  paths = createPaths(root)
  ensureDirs(paths)
})

afterAll(async () => {
  await fixture?.close()
  rmSync(root, { recursive: true, force: true })
})

let n = 0

/** Builds an ozonImage task from the body (everything that goes under `ozonImage:`), pointed at the fixture. */
function ozonImageTask(body: string, profile: string): Task {
  const text = `
name: ozon-image-test
ozonImage:
  profile: ${profile}
  baseUrl: "${fixture.url}"
  timeoutMs: 15000
${body}
`
  const r = parseTask(text)
  if (!r.ok) throw new Error(r.errors.join('; '))
  return r.task
}

function startOzonImage(body: string): { resultPromise: ReturnType<typeof runOzonImageTask>; files: RunFiles; logs: string[] } {
  const profile = `p${++n}`
  const task = ozonImageTask(body, profile)
  const files = new RunFiles(join(root, 'runs', profile))
  const logs: string[] = []
  const resultPromise = runOzonImageTask(task, {
    files,
    paths,
    signal: new AbortController().signal,
    onEvent: (e) => {
      if (e.type === 'log') logs.push(`${e.level}: ${e.message}`)
    },
  })
  return { resultPromise, files, logs }
}

afterEach(() => {
  fixture.imageUploads.length = 0
})

describe('ozon image search', () => {
  it('uploads a local file and opens the result page', async () => {
    const file = join(root, 'local-sample.png')
    // The well-known minimal 1x1 red PNG: valid enough for both the magic-byte sniff and the
    // browser's actual createImageBitmap() decode.
    writeFileSync(
      file,
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64',
      ),
    )
    const { resultPromise, files } = startOzonImage(`  image: "${file.replace(/\\/g, '/')}"`)
    const result = await resultPromise
    expect(result).toMatchObject({ status: 'succeeded', items: 1, errors: 0 })
    const items = files.readItems()
    expect(items).toHaveLength(1)
    expect(items[0].source).toBe('file')
    expect(String(items[0].url)).toContain('/search-by-image?image_id=')
    expect(items[0].imageId).toBeTruthy()
    expect(fixture.imageUploads).toHaveLength(1)
    expect(fixture.imageUploads[0].sourceMetadata).toMatchObject({ width: 1, height: 1 })
  }, 60_000)

  it('downloads a remote image and uploads it', async () => {
    const { resultPromise, files } = startOzonImage(`  image: "${fixture.url}/sample.jpg"`)
    const result = await resultPromise
    expect(result.status).toBe('succeeded')
    const items = files.readItems()
    expect(items[0].source).toBe('url')
    expect(fixture.imageUploads).toHaveLength(1)
  }, 60_000)

  it('fails on an unsupported image format', async () => {
    const file = join(root, 'not-an-image.txt')
    writeFileSync(file, 'hello')
    const { resultPromise, files } = startOzonImage(`  image: "${file.replace(/\\/g, '/')}"`)
    const result = await resultPromise
    expect(result.status).toBe('failed')
    expect(result.error).toContain('不支持的图片格式')
    expect(files.readItems()).toHaveLength(0)
  }, 60_000)

  it('fails when the local path does not exist', async () => {
    const { resultPromise } = startOzonImage(`  image: "${join(root, 'missing.jpg').replace(/\\/g, '/')}"`)
    const result = await resultPromise
    expect(result.status).toBe('failed')
    expect(result.error).toContain('图片文件不存在')
  }, 60_000)

  it('fails when a local path is not absolute', async () => {
    const { resultPromise } = startOzonImage(`  image: "relative/sample.jpg"`)
    const result = await resultPromise
    expect(result.status).toBe('failed')
    expect(result.error).toContain('绝对路径')
  }, 60_000)
})
