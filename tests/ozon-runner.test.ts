import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Page } from 'playwright'
import { RunFiles } from '../apps/server/src/output'
import { createPaths, ensureDirs, type Paths } from '../apps/server/src/paths'
import { navigateOzonPage, parseListedAt, readReview, revealFavoriteCard, runOzonTask, searchUrlFor, submitReview, type ReviewState } from '../apps/server/src/ozon-runner'
import { runPluginCallTask } from '../apps/server/src/plugin-runner'
import { dbeTokenFromState } from '../apps/server/src/dbe-plugin'
import { parseTask, type Task } from '../apps/server/src/schema'
import { prepareTask } from '../apps/server/src/inputs'
import { startFixture, type Fixture } from './fixture-server'
import { writeFakeExtension } from './fake-extension'
import { writeFakeDbeExtension } from './fake-dbe-extension'
import { TINY_PNG } from './xlsx-fixture'

let fixture: Fixture
let root: string
let paths: Paths
let extensionDir: string
let dbeDir: string

beforeAll(async () => {
  fixture = await startFixture()
  root = mkdtempSync(join(tmpdir(), 'webspider-ozon-'))
  paths = createPaths(root)
  ensureDirs(paths)
  extensionDir = writeFakeExtension(join(root, 'ext'))
  dbeDir = writeFakeDbeExtension(join(root, 'dbe-ext'))
  // A saved ERP login in the plain-JSON form the plugin itself accepts.
  writeFileSync(
    join(paths.profiles, 'dbe.json'),
    JSON.stringify({
      cookies: [],
      origins: [
        {
          origin: 'https://erp.dbekuajing.com',
          localStorage: [{ name: 'dbe-erp-1.0.0-prod-core-access', value: JSON.stringify({ accessToken: 'tok-123' }) }],
        },
      ],
    }),
  )
})

afterAll(async () => {
  await fixture?.close()
  rmSync(root, { recursive: true, force: true })
})

let n = 0

/** Builds an ozon task from the body (everything that goes under `ozon:`), pointing at the fixture and fake extension. */
function ozonTask(body: string, profile: string): Task {
  const text = `
name: ozon-test
ozon:
  plugin: maozi
  extension: "${extensionDir.replace(/\\/g, '/')}"
  profile: ${profile}
  searchUrl: "${fixture.url}/ozon-search?text={term}"
  separator: "##"
${body}
`
  const r = parseTask(text)
  if (!r.ok) throw new Error(r.errors.join('; '))
  return r.task
}

interface Started {
  resultPromise: ReturnType<typeof runOzonTask>
  files: RunFiles
  logs: string[]
}

function startOzon(body: string, o: { dir?: string; searchUrl?: string } = {}): Started {
  const profile = `p${++n}`
  const task = ozonTask(body, profile)
  if (o.searchUrl) task.ozon!.searchUrl = o.searchUrl
  const files = new RunFiles(join(root, 'runs', o.dir ?? profile))
  const logs: string[] = []
  const resultPromise = runOzonTask(task, {
    files,
    paths,
    signal: new AbortController().signal,
    onEvent: (e) => {
      if (e.type === 'log') logs.push(`${e.level}: ${e.message}`)
    },
  })
  return { resultPromise, files, logs }
}

/** Polls review.json until it reaches the given status, for tests that need to act on an in-flight run. */
async function waitForReviewStatus(files: RunFiles, status: ReviewState['status'], timeoutMs = 15_000): Promise<ReviewState> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const s = readReview(files)
    if (s && s.status === status) return s
    if (Date.now() > deadline) throw new Error(`review never reached "${status}" (last: ${s?.status ?? 'none'})`)
    await new Promise((r) => setTimeout(r, 150))
  }
}

