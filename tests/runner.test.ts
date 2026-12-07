import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Browser } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { launchBrowser } from '../apps/server/src/browser'
import { RunFiles } from '../apps/server/src/output'
import { createPaths, ensureDirs, type Paths } from '../apps/server/src/paths'
import { parseAmount, runTask, scaleAmount, type RunResult } from '../apps/server/src/runner'
import { parseTask } from '../apps/server/src/schema'
import { startFixture, type Fixture } from './fixture-server'

let fixture: Fixture
let browser: Browser
let root: string
let paths: Paths

beforeAll(async () => {
  fixture = await startFixture()
  browser = await launchBrowser({ headless: true })
  root = mkdtempSync(join(tmpdir(), 'webspider-'))
  paths = createPaths(root)
  ensureDirs(paths)
})

afterAll(async () => {
  await browser?.close()
  await fixture?.close()
  rmSync(root, { recursive: true, force: true })
})

let n = 0
async function run(yaml: string, o: { dir?: string; signal?: AbortSignal; maxPages?: number; maxItems?: number } = {}) {
  const parsed = parseTask(yaml.replaceAll('$BASE', fixture.url))
  if (!parsed.ok) throw new Error(parsed.errors.join('; '))
  const files = new RunFiles(join(root, 'runs', o.dir ?? `r${++n}`))
  const logs: string[] = []
  const result: RunResult = await runTask(parsed.task, {
    files,
    paths,
    browser,
    signal: o.signal ?? new AbortController().signal,
    maxPages: o.maxPages,
    maxItems: o.maxItems,
    onEvent: (e) => {
      if (e.type === 'log') logs.push(`${e.level}: ${e.message}`)
    },
  })
  return { result, files, logs }
}

const FAST = 'limits: { delay: [0, 0], retries: 2, timeout: 8000 }'

const LIST_DETAIL = `
name: list-detail
start: $BASE/list
${FAST}
collect:
  list: li.item
  fields:
    title: h2
    url: { selector: "h2 a", attr: href, absolute: true }
  next: a.next
  maxPages: 10
  detail:
    fields:
      price: { selector: .price, regex: '(\\d+)' }
      stock: .stock
      tags: { selector: ".tags i", multiple: true }
`

describe('collect', () => {
  it('walks list pages, opens every detail page and merges fields', async () => {
    const { result, files } = await run(LIST_DETAIL)
    expect(result).toMatchObject({ status: 'succeeded', items: 10, pages: 3, errors: 0 })
    const items = files.readItems()
    expect(items).toHaveLength(10)
    const byTitle = Object.fromEntries(items.map((i) => [i.title, i]))
    expect(byTitle['商品 7']).toMatchObject({
      price: '70',
      stock: '库存 21',
      tags: ['a7', 'b7'],
      url: `${fixture.url}/item/7`,
      _page: 2,
    })
    expect(new Set(items.map((i) => i._key)).size).toBe(10)
  })

  it('writes items.csv with a header and one line per item', async () => {
    const { files } = await run(LIST_DETAIL, { maxItems: 3 })
    const csv = readFileSync(files.csvPath, 'utf8')
    const lines = csv.trim().split('\r\n')
    expect(lines).toHaveLength(4)
    expect(lines[0]).toContain('title,url,price,stock,tags')
    expect(lines[1]).toContain('a1 | b1')
  })

  it('honours maxPages and maxItems', async () => {
    const a = await run(LIST_DETAIL, { maxPages: 1 })
    expect(a.result.items).toBe(4)
    expect(a.result.pages).toBe(1)
    const b = await run(LIST_DETAIL, { maxItems: 5 })
    expect(b.result.items).toBe(5)
  })

  it('collects a plain list without a detail stage and stops when there is no next link', async () => {
    const { result, files } = await run(`
name: list-only
start: $BASE/list
${FAST}
collect:
  list: li.item
  key: title
  fields: { title: h2, price: .price }
  next: a.next
  maxPages: 50
`)
    expect(result).toMatchObject({ status: 'succeeded', items: 10, pages: 3 })
    expect(files.readItems()[0]).toMatchObject({ title: '商品 1', price: '¥10.00' })
  })

  it('does not store the same row twice when a page repeats', async () => {
    const { result } = await run(`
name: dedupe
start: $BASE/list
${FAST}
steps:
  - goto: $BASE/list
collect:
  list: li.item
  key: title
  fields: { title: h2 }
  maxPages: 1
`)
    expect(result.items).toBe(4)
  })

  it('records a failed detail page, keeps going, and saves evidence', async () => {
    const { result, files } = await run(`
name: broken-detail
start: $BASE/list
limits: { delay: [0, 0], retries: 0, timeout: 1500 }
collect:
  list: li.item
  fields:
    title: h2
    url: { selector: "h2 a", attr: href, absolute: true }
  maxPages: 1
  detail:
    waitFor: ".does-not-exist"
    fields: { price: .price }
`)
    expect(result.status).toBe('succeeded')
    expect(result.items).toBe(0)
    expect(result.errors).toBe(4)
    expect(existsSync(files.errorsPath)).toBe(true)
    expect(files.listArtifacts().some((a) => a.kind === 'screenshots' && a.name.startsWith('detail-error'))).toBe(true)
  }, 120_000)
})

