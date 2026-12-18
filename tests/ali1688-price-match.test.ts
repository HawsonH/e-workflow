import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { aliCostOutput, runAli1688PriceMatchTask, upload1688WebImage, upload1688AssistantImage, close1688ResultTab } from '../apps/server/src/ali1688-price-match-runner'
import { launchBrowser } from '../apps/server/src/browser'
import { readAnnotate, readDecisions, requestFinish, saveQuotes, submitDecision } from '../apps/server/src/price-match-runner'
import { RunFiles } from '../apps/server/src/output'
import { createPaths, ensureDirs } from '../apps/server/src/paths'
import { parseTask } from '../apps/server/src/schema'
import { startFixture, type Fixture } from './fixture-server'

let fixture: Fixture
let root: string
beforeAll(async () => { fixture = await startFixture(); root = mkdtempSync(join(tmpdir(), 'ali-match-')) })
afterAll(async () => { await fixture.close(); rmSync(root, { recursive: true, force: true }) })

describe('1688 price matching', () => {
  it('closes only a new result tab and returns to the original upload page', async () => {
    const browser = await launchBrowser({ headless: true })
    const context = await browser.newContext()
    try {
      const upload = await context.newPage()
      const existing = await context.newPage()
      const previous = new Set([existing])
      const result = await context.newPage()
      expect(await close1688ResultTab(result, upload, previous)).toBe(upload)
      expect(result.isClosed()).toBe(true)
      expect(existing.isClosed()).toBe(false)
      expect(await close1688ResultTab(existing, upload, previous)).toBe(existing)
      expect(await close1688ResultTab(upload, upload, previous)).toBe(upload)
      expect(upload.isClosed()).toBe(false)
    } finally { await browser.close() }
  }, 15000)
  it('waits for the real homepage image input and uploads directly through its overlay', async () => {
    const browser = await launchBrowser({ headless: true })
    const page = await browser.newPage()
    try {
      await page.setContent(`<script>setTimeout(() => { document.body.innerHTML = '<div><span>以图搜款</span><input type="file" aria-label="以图搜款" multiple></div>' }, 300)</script>`)
      await upload1688WebImage(page, { name: 'test.png', mimeType: 'image/png', buffer: Buffer.from('test') }, 3000)
      expect(await page.locator('input[type=file]').evaluate((el: HTMLInputElement) => el.files?.[0]?.name)).toBe('test.png')
    } finally { await browser.close() }
  }, 15000)
  it('accepts both workflow search choices and preserves the standalone assistant default', () => {
    const web = parseTask('name: test\ninputs:\n  mode: { type: choice, options: [网页, 采购助手], default: 网页 }\nali1688PriceMatch:\n  rows: clean\n  mode: "${input.mode}"')
    expect(web.ok).toBe(true)
    const assistant = parseTask('name: assistant\nali1688PriceMatch: { rows: clean, mode: assistant }')
    expect(assistant.ok && assistant.task.ali1688PriceMatch?.mode).toBe('assistant')
    expect(parseTask('name: bad\nali1688PriceMatch: { rows: clean, mode: invalid }').ok).toBe(false)
  })
  it('uploads through the hover entry and the assistant shadow input', async () => {
    const browser = await launchBrowser({ headless: true })
    const page = await browser.newPage()
    try {
      await page.setContent('<button id="entry">以图搜款</button><button id="local" style="display:none">点击从本地上传图片</button><input id="file" type="file" style="display:none"><script>entry.onmouseenter=()=>local.style.display="block"; local.onclick=()=>file.click()</script>')
      const image = { name: 'test.png', mimeType: 'image/png', buffer: Buffer.from('test') }
      await upload1688WebImage(page, image, 3000)
      expect(await page.locator('#file').evaluate((el: HTMLInputElement) => el.files?.[0]?.name)).toBe('test.png')
      await page.setContent('<div id="market-mate-for-1688"></div>')
      await page.locator('#market-mate-for-1688').evaluate((el) => { const input = document.createElement('input'); input.type = 'file'; input.accept = 'image/*'; el.attachShadow({ mode: 'open' }).appendChild(input) })
      await upload1688AssistantImage(page, image, 3000)
      expect(await page.locator('#market-mate-for-1688 input').evaluate((el: HTMLInputElement) => el.files?.[0]?.name)).toBe('test.png')
    } finally { await browser.close() }
  }, 15000)

  it('opens the file chooser by clicking the image-search entry when no hover menu appears', async () => {
    const browser = await launchBrowser({ headless: true })
    const page = await browser.newPage()
    try {
      await page.setContent('<button id="entry">以图搜款</button><input id="file" type="file" style="display:none"><script>entry.onclick=()=>file.click()</script>')
      await upload1688WebImage(page, { name: 'test.png', mimeType: 'image/png', buffer: Buffer.from('test') }, 3000)
      expect(await page.locator('#file').evaluate((el: HTMLInputElement) => el.files?.[0]?.name)).toBe('test.png')
    } finally { await browser.close() }
  }, 15000)
  it('collects candidates, preserves drafts and calculates average cost', async () => {
    const paths = createPaths(root); ensureDirs(paths)
    const clean = new RunFiles(join(paths.runs, 'clean')); clean.init()
    const image = clean.artifactPath('downloads', 'source.png')
    writeFileSync(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'))
    clean.appendItem({ sheet: 'A', row: 2, name: '样品', cost: '8', image, rotation: 0 })
    const parsed = parseTask('name: test\nali1688PriceMatch:\n  rows: clean\n  profile: test-match\n  headless: true\n  baseUrl: "' + fixture.url + '/ali1688-home"\n  cards: 2\n  limits: { scrollTimes: 0, scrollDelay: 0, annotateTimeout: 10000 }')
    if (!parsed.ok) throw new Error(parsed.errors.join(','))
    const files = new RunFiles(join(paths.runs, 'match'))
    const running = runAli1688PriceMatchTask(parsed.task, { files, paths, signal: new AbortController().signal })
    let row = readAnnotate(files)?.rows[0]
    for (let i = 0; i < 100 && row?.status !== 'ready'; i++) { await new Promise((r) => setTimeout(r, 100)); row = readAnnotate(files)?.rows[0] }
    expect(row?.status).toBe('ready')
    expect(row?.candidates).toHaveLength(2)
    expect(row!.candidates[0]).toMatchObject({ title: expect.stringContaining('商品'), price: null, sales: 200 })
    expect(row!.candidates[0].url).toBe(`https://detail.1688.com/offer/${row!.candidates[0].id}.html`)
    const [first, second] = row!.candidates.map((c) => c.id)
    expect(saveQuotes(files, row!.key, { [first]: { price: '10', shipping: '2' }, [second]: { price: '20', shipping: '' } })).toBeNull()
    expect(saveQuotes(files, row!.key, { unknown: { price: '1', shipping: '0' } })).toContain('无效')
    expect(submitDecision(files, row!.key, 'same', [first, second])).toContain('运费')
    expect(saveQuotes(files, row!.key, { [first]: { price: '12', shipping: '0' }, [second]: { price: '20', shipping: '0', selected: false } })).toBeNull()
    expect(readDecisions(files).drafts?.[row!.key][second].shipping).toBe('0')
    expect(submitDecision(files, row!.key, 'same', [second])).toContain('至少填写')
    expect(submitDecision(files, row!.key, 'same', [first, second])).toBeNull()
    expect(submitDecision(files, row!.key, 'same', [first])).toContain('已经提交')
    expect((await running).status).toBe('succeeded')
    expect(files.readItems()[0]).toMatchObject({ 名称: '样品', 同款数: 1, 成本价: 12, '平均价¥': 12, 状态: '已核算' })
  }, 30000)

  it('preserves historical merchandise and shipping amounts when calculating cost', () => {
    const row = { key: 'A!2', sheet: 'A', row: 2, name: '样品', cost: '', image: '', rotation: 0, status: 'done' as const, error: null, searchUrl: null, candidates: [{ id: '1', title: '商品', url: 'https://example.com/offer/1.html', price: 999, sales: null, thumb: null, imageUrl: null }] }
    const result = aliCostOutput(row, { verdict: 'same', cardIds: ['1'], decidedAt: '', quotes: { '1': { price: '10', shipping: '2' } } })
    expect(result).toMatchObject({ 成本价: 12, '平均价¥': 12, 同款数: 1 })
    expect(JSON.parse(String(result.同款商品明细))[0]).toMatchObject({ price: 10, shipping: 2, cost: 12 })
  })

  it('waits for a person to open a result page after automatic upload stalls', async () => {
    const paths = createPaths(root); ensureDirs(paths)
    const parsed = parseTask('name: manual\nali1688PriceMatch:\n  rows: clean\n  profile: test-manual\n  headless: true\n  baseUrl: "' + fixture.url + '/form"\n  cards: 1\n  timeoutMs: 1000\n  limits: { scrollTimes: 0, annotateTimeout: 10000, antibotTimeout: 10000 }')
    if (!parsed.ok) throw new Error(parsed.errors.join(','))
    const files = new RunFiles(join(paths.runs, 'manual'))
    let page: import('playwright').Page | null = null
    const running = runAli1688PriceMatchTask(parsed.task, { files, paths, signal: new AbortController().signal, onPage: (p) => { page = p } })
    let row = readAnnotate(files)?.rows[0]
    for (let i = 0; i < 100 && !row?.error; i++) { await new Promise((r) => setTimeout(r, 100)); row = readAnnotate(files)?.rows[0] }
    expect(row?.error).toContain('等待人工处理')
    await (page as unknown as import('playwright').Page).goto(fixture.url + '/youyuan?imageId=manual')
    for (let i = 0; i < 100 && row?.status !== 'ready'; i++) { await new Promise((r) => setTimeout(r, 100)); row = readAnnotate(files)?.rows[0] }
    expect(row?.status).toBe('ready')
    expect(row?.error).toBeNull()
    expect(submitDecision(files, row!.key, 'skip', [])).toBeNull()
    requestFinish(files)
    expect((await running).status).toBe('succeeded')
  }, 30000)

  it('fails the run if a search cannot be recovered', async () => {
    const paths = createPaths(root); ensureDirs(paths)
    const parsed = parseTask('name: failed\nali1688PriceMatch:\n  rows: clean\n  maxRows: 1\n  profile: test-failed\n  headless: true\n  baseUrl: "' + fixture.url + '/form"\n  cards: 1\n  timeoutMs: 1000\n  limits: { scrollTimes: 0, annotateTimeout: 10000, antibotTimeout: 1000 }')
    if (!parsed.ok) throw new Error(parsed.errors.join(','))
    const files = new RunFiles(join(paths.runs, 'failed'))
    const result = await runAli1688PriceMatchTask(parsed.task, { files, paths, signal: new AbortController().signal })
    expect(result.status).toBe('failed')
    expect(result.error).toContain('搜索失败')
    expect(files.readItems()[0]).toMatchObject({ 状态: '搜索失败' })
  }, 30000)

  it('exports a submitted decision when finish is requested before the runner polls', async () => {
    const paths = createPaths(root); ensureDirs(paths)
    const parsed = parseTask('name: test\nali1688PriceMatch:\n  rows: clean\n  profile: test-finish\n  headless: true\n  baseUrl: "' + fixture.url + '/ali1688-home"\n  cards: 1\n  limits: { scrollTimes: 0, annotateTimeout: 10000 }')
    if (!parsed.ok) throw new Error(parsed.errors.join(','))
    const files = new RunFiles(join(paths.runs, 'finish'))
    const running = runAli1688PriceMatchTask(parsed.task, { files, paths, signal: new AbortController().signal })
    let row = readAnnotate(files)?.rows[0]
    for (let i = 0; i < 100 && row?.status !== 'ready'; i++) { await new Promise((r) => setTimeout(r, 100)); row = readAnnotate(files)?.rows[0] }
    expect(row?.status).toBe('ready')
    const id = row!.candidates[0].id
    expect(saveQuotes(files, row!.key, { [id]: { price: '8', shipping: '0' } })).toBeNull()
    expect(submitDecision(files, row!.key, 'same', [id])).toBeNull()
    requestFinish(files)
    expect((await running).status).toBe('succeeded')
    expect(files.readItems()).toHaveLength(1)
    expect(files.readItems()[0].成本价).toBe(8)
  }, 30000)
})