describe('ozon selection', () => {
  it('retries a timed-out navigation rather than accepting cards from the previous page', async () => {
    const goto = vi.fn().mockRejectedValueOnce(new Error('page.goto: Timeout 30000ms exceeded')).mockResolvedValue(undefined)
    const page = { goto, on: vi.fn(), off: vi.fn(), mainFrame: vi.fn(), title: vi.fn().mockResolvedValue(''), locator: vi.fn(() => ({ first: () => ({ innerText: vi.fn().mockResolvedValue('') }), count: vi.fn().mockResolvedValue(5) })) } as unknown as Page
    const screenshot = vi.fn().mockResolvedValue(undefined)
    await navigateOzonPage(page, 'https://example.com/search', { label: '搜索 SKU 123', cardSelector: '.card', timeout: 10, antibotTimeout: 10000, signal: new AbortController().signal, log: () => undefined, screenshot })
    expect(goto).toHaveBeenCalledTimes(2)
    expect(screenshot).toHaveBeenCalledTimes(1)
  }, 10000)
  it('continues if the requested page committed and product cards appeared despite the timeout', async () => {
    let handler: ((frame: unknown) => void) | undefined
    const frame = {}
    const goto = vi.fn(async () => { handler?.(frame); throw new Error('Timeout 30000ms exceeded') })
    const page = { goto, on: (_: string, cb: typeof handler) => { handler = cb }, off: vi.fn(), mainFrame: () => frame, title: vi.fn().mockResolvedValue(''), locator: () => ({ first: () => ({ innerText: vi.fn().mockResolvedValue('') }), count: vi.fn().mockResolvedValue(1) }) } as unknown as Page
    await navigateOzonPage(page, 'https://example.com/search', { label: '搜索', cardSelector: '.card', timeout: 10, antibotTimeout: 10000, signal: new AbortController().signal, log: () => undefined, screenshot: async () => undefined })
    expect(goto).toHaveBeenCalledTimes(1)
  })
  it('waits for verification if the timed-out navigation reached a challenge page', async () => {
    let handler: ((frame: unknown) => void) | undefined
    let checks = 0
    const frame = {}
    const goto = vi.fn(async () => { handler?.(frame); throw new Error('Timeout 30000ms exceeded') })
    const page = { goto, on: (_: string, cb: typeof handler) => { handler = cb }, off: vi.fn(), mainFrame: () => frame, title: vi.fn(async () => ++checks <= 2 ? 'Antibot Challenge Page' : 'Search'), locator: () => ({ first: () => ({ innerText: vi.fn().mockResolvedValue('') }), count: vi.fn().mockResolvedValue(1) }), waitForLoadState: vi.fn().mockResolvedValue(undefined), reload: vi.fn().mockResolvedValue(undefined) } as unknown as Page
    const logs: string[] = []
    await navigateOzonPage(page, 'https://example.com/search', { label: '搜索', cardSelector: '.card', timeout: 10, antibotTimeout: 10000, signal: new AbortController().signal, log: (_level, message) => logs.push(message), screenshot: async () => undefined })
    expect(goto).toHaveBeenCalledTimes(1)
    expect(logs.join(' ')).toContain('遇到 Ozon 验证页面')
    expect(logs.join(' ')).toContain('验证码已通过')
  }, 10000)
  it('reacquires a card that is replaced while scrolling it into view', async () => {
    const scroll = vi.fn().mockRejectedValueOnce(new Error('Element is not attached to the DOM')).mockResolvedValue(undefined)
    const heart = { waitFor: vi.fn().mockResolvedValue(undefined), count: vi.fn().mockResolvedValue(1) }
    const card = { count: vi.fn().mockResolvedValue(1), scrollIntoViewIfNeeded: scroll, locator: () => ({ first: () => heart }) }
    const page = { locator: () => ({ filter: () => ({ first: () => card }) }) } as unknown as Page
    expect(await revealFavoriteCard(page, '.card', '123', 2, 0, new AbortController().signal)).toBe(true)
    expect(scroll).toHaveBeenCalledTimes(2)
  })
  it('automatically approves matching candidates and records the review mode', async () => {
    const { resultPromise, files, logs } = startOzon(`
  terms: "9981:300:+0%:0;9982:10:+0%:0"
  reviewMode: 自动审核
  review: true
  favorite: true
  rules: { monthlySalesMin: 200 }
  limits: { scrollTimes: 0 }
`)
    expect((await resultPromise).status).toBe('succeeded')
    expect(files.readItems()).toMatchObject([{ sku: '9981', reviewed: false, reviewMode: '自动审核' }])
    expect(logs.join('\n')).toContain('自动审核：通过 1 个候选')
    expect(readReview(files)?.status).toBe('done')
  }, 60_000)
  it('waits for asynchronously appended search results before giving up', async () => {
    const { resultPromise, files, logs } = startOzon(`
  terms: "1998:300:+0%:0"
  minCandidates: "2"
  maxSearchPages: "2"
  review: false
  favorite: false
  rules: { monthlySalesMin: 200 }
  limits: { scrollTimes: 0 }
`, { searchUrl: `${fixture.url}/ozon-search?text={term}&loadmore=1` })
    expect((await resultPromise).status).toBe('succeeded')
    expect(files.readItems().map((item) => item.sku)).toEqual(['1998', '1999'])
    expect(logs.join('\n')).toContain('等待继续加载商品')
  }, 60_000)
  it('applies review-count filters using the actual product card text', async () => {
    const { resultPromise, files, logs } = startOzon(`
  terms: "9901:5:+0%:0:reviews;9902:5:+0%:0;9903:5:+0%:0:reviewszh"
  filters: '{"mode":"and","groups":[{"mode":"and","conditions":[{"field":"reviews","min":1500,"max":1600}]}]}'
  review: false
  favorite: false
  limits: { scrollTimes: 0 }
`)
    expect((await resultPromise).status).toBe('succeeded')
    expect(files.readItems().map((item) => item.sku)).toEqual(['9901', '9903'])
    expect(logs.join('\n')).toContain('评论数量 1 件')
  }, 60_000)
  it('continues to the next page, counts unique matching SKUs and retains their page for review', async () => {
    const { resultPromise, files, logs } = startOzon(`
  terms: "1001:5:+0%:1|1001:5:+0%:1;1002:250:+0%:0"
  minCandidates: "2"
  maxSearchPages: "3"
  review: true
  favorite: true
  rules: { newBadge: true, monthlySalesMin: 200 }
  limits: { scrollTimes: 0 }
`)
    const review = await waitForReviewStatus(files, 'awaiting')
    expect(review.candidates.map((c) => c.sku)).toEqual(['1001', '1002'])
    expect(review.candidates[1].searchUrl).toContain('page=2')
    expect(logs.join('\n')).toContain('继续搜索下一页')
    submitReview(files, { [review.candidates[0].key]: 'skipped', [review.candidates[1].key]: 'approved' })
    expect((await resultPromise).status).toBe('succeeded')
    expect(files.readItems().map((item) => item.sku)).toEqual(['1002'])
  }, 60_000)
  it('keeps candidates and reports a shortfall when there is no next page', async () => {
    const { resultPromise, files, logs } = startOzon(`
  terms: "1003:5:+0%:1"
  minCandidates: "2"
  maxSearchPages: "3"
  review: false
  favorite: false
  rules: { newBadge: true }
  limits: { scrollTimes: 0 }
`)
    expect((await resultPromise).status).toBe('succeeded')
    expect(files.readItems().map((item) => item.sku)).toEqual(['1003'])
    expect(logs.join('\n')).toContain('目标 2，找到 1')
  }, 60_000)
  it('ignores the legacy listing-age input in both follow-sell tasks', () => {
    for (const file of ['ozon-pick-review.yaml', 'ozon-image-pick-review.yaml']) {
      const parsed = parseTask(readFileSync(join(process.cwd(), 'tasks', file), 'utf8'))
      if (!parsed.ok) throw new Error(parsed.errors.join('; '))
      const inputs: Record<string, string> = { listedWithinDays: '30' }
      if (file.includes('image')) inputs.rows = '[]'
      const prepared = prepareTask(parsed.task, inputs).task
      expect(prepared.ozon?.rules).toMatchObject({ newBadge: true, monthlySalesMin: 200 })
      expect(prepared.ozon?.rules.listedWithinDays).toBeUndefined()
      expect(JSON.parse(prepared.ozon!.filters!)).toMatchObject({ groups: [{ mode: 'or', conditions: [{ field: 'newBadge' }, { field: 'sales', min: 200 }] }] })
    }
  })
  it('uses the green Ozon badge, not the plugin image or recent listing date', async () => {
    const { resultPromise, files } = startOzon(`
  terms: "9901:5:+0%:1:pluginonly:2026-12-01;9902:5:+0%:1::2024-01-01;9903:5:+0%:0::2026-12-01"
  review: false
  favorite: false
  rules: { newBadge: true, monthlySalesMin: 200 }
  limits: { scrollTimes: 0 }
`)
    expect((await resultPromise).status).toBe('succeeded')
    expect(files.readItems().map((item) => item.sku)).toEqual(['9902'])
    expect(files.readItems()[0].reasons).toBe('新品标')
  }, 60_000)
  it('defaults Ozon verification to fifteen minutes and permits explicit overrides', () => {
    expect(ozonTask('  terms: "example"', 'timeout-default').ozon?.limits.antibotTimeout).toBe(900_000)
    expect(ozonTask('  terms: "example"\n  limits: { antibotTimeout: 15000 }', 'timeout-custom').ozon?.limits.antibotTimeout).toBe(15_000)
  })
  it('does not output an approved product if favoriting fails', async () => {
    const { resultPromise, files, logs } = startOzon(`
  terms: "9921:300:+10%:0:fail"
  review: true
  favorite: true
  rules: { monthlySalesMin: 200 }
  limits: { scrollTimes: 0, reviewTimeout: 600000 }
`)
    const review = await waitForReviewStatus(files, 'awaiting', 30000)
    submitReview(files, { [review.candidates[0].key]: 'approved' })
    const result = await resultPromise
    expect(result.items).toBe(0)
    expect(result.status).toBe('failed')
    expect(result.error).toContain('未能成功收藏')
    expect(files.readItems()).toHaveLength(0)
    expect(logs.some((line) => line.includes('收藏失败') && line.includes('9921'))).toBe(true)
  }, 90000)
  it('explains why no review appears when no product meets the rules', async () => {
    const { resultPromise, files } = startOzon(`
  terms: "9922:5:+10%:0"
  review: true
  favorite: true
  rules: { monthlySalesMin: 200 }
  limits: { scrollTimes: 0 }
`)
    const result = await resultPromise
    expect(result.status).toBe('failed')
    expect(result.error).toContain('没有符合筛选条件的候选商品')
    expect(readReview(files)?.candidates).toHaveLength(0)
  }, 90000)
  it('searches each image, enforces per-image approval limits, and deduplicates approved SKUs', async () => {
    const sourceDir = join(paths.runs, 'image-source')
    const source = new RunFiles(sourceDir)
    source.init()
    const image = source.artifactPath('downloads', 'image.png')
    writeFileSync(image, TINY_PNG)
    source.appendItem({ sheet: 'S', row: 1, name: '', cost: '', image: join(sourceDir, 'missing.png'), rotation: 0 })
    for (const row of [2, 3]) source.appendItem({ sheet: 'S', row, name: '', cost: '', image, rotation: 0 })
    fixture.nextSearchCards.push('9911:300:+10%:0;9912:300:+10%:0', '9911:300:+10%:0')
    const { resultPromise, files } = startOzon(`
  terms: image
  imageRows: "${source.itemsPath.replace(/\\/g, '/')}"
  maxPerImage: "1"
  rules: { monthlySalesMin: 200 }
  limits: { scrollTimes: 0, reviewTimeout: 600000 }
`)
    const review = await waitForReviewStatus(files, 'awaiting', 30000)
    expect(review.candidates).toHaveLength(3)
    const [a, b, c] = review.candidates
    expect(() => submitReview(files, { [a.key]: 'approved', [b.key]: 'approved' })).toThrow('最多批准')
    submitReview(files, { [a.key]: 'approved', [b.key]: 'skipped', [c.key]: 'approved' })
    const result = await resultPromise
    expect(result).toMatchObject({ status: 'succeeded', items: 1, errors: 1 })
    expect(files.readItems()[0]).toMatchObject({ sku: '9911', favorited: true })
  }, 90000)
  it('respects each image approval limit in automatic review', async () => {
    const sourceDir = join(paths.runs, 'image-source-auto')
    const source = new RunFiles(sourceDir); source.init()
    const image = source.artifactPath('downloads', 'image.png'); writeFileSync(image, TINY_PNG)
    source.appendItem({ sheet: 'S', row: 1, name: '', cost: '', image, rotation: 0 })
    fixture.nextSearchCards.push('9925:300:+10%:0;9926:300:+10%:0')
    const { resultPromise, files } = startOzon(`
  terms: image
  imageRows: "` + source.itemsPath.replace(/\\/g, '/') + `"
  maxPerImage: "1"
  reviewMode: 自动审核
  rules: { monthlySalesMin: 200 }
  limits: { scrollTimes: 0 }
`)
    expect((await resultPromise).status).toBe('succeeded')
    expect(files.readItems()).toHaveLength(1)
    expect(readReview(files)?.candidates.map((c) => c.decision)).toEqual(['approved', 'skipped'])
  }, 90000)
  it('reads plugin-injected card data, matches a rule and favorites it without review', async () => {
    const { resultPromise, files } = startOzon(`
  terms: "2001:250:+15%:0"
  review: false
  rules: { monthlySalesMin: 200 }
  limits: { scrollTimes: 0 }
`)
    const result = await resultPromise
    expect(result).toMatchObject({ status: 'succeeded', items: 1, errors: 0 })
    const items = files.readItems()
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ sku: '2001', sales: 250, turnover: '+15%', favorited: true, reviewed: false })
    expect(items[0].reasons).toContain('月销量≥200')
    expect(fixture.events).toContain('hover:2001')
    expect(fixture.events).toContain('click:2001:plain')
  }, 60_000)

  it('skips a card that matches none of the rules', async () => {
    const { resultPromise, files } = startOzon(`
  terms: "3001:50:-5%:0"
  review: false
  rules: { monthlySalesMin: 200, newBadge: true, turnoverPositive: true }
  limits: { scrollTimes: 0 }
`)
    const result = await resultPromise
    expect(result).toMatchObject({ status: 'succeeded', items: 0, errors: 0 })
    expect(files.readItems()).toHaveLength(0)
  }, 60_000)

  it('combines every matched rule into the reasons field', async () => {
    const { resultPromise, files } = startOzon(`
  terms: "4001:300:+20%:1"
  review: false
  rules: { monthlySalesMin: 200, newBadge: true, turnoverPositive: true }
  limits: { scrollTimes: 0 }
`)
    const result = await resultPromise
    expect(result.status).toBe('succeeded')
    const item = files.readItems()[0]
    expect(item.reasons).toBe('新品标、月周转动态为正(+20%)、月销量≥200(300)')
  }, 60_000)

  it('keeps recent dated cards, skips old dated cards, and leaves unknown dates eligible', async () => {
    const recent = new Date()
    recent.setDate(recent.getDate() - 3)
    const old = new Date()
    old.setDate(old.getDate() - 31)
    const date = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    const { resultPromise, files } = startOzon(`
  terms: "4101:300:+5%:0::${date(recent)};4102:300:+5%:0::${date(old)};4103:300:+5%:0"
  review: false
  rules: { monthlySalesMin: 200, listedWithinDays: 30 }
  limits: { scrollTimes: 0 }
`)
    const result = await resultPromise
    expect(result).toMatchObject({ status: 'succeeded', items: 2 })
    const items = files.readItems()
    expect(items.map((item) => item.sku)).toEqual(['4101', '4103'])
    expect(items[0]).toMatchObject({ listedAt: date(recent) })
    expect(items[0].reasons).toContain(`近30天上架(${date(recent)})`)
    expect(items[1]).toMatchObject({ listedAt: null })
  }, 60_000)

  it('parses supported listing-date formats and leaves invalid dates unparsed', () => {
    expect(parseListedAt('2026-12-07')?.getFullYear()).toBe(2026)
    expect(parseListedAt('07.12.2026')?.getMonth()).toBe(11)
    expect(parseListedAt('2025-12-18(364天)')?.getFullYear()).toBe(2025)
    expect(parseListedAt('2026-11-19（28天）')?.getDate()).toBe(19)
    expect(parseListedAt('2026-02-30')).toBeNull()
    expect(parseListedAt('暂无数据')).toBeNull()
  })

  it('does not scrape the same term and SKU twice when a run folder is reused', async () => {
    const dir = 'dedupe'
    const first = startOzon(
      `
  terms: "2101:250:+15%:0"
  review: false
  rules: { monthlySalesMin: 200 }
  limits: { scrollTimes: 0 }
`,
      { dir },
    )
    await first.resultPromise
    expect(first.files.readItems()).toHaveLength(1)

    const second = startOzon(
      `
  terms: "2101:250:+15%:0"
  review: false
  rules: { monthlySalesMin: 200 }
  limits: { scrollTimes: 0 }
`,
      { dir },
    )
    const result = await second.resultPromise
    expect(result.items).toBe(1) // stats.items starts at existing.length; nothing new is appended
    expect(second.files.readItems()).toHaveLength(1)
  }, 60_000)

  it('holds matches for a person to approve or skip, and only favorites the approved one', async () => {
    const { resultPromise, files } = startOzon(`
  terms: "6001:300:+10%:0;6002:50:-5%:1"
  rules: { monthlySalesMin: 200, newBadge: true }
  limits: { scrollTimes: 0, reviewTimeout: 600000 }
`)
    const awaiting = await waitForReviewStatus(files, 'awaiting')
    expect(awaiting.candidates).toHaveLength(2)
    const approve = awaiting.candidates.find((c) => c.sku === '6001')
    const skip = awaiting.candidates.find((c) => c.sku === '6002')
    if (!approve || !skip) throw new Error('expected both candidates')
    expect(skip.reasons).toEqual(['新品标'])

    const state = submitReview(files, { [approve.key]: 'approved', [skip.key]: 'skipped' })
    expect(state?.status).toBe('awaiting') // the run picks this up within its own poll loop

    const result = await resultPromise
    expect(result).toMatchObject({ status: 'succeeded', items: 1 })
    const items = files.readItems()
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ sku: '6001', reviewed: true, favorited: true })
    expect(readReview(files)?.status).toBe('done')
  }, 60_000)

  it('auto-skips a candidate nobody decided on before the review timeout', async () => {
    const { resultPromise, files } = startOzon(`
  terms: "7001:300:+10%:0"
  rules: { monthlySalesMin: 200 }
  limits: { scrollTimes: 0, reviewTimeout: 1500 }
`)
    const result = await resultPromise
    expect(result).toMatchObject({ status: 'succeeded', items: 0 })
    const state = readReview(files)
    expect(state?.status).toBe('done')
    expect(state?.candidates[0].decision).toBe('skipped')
  }, 60_000)
})