describe('steps', () => {
  it('fills, clicks and waits for a late element', async () => {
    const { result, files } = await run(`
name: form
start: $BASE/form
${FAST}
steps:
  - fill: { selector: "#q", value: hello }
  - click: "#go"
  - waitFor: "#later"
  - click: "#later"
  - screenshot: after
collect:
  list: "#out"
  fields:
    out: { attr: text }
`)
    expect(result.status).toBe('succeeded')
    expect(files.readItems()[0].out).toBe('got:hello later')
    expect(files.listArtifacts().map((a) => a.name)).toContain('after.png')
  })

  it('skips an optional click when the element is absent', async () => {
    const { result, logs } = await run(`
name: optional
start: $BASE/form
${FAST}
steps:
  - click: { selector: "#cookie-banner", optional: true }
`)
    expect(result.status).toBe('succeeded')
    expect(logs.some((l) => l.includes('click skipped'))).toBe(true)
  })

  it('retries a request that fails once', async () => {
    const { result, logs } = await run(`
name: flaky
start: $BASE/flaky
limits: { delay: [0, 0], retries: 2, timeout: 1500 }
steps:
  - waitFor: "#ok"
`)
    expect(result.status).toBe('succeeded')
    expect(logs.some((l) => l.includes('Retrying'))).toBe(true)
    expect(fixture.hits.get('/flaky')).toBeGreaterThanOrEqual(2)
  }, 60_000)

  it('fails with the step number and keeps a screenshot when a step cannot complete', async () => {
    const { result, files } = await run(`
name: missing
start: $BASE/form
limits: { delay: [0, 0], retries: 0, timeout: 1500 }
steps:
  - click: "#nope"
`)
    expect(result.status).toBe('failed')
    expect(result.error).toMatch(/step 2 \(click\) failed/)
    expect(files.listArtifacts().some((a) => a.name.startsWith('failure-step-2'))).toBe(true)
  })
})

describe('login state', () => {
  it('reuses a saved profile and is blocked without one', async () => {
    const body = (profile: string) => `
name: private
${profile}
start: $BASE/private
${FAST}
collect:
  list: body
  fields:
    text: { attr: text }
  maxPages: 1
`
    const anon = await run(body(''))
    expect(anon.files.readItems()[0].text).toContain('please log in')

    const ctx = await browser.newContext()
    const page = await ctx.newPage()
    await page.goto(`${fixture.url}/login`)
    await ctx.storageState({ path: join(paths.profiles, 'demo.json') })
    await ctx.close()

    const authed = await run(body('profile: demo'))
    expect(authed.files.readItems()[0].text).toContain('members only data')
  })
})

describe('resume and cancel', () => {
  it('continues a run folder without duplicating saved items', async () => {
    const first = await run(LIST_DETAIL, { dir: 'resume-1', maxItems: 5 })
    expect(first.result.items).toBe(5)
    const keysBefore = [...first.files.loadKeys()]

    const second = await run(LIST_DETAIL, { dir: 'resume-1' })
    expect(second.result.status).toBe('succeeded')
    const items = second.files.readItems()
    expect(items).toHaveLength(10)
    expect(new Set(items.map((i) => i._key)).size).toBe(10)
    for (const k of keysBefore) expect(items.filter((i) => i._key === k)).toHaveLength(1)
  })

  it('stops quickly on abort and still writes the csv', async () => {
    const ctl = new AbortController()
    setTimeout(() => ctl.abort(), 600)
    const t0 = Date.now()
    const { result, files } = await run(
      `
name: slow
start: $BASE/slow
limits: { delay: [0, 0], retries: 0, timeout: 20000 }
`,
      { signal: ctl.signal },
    )
    expect(result.status).toBe('cancelled')
    expect(Date.now() - t0).toBeLessThan(6000)
    expect(existsSync(files.csvPath)).toBe(true)
  })
})