describe('ozon search url', () => {
  it('opens a full ozon.ru address as-is, and still templates a plain keyword', () => {
    const template = 'https://www.ozon.ru/search/?text={term}'
    expect(searchUrlFor(template, 'чехол')).toBe('https://www.ozon.ru/search/?text=%D1%87%D0%B5%D1%85%D0%BE%D0%BB')
    const resultPageUrl = 'https://www.ozon.ru/search-by-image?image_id=abc123&sorting=score'
    expect(searchUrlFor(template, resultPageUrl)).toBe(resultPageUrl)
    expect(searchUrlFor(template, 'https://www.ozon.ru/category/x')).toBe('https://www.ozon.ru/category/x')
    // Not an ozon.ru address: still templated, even though it looks like a URL.
    expect(searchUrlFor(template, 'https://example.com/x')).toBe('https://www.ozon.ru/search/?text=https%3A%2F%2Fexample.com%2Fx')
  })
})

/** Builds a dbe ozon task pointing at the fixture's /dbe-search page and the fake dbe plugin. */
function dbeTask(body: string, profile: string): Task {
  const text = `
name: dbe-test
ozon:
  plugin: dbe
  extension: "${dbeDir.replace(/\\/g, '/')}"
  profile: ${profile}
  erpLogin: dbe
  searchUrl: "${fixture.url}/dbe-search?text={term}"
  separator: "##"
${body}
`
  const r = parseTask(text)
  if (!r.ok) throw new Error(r.errors.join('; '))
  return r.task
}

function startDbe(body: string, o: { dir?: string } = {}): Started {
  const profile = `d${++n}`
  const task = dbeTask(body, profile)
  const files = new RunFiles(join(root, 'runs', o.dir ?? profile))
  const logs: string[] = []
  const resultPromise = runOzonTask(task, {
    files,
    paths,
    signal: new AbortController().signal,
    onEvent: (e) => {
      if (e.type === 'log') logs.push(`${e.level}: ${e.message}`)
    },
  })
  return { resultPromise, files, logs }
}

/** Like startDbe, but the search page serves ozon.ru's own antibot page on the very first hit. */
function startDbeWithAntibot(body: string): Started {
  const profile = `d${++n}`
  const text = `
name: dbe-test
ozon:
  plugin: dbe
  extension: "${dbeDir.replace(/\\/g, '/')}"
  profile: ${profile}
  erpLogin: dbe
  searchUrl: "${fixture.url}/dbe-search?antibot=1&text={term}"
  separator: "##"
${body}
`
  const r = parseTask(text)
  if (!r.ok) throw new Error(r.errors.join('; '))
  const files = new RunFiles(join(root, 'runs', profile))
  const logs: string[] = []
  const resultPromise = runOzonTask(r.task, {
    files,
    paths,
    signal: new AbortController().signal,
    onEvent: (e) => {
      if (e.type === 'log') logs.push(`${e.level}: ${e.message}`)
    },
  })
  return { resultPromise, files, logs }
}