describe('csv safety end to end', () => {
  it('does not let scraped text become a spreadsheet formula', async () => {
    const dir = join(root, 'runs', 'csv')
    const files = new RunFiles(dir)
    files.init()
    files.appendItem({ title: '=HYPERLINK("http://x")' })
    files.finalizeCsv()
    writeFileSync(join(dir, 'probe'), '')
    expect(readFileSync(files.csvPath, 'utf8')).toContain(`"'=HYPERLINK(""http://x"")"`)
  })
})

describe('clickEach', () => {
  it('ticks the checkbox of every row whose status cell matches, then clicks the confirm button once', async () => {
    const { result, logs } = await run(`
name: batch-list
start: $BASE/maozi-favorite
${FAST}
allowEval: true
steps:
  - clickEach:
      row: ".vxe-body--row"
      condition: ".status-cell"
      equals: "未上架"
      target: ".row-check"
      confirm: "#batch-list"
  - eval: "[...document.querySelectorAll('.row-check')].map(c => c.checked)"
  - eval: "document.querySelector('#batch-list').dataset.clicks"
`)
    expect(result.status).toBe('succeeded')
    // rows 1, 3, 4 are "未上架" in the fixture; row 2 is "已上架" and stays unchecked.
    expect(logs.some((l) => l.includes('matched 3 row(s)'))).toBe(true)
    expect(logs.some((l) => l.includes('clickEach confirm #batch-list'))).toBe(true)
    expect(logs.some((l) => l.includes('eval -> [true,false,true,true]'))).toBe(true)
    expect(logs.some((l) => l.includes('eval -> "1"'))).toBe(true)
  })

  it('does not click confirm when nothing matched', async () => {
    const { result, logs } = await run(`
name: batch-list-none
start: $BASE/maozi-favorite
${FAST}
steps:
  - clickEach:
      row: ".vxe-body--row"
      condition: ".status-cell"
      equals: "没有这个状态"
      target: ".row-check"
      confirm: "#batch-list"
`)
    expect(result.status).toBe('succeeded')
    expect(logs.some((l) => l.includes('matched 0 row(s)'))).toBe(true)
    expect(logs.some((l) => l.includes('clickEach confirm'))).toBe(false)
  })

  it('fails when `required` is set and no row matched', async () => {
    const { result } = await run(`
name: batch-list-required
start: $BASE/maozi-favorite
${FAST}
steps:
  - clickEach:
      row: ".vxe-body--row"
      condition: ".status-cell"
      equals: "没有这个状态"
      target: ".row-check"
      confirm: "#batch-list"
      required: true
`)
    expect(result.status).toBe('failed')
    expect(result.error).toMatch(/no row matched/)
  })
})

describe('fillScaled', () => {
  it('parses amounts from shop price texts', () => {
    expect(parseAmount('¥ 114.37')).toBe(114.37)
    expect(parseAmount('1,234.50 руб.')).toBe(1234.5)
    expect(parseAmount('--')).toBeNull()
    expect(parseAmount('¥0')).toBeNull()
  })

  it('multiplies and rounds without float noise', () => {
    expect(scaleAmount(114.37, 3, 2)).toBe('343.11')
    expect(scaleAmount(114.37, 4.5, 0)).toBe('515')
    expect(scaleAmount(1.005, 1, 2)).toBe('1.01')
    expect(scaleAmount(10, 3, 2)).toBe('30')
  })

  it('reads the original price, multiplies it by an input and types the result', async () => {
    const { result, logs } = await run(`
name: scaled
inputs:
  priceFactor: { default: "3" }
start: $BASE/price?orig=${encodeURIComponent('¥ 114.37')}
${FAST}
allowEval: true
steps:
  - fillScaled: { selector: "#mine", from: ".orig", factor: "\${input.priceFactor}", decimals: 2 }
  - fillScaled: { selector: "#strike", from: ".orig", factor: 4.5, decimals: 0 }
  - eval: "document.querySelector('#mine').value + '|' + document.querySelector('#strike').value"
`)
    expect(result.status).toBe('succeeded')
    expect(logs.some((l) => l.includes('eval -> "343.11|515"'))).toBe(true)
  })

  it('refuses a bad factor and a price it cannot read', async () => {
    const bad = await run(`
name: scaled-bad-factor
inputs:
  priceFactor: { default: "abc" }
start: $BASE/price
${FAST}
steps:
  - fillScaled: { selector: "#mine", from: ".orig", factor: "\${input.priceFactor}" }
`)
    expect(bad.result.status).toBe('failed')
    expect(bad.result.error).toMatch(/factor must be a number/)

    const blank = await run(`
name: scaled-no-price
start: $BASE/price?orig=--
${FAST}
steps:
  - fillScaled: { selector: "#mine", from: ".orig", factor: 3 }
`)
    expect(blank.result.status).toBe('failed')
    expect(blank.result.error).toMatch(/no amount found/)
  })
})