describe('ozon selection with the dbe plugin', () => {
  it('reads the shadow-DOM card, matches every rule and records without collecting', async () => {
    const { resultPromise, files, logs } = startDbe(`
  terms: "8001:300:+20%:1"
  review: false
  rules: { monthlySalesMin: 200, newBadge: true, turnoverPositive: true }
  limits: { scrollTimes: 0 }
`)
    const result = await resultPromise
    expect(result).toMatchObject({ status: 'succeeded', items: 1, errors: 0 })
    const item = files.readItems()[0]
    expect(item).toMatchObject({ sku: '8001', sales: 300, turnover: '+20%', isNew: true, collected: false, favorited: false })
    expect(item.reasons).toBe('新品标、月周转动态为正(+20%)、月销量≥200(300)')
    expect(logs.some((l) => l.includes('大白鹅插件已用保存的ERP登录态登录'))).toBe(true)
    expect(fixture.events).not.toContain('collect:8001')
  }, 90_000)

  it('does not treat a negative or zero turnover as positive', async () => {
    const { resultPromise, files } = startDbe(`
  terms: "8101:50:-5%:0;8102:50:+0%:0"
  review: false
  rules: { turnoverPositive: true }
  limits: { scrollTimes: 0 }
`)
    const result = await resultPromise
    expect(result).toMatchObject({ status: 'succeeded', items: 0 })
    expect(files.readItems()).toHaveLength(0)
  }, 90_000)

  it('clicks 商品采集 on a matching card and waits for the 采集成功 toast', async () => {
    const { resultPromise, files } = startDbe(`
  terms: "8201:250:+15%:0"
  review: false
  collect: true
  rules: { monthlySalesMin: 200 }
  limits: { scrollTimes: 0 }
`)
    const result = await resultPromise
    expect(result).toMatchObject({ status: 'succeeded', items: 1, errors: 0 })
    expect(files.readItems()[0]).toMatchObject({ sku: '8201', collected: true })
    expect(fixture.events).toContain('hover:8201:商品采集')
    expect(fixture.events).toContain('collect:8201')
    // Only the collect icon was clicked, not its neighbours.
    expect(fixture.events.filter((e) => e.startsWith('other:8201'))).toHaveLength(0)
  }, 90_000)

  it('records collected=false and warns when the plugin reports an error toast', async () => {
    const { resultPromise, files, logs } = startDbe(`
  terms: "8301:250:+15%:0:fail"
  review: false
  collect: true
  rules: { monthlySalesMin: 200 }
  limits: { scrollTimes: 0 }
`)
    const result = await resultPromise
    expect(result).toMatchObject({ status: 'succeeded', items: 1 })
    expect(files.readItems()[0]).toMatchObject({ sku: '8301', collected: false })
    expect(logs.some((l) => l.startsWith('warn:') && l.includes('采集失败') && l.includes('获取数据失败'))).toBe(true)
  }, 90_000)

  it('logs the plugin notice shown on a card instead of data, and does not hang', async () => {
    const { resultPromise, files, logs } = startDbe(`
  terms: "8401:0:0%:0:mask"
  review: false
  rules: { monthlySalesMin: 200 }
  limits: { scrollTimes: 0, widgetTimeout: 8000 }
`)
    const result = await resultPromise
    expect(result).toMatchObject({ status: 'succeeded', items: 0 })
    expect(files.readItems()).toHaveLength(0)
    expect(logs.some((l) => l.includes('请登录ozon后台！'))).toBe(true)
  }, 90_000)

  it('holds matches for review, then collects only the approved one on a fresh page', async () => {
    const { resultPromise, files } = startDbe(`
  terms: "8501:300:+10%:0;8502:300:+10%:0"
  collect: true
  rules: { monthlySalesMin: 200 }
  limits: { scrollTimes: 0, reviewTimeout: 600000 }
`)
    const awaiting = await waitForReviewStatus(files, 'awaiting')
    const approve = awaiting.candidates.find((c) => c.sku === '8501')
    const skip = awaiting.candidates.find((c) => c.sku === '8502')
    if (!approve || !skip) throw new Error('expected both candidates')
    submitReview(files, { [approve.key]: 'approved', [skip.key]: 'skipped' })

    const result = await resultPromise
    expect(result).toMatchObject({ status: 'succeeded', items: 1 })
    expect(files.readItems()[0]).toMatchObject({ sku: '8501', reviewed: true, collected: true })
    expect(fixture.events).toContain('collect:8501')
    expect(fixture.events).not.toContain('collect:8502')
  }, 90_000)

  it('waits out an ozon.ru antibot page instead of reading 0 cards off it', async () => {
    const { resultPromise, files, logs } = startDbeWithAntibot(`
  terms: "8601:300:+10%:1"
  review: false
  rules: { monthlySalesMin: 200 }
  limits: { scrollTimes: 0, antibotTimeout: 15000 }
`)
    const result = await resultPromise
    expect(result, JSON.stringify({ result, logs })).toMatchObject({ status: 'succeeded', items: 1, errors: 0 })
    expect(files.readItems()[0]).toMatchObject({ sku: '8601' })
    expect(logs.some((l) => l.includes('遇到 Ozon 验证页面'))).toBe(true)
    expect(logs.some((l) => l.includes('验证码已通过'))).toBe(true)
  }, 90_000)
})

describe('ozon schema with two plugins', () => {
  const base = (extra: string) => `
name: t
ozon:
  terms: "x"
  extension: "e"
  profile: p
${extra}
`
  it('defaults to dbe, and a dbe task cannot ask for the heart icon', () => {
    const ok = parseTask(base(''))
    expect(ok.ok && ok.task.ozon?.plugin).toBe('dbe')
    const bad = parseTask(base('  favorite: true'))
    expect(bad.ok).toBe(false)
    expect(!bad.ok && bad.errors.join()).toContain('collect')
  })

  it('refuses collect for the maozi plugin, and keeps favorite working there', () => {
    const bad = parseTask(base('  plugin: maozi\n  collect: true'))
    expect(bad.ok).toBe(false)
    expect(!bad.ok && bad.errors.join()).toContain('favorite')
    expect(parseTask(base('  plugin: maozi\n  favorite: true')).ok).toBe(true)
  })

  it('keeps the shipped maozi tasks on the maozi plugin', async () => {
    const { readFileSync } = await import('node:fs')
    for (const f of ['ozon-pick.yaml', 'ozon-pick-review.yaml', 'ozon-live-smoke.yaml']) {
      const r = parseTask(readFileSync(join(process.cwd(), 'tasks', f), 'utf8'))
      expect(r.ok && r.task.ozon?.plugin, f).toBe('maozi')
    }
    for (const f of ['dbe-pick.yaml', 'dbe-pick-review.yaml', 'dbe-seller-list.yaml']) {
      expect(parseTask(readFileSync(join(process.cwd(), 'tasks', f), 'utf8')).ok, f).toBe(true)
    }
  })

  it('does not use turnover as a selection rule in the shipped maozi pick tasks', async () => {
    const { readFileSync } = await import('node:fs')
    for (const f of ['ozon-pick.yaml', 'ozon-pick-review.yaml']) {
      const result = parseTask(readFileSync(join(process.cwd(), 'tasks', f), 'utf8'))
      expect(result.ok, f).toBe(true)
      if (!result.ok) continue
      expect(result.task.ozon?.rules).toMatchObject({ newBadge: true, monthlySalesMin: 200 })
      expect(result.task.ozon?.rules.turnoverPositive).toBeUndefined()
    }
  })

  it('rejects a pluginCall mixed with another task kind, and an unknown call', () => {
    const mixed = parseTask(`
name: t
start: https://example.com/
pluginCall:
  extension: e
  profile: p
  calls: [{ type: ping }]
`)
    expect(mixed.ok).toBe(false)
    const unknown = parseTask(`
name: t
pluginCall:
  extension: e
  profile: p
  calls: [{ type: deleteEverything }]
`)
    expect(unknown.ok).toBe(false)
  })
})

describe('dbe login state', () => {
  const write = (value: string, key = 'dbe-erp-1.2.3-dev-core-access') => {
    const f = join(root, `state-${++n}.json`)
    writeFileSync(f, JSON.stringify({ origins: [{ origin: 'https://erp.dbekuajing.com', localStorage: [{ name: key, value }] }] }))
    return f
  }
  it('reads the accessToken from the plain JSON form under any version and mode', () => {
    expect(dbeTokenFromState(write(JSON.stringify({ accessToken: 'abc' })))).toBe('abc')
    expect(dbeTokenFromState(write(JSON.stringify({ accessToken: 'abc' }), 'dbe-erp-9.0-prod-core-access'))).toBe('abc')
  })
  it('returns null for an encrypted value, a missing key, a missing file or garbage', () => {
    expect(dbeTokenFromState(write('U2FsdGVkX1+abc'))).toBeNull()
    expect(dbeTokenFromState(write(JSON.stringify({ accessToken: 'abc' }), 'maozierp-core-access'))).toBeNull()
    expect(dbeTokenFromState(join(tmpdir(), 'webspider-no-such-dbe.json'))).toBeNull()
    expect(dbeTokenFromState(write('{not json'))).toBeNull()
  })
})

describe('plugin call task', () => {
  function startCalls(calls: string) {
    const text = `
name: call-test
pluginCall:
  extension: "${dbeDir.replace(/\\/g, '/')}"
  profile: c${++n}
  erpLogin: dbe
  pageUrl: "${fixture.url}/"
  callTimeout: 8000
  calls:
${calls}
`
    const r = parseTask(text)
    if (!r.ok) throw new Error(r.errors.join('; '))
    const files = new RunFiles(join(root, 'runs', `call${n}`))
    const logs: string[] = []
    const resultPromise = runPluginCallTask(r.task, {
      files,
      paths,
      signal: new AbortController().signal,
      onEvent: (e) => {
        if (e.type === 'log') logs.push(`${e.level}: ${e.message}`)
      },
    })
    return { resultPromise, files, logs }
  }

  it('pings the plugin and reads a seller list through its background worker, one row per call', async () => {
    const { resultPromise, files } = startCalls(`
    - { type: ping }
    - { type: getOzonSellerList, productId: "555" }
    - { type: getOzonSellerList, productId: "none" }
`)
    const result = await resultPromise
    expect(result).toMatchObject({ status: 'succeeded', items: 3, errors: 0 })
    const rows = files.readItems()
    expect(rows[0]).toMatchObject({ call: 'ping', ok: true })
    expect(JSON.parse(String(rows[0].result))).toMatchObject({ version: '1.0.9', alive: true })
    expect(rows[1]).toMatchObject({ call: 'getOzonSellerList(555)', ok: true, count: 2 })
    expect(JSON.parse(String(rows[1].result))[0]).toMatchObject({ name: 'Seller A', sku: '555' })
    expect(rows[2]).toMatchObject({ ok: true, count: 0 })
  }, 90_000)

  it('records a failed call and still runs the next one', async () => {
    const { resultPromise, files } = startCalls(`
    - { type: getOzonSellerList, productId: "boom" }
    - { type: ping }
`)
    const result = await resultPromise
    expect(result).toMatchObject({ status: 'succeeded', items: 2, errors: 1 })
    const rows = files.readItems()
    expect(rows[0]).toMatchObject({ ok: false })
    expect(String(rows[0].error)).toContain('fake failure')
    expect(rows[1]).toMatchObject({ call: 'ping', ok: true })
  }, 90_000)
})
