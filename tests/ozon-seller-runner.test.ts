import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RunFiles } from '../apps/server/src/output'
import { createPaths, ensureDirs, type Paths } from '../apps/server/src/paths'
import { readReview, submitReview, type ReviewState } from '../apps/server/src/ozon-runner'
import { isOzonSellerLoginUrl, runOzonSellerTask } from '../apps/server/src/ozon-seller-runner'
import { readSellerShops, writeSellerShops } from '../apps/server/src/ozon-seller-store'
import { parseTask, type Task } from '../apps/server/src/schema'
import { startFixture, type Fixture } from './fixture-server'
import { Store } from '../apps/server/src/db'
import { SkuDatabase } from '../apps/server/src/sku-db'

let fixture: Fixture
let root: string
let paths: Paths

beforeAll(async () => {
  fixture = await startFixture()
  root = mkdtempSync(join(tmpdir(), 'webspider-ozon-seller-'))
  paths = createPaths(root)
  ensureDirs(paths)
})

afterAll(async () => {
  await fixture?.close()
  rmSync(root, { recursive: true, force: true })
})

let n = 0

/** Builds an ozonSeller task from the body (everything that goes under `ozonSeller:`), pointing at the fixture. */
function sellerTask(body: string, profile: string, limits = 'loginTimeout: 10000, reviewTimeout: 10000, delayMs: 10, saveTimeout: 5000'): Task {
  const text = `
name: seller-test
ozonSeller:
  baseUrl: "${fixture.url}"
  profile: ${profile}
  limits: { ${limits} }
${body}
`
  const r = parseTask(text)
  if (!r.ok) throw new Error(r.errors.join('; '))
  return r.task
}

interface Started {
  resultPromise: ReturnType<typeof runOzonSellerTask>
  files: RunFiles
  logs: string[]
}

function startSeller(body: string, o: { dir?: string; limits?: string } = {}): Started {
  const profile = `sp${++n}`
  const task = sellerTask(body, profile, o.limits)
  const files = new RunFiles(join(root, 'runs', o.dir ?? profile))
  const logs: string[] = []
  const resultPromise = runOzonSellerTask(task, {
    files,
    paths,
    signal: new AbortController().signal,
    onEvent: (e) => {
      if (e.type === 'log') logs.push(`${e.level}: ${e.message}`)
    },
  })
  return { resultPromise, files, logs }
}

/** Polls review.json until it reaches the given status. */
async function waitForReviewStatus(files: RunFiles, status: ReviewState['status'], timeoutMs = 15_000): Promise<ReviewState> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const s = readReview(files)
    if (s && s.status === status) return s
    if (Date.now() > deadline) throw new Error(`review never reached "${status}" (last: ${s?.status ?? 'none'})`)
    await new Promise((r) => setTimeout(r, 150))
  }
}

describe('ozon seller: login and antibot walls', () => {
  it('recognizes the real seller.ozon.ru login/registration URLs, not just the fixture one', () => {
    expect(isOzonSellerLoginUrl('https://seller.ozon.ru/app/registration/signin?redirect=L3Byb2R1Y3Rz')).toBe(true)
    expect(isOzonSellerLoginUrl('https://seller.ozon.ru/auth/login')).toBe(true)
    expect(isOzonSellerLoginUrl('https://www.ozon.ru/login')).toBe(true)
    expect(isOzonSellerLoginUrl('https://seller.ozon.ru/app/products')).toBe(false)
  })

  it('blocks on the login wall and continues once a person logs in', async () => {
    fixture.ozonSeller.reset()
    fixture.ozonSeller.loggedIn = false
    const { resultPromise, logs } = startSeller(`
  mode: shops
`)
    const deadline = Date.now() + 15_000
    while (!logs.some((l) => l.includes('请在浏览器窗口里手动登录'))) {
      if (Date.now() > deadline) throw new Error('never saw the login-wall log line')
      await new Promise((r) => setTimeout(r, 150))
    }
    fixture.ozonSeller.loggedIn = true
    const result = await resultPromise
    expect(result.status).toBe('succeeded')
  }, 60_000)

  it('blocks on the antibot challenge page and continues once it clears', async () => {
    fixture.ozonSeller.reset()
    fixture.ozonSeller.antibotHits = 1
    const { resultPromise, logs } = startSeller(`
  mode: shops
`)
    const result = await resultPromise
    expect(result.status, result.error).toBe('succeeded')
    expect(logs.some((l) => l.includes('验证码'))).toBe(true)
  }, 60_000)
})

describe('ozon seller: shop reading', () => {
  it('reads the shop name and writes the shop cache in "shops" mode without touching products', async () => {
    fixture.ozonSeller.reset()
    const { resultPromise, files } = startSeller(`
  mode: shops
`)
    const result = await resultPromise
    expect(result).toMatchObject({ status: 'succeeded', items: 0 })
    expect(files.readItems()).toHaveLength(0)
    const cache = readSellerShops(paths)
    expect(cache?.current).toBe('Hiiot 16')
    expect(cache?.shops).toContain('Hiiot 16')
    expect(cache?.shops).toContain('Hiiot 15')
  }, 60_000)

  it('switches to the requested shop and caches that one as current', async () => {
    fixture.ozonSeller.reset()
    const { resultPromise } = startSeller(`
  mode: shops
  shop: "Hiiot 15"
`)
    const result = await resultPromise
    expect(result.status).toBe('succeeded')
    expect(fixture.ozonSeller.currentShop).toBe('Hiiot 15')
    expect(readSellerShops(paths)?.current).toBe('Hiiot 15')
  }, 60_000)

  it('refuses repricing before opening a browser when its selected shop is absent from the refreshed cache', async () => {
    fixture.ozonSeller.reset()
    writeSellerShops(paths, ['Hiiot 16'], 'Hiiot 16')
    const { resultPromise, files } = startSeller(`
  shop: "Hiiot 15"
  approval: 自动确认
`)
    const result = await resultPromise
    expect(result.status).toBe('failed')
    expect(result.error).toContain('不在已刷新店铺列表')
    expect(files.readItems()).toHaveLength(0)
    expect(fixture.ozonSeller.saves).toHaveLength(0)
  }, 60_000)

  it('stops before scanning when the selected cached shop is absent from the backend switcher', async () => {
    fixture.ozonSeller.reset()
    writeSellerShops(paths, ['not-a-shop'], 'not-a-shop')
    const { resultPromise, files } = startSeller(`
  shop: "not-a-shop"
  approval: 自动确认
`)
    const result = await resultPromise
    expect(result.status).toBe('failed')
    expect(result.error).toContain('没有在卖家切换菜单里找到店铺')
    expect(files.readItems()).toHaveLength(0)
    expect(fixture.ozonSeller.saves).toHaveLength(0)
    writeSellerShops(paths, ['Hiiot 16', 'Hiiot 15'], 'Hiiot 16')
  }, 60_000)
})

describe('ozon seller: filtering and pricing', () => {
  it('scans the full store while excluding completed initial repricing', async () => {
    fixture.ozonSeller.reset()
    const store = new Store(':memory:')
    const db = new SkuDatabase(store)
    try {
      expect(db.claimStage('7002', 'Hiiot 16', 'initial', 'old')).toBe(true)
      db.completeStage('7002', 'Hiiot 16', 'initial', 'old', {})
      const task = sellerTask('  scope: 全店一次\n  approval: 人工确认\n  maxItems: "1"', 'whole-' + ++n)
      const files = new RunFiles(join(paths.runs, 'whole-' + n))
      const running = runOzonSellerTask(task, { files, paths, skuDb: db, signal: new AbortController().signal })
      const review = await waitForReviewStatus(files, 'awaiting')
      expect(review.candidates.map((c) => c.sku).sort()).toEqual(['7003', '7004'])
      submitReview(files, Object.fromEntries(review.candidates.map((c) => [c.key, 'skipped'])))
      expect((await running).status).toBe('succeeded')
      expect(db.stage('7002', 'Hiiot 16', 'initial')).toBe('done')
      expect(fixture.ozonSeller.saves).toEqual([])
    } finally { store.close() }
  }, 60000)
  it('records a confirmed change and skips it in the next run', async () => {
    fixture.ozonSeller.reset()
    fixture.ozonSeller.products = [fixture.ozonSeller.products.find((p) => p.sku === '7002')!]
    const store = new Store(':memory:')
    const db = new SkuDatabase(store)
    try {
      const task = sellerTask('  approval: 自动确认', `db-${++n}`)
      const run = (id: string) => runOzonSellerTask(task, { files: new RunFiles(join(paths.runs, id)), paths, skuDb: db, signal: new AbortController().signal })
      expect((await run(`db-run-${n}-1`)).status).toBe('succeeded')
      expect(db.stage('7002', 'Hiiot 16', 'initial')).toBe('done')
      expect((await run(`db-run-${n}-2`)).status).toBe('succeeded')
      expect(fixture.ozonSeller.saves).toHaveLength(1)
    } finally { store.close() }
  }, 60000)
  it('only picks rows that are 在售 and 不利/无数值, skipping 有利 and not-for-sale', async () => {
    fixture.ozonSeller.reset()
    const { resultPromise, files } = startSeller(`
  approval: 自动确认
  maxItems: "10"
`)
    const result = await resultPromise
    expect(result.status, result.error).toBe('succeeded')
    const items = files.readItems()
    const skus = items.map((i) => i.sku).sort()
    // 7001 is 有利 (ignored), 7005 is not for sale (ignored); 7002/7003/7004 are 不利/无数值.
    expect(skus).toEqual(['7002', '7003', '7004'])
  }, 60_000)

  it('单品测试 ignores a larger maxItems and changes at most one product', async () => {
    fixture.ozonSeller.reset()
    const { resultPromise, files } = startSeller('\n  scope: 单品测试\n  approval: 自动确认\n  maxItems: "10"\n')
    const result = await resultPromise
    expect(result.status, result.error).toBe('succeeded')
    expect(files.readItems()).toHaveLength(1)
    expect(fixture.ozonSeller.saves).toHaveLength(1)
  }, 60_000)

  it('批量巡店 scans eligible products even when maxItems is one', async () => {
    fixture.ozonSeller.reset()
    const { resultPromise, files } = startSeller('\n  scope: 批量巡店\n  approval: 自动确认\n  maxItems: "1"\n')
    const result = await resultPromise
    expect(result.status, result.error).toBe('succeeded')
    expect(files.readItems().map((row) => row.sku).sort()).toEqual(['7002', '7003', '7004'])
  }, 60_000)

  it('uses the Ozon competitor price divided by the rate when it has a value', async () => {
    fixture.ozonSeller.reset()
    const { resultPromise, files } = startSeller(`
  approval: 自动确认
  maxItems: "10"
  rate: "12.8"
`)
    await resultPromise
    const item = files.readItems().find((i) => i.sku === '7002')
    expect(item).toMatchObject({ rule: 'ozon', outcome: '已写入' })
    expect(item?.newMax).toBeCloseTo(1280 / 12.8, 2)
    expect(item?.newPromo).toBeCloseTo((1280 / 12.8) * 0.95, 2)
  }, 60_000)

  it('falls back to the other-site competitor price when Ozon has no value', async () => {
    fixture.ozonSeller.reset()
    const { resultPromise, files } = startSeller(`
  approval: 自动确认
  maxItems: "10"
  rate: "12.8"
`)
    await resultPromise
    const item = files.readItems().find((i) => i.sku === '7003')
    expect(item).toMatchObject({ rule: 'other', outcome: '已写入' })
    expect(item?.newMax).toBeCloseTo(960 / 12.8, 2)
  }, 60_000)

  it('falls back to currentMax*0.49 when neither competitor price has a value', async () => {
    fixture.ozonSeller.reset()
    const { resultPromise, files } = startSeller(`
  approval: 自动确认
  maxItems: "10"
`)
    await resultPromise
    const item = files.readItems().find((i) => i.sku === '7004')
    expect(item).toMatchObject({ rule: 'fallback', outcome: '已写入' })
    expect(item?.newMax).toBeCloseTo(200 * 0.49, 2)
    expect(item?.newPromo).toBeCloseTo(200 * 0.49 * 0.95, 2)
  }, 60_000)

  it('does not compound the 0.49 cut across repeated fallback rounds for the same SKU', async () => {
    fixture.ozonSeller.reset()
    fixture.ozonSeller.products = [
      { sku: '7004', title: 'No competitor price at all', status: 'в продаже', priceIndex: '无数值', ozonPrice: '', otherPrice: '', maxPrice: '200' },
    ]
    const dir = 'ledger-repeat'
    const first = startSeller(
      `
  approval: 自动确认
  maxItems: "10"
`,
      { dir: `${dir}-1` },
    )
    await first.resultPromise
    const firstMax = first.files.readItems()[0].newMax as number
    expect(firstMax).toBeCloseTo(200 * 0.49, 2)

    // A second run against the same shop/sku, with the field now holding the already-discounted price.
    const second = startSeller(
      `
  approval: 自动确认
  maxItems: "10"
`,
      { dir: `${dir}-2` },
    )
    await second.resultPromise
    const secondMax = second.files.readItems()[0].newMax as number
    // Same ledger original (200), so the second write is the same 0.49 cut, not a further cut of firstMax.
    expect(secondMax).toBeCloseTo(firstMax, 2)
  }, 60_000)
})

describe('ozon seller: human review', () => {
  it('writes only the approved candidate and skips the rejected one', async () => {
    fixture.ozonSeller.reset()
    const { resultPromise, files } = startSeller(`
  approval: 人工确认
  maxItems: "10"
`)
    const awaiting = await waitForReviewStatus(files, 'awaiting')
    expect(awaiting.candidates.map((c) => c.sku).sort()).toEqual(['7002', '7003', '7004'])
    const decisions: Record<string, 'approved' | 'skipped'> = {}
    for (const c of awaiting.candidates) decisions[c.key] = c.sku === '7002' ? 'approved' : 'skipped'
    submitReview(files, decisions)
    const result = await resultPromise
    expect(result.status).toBe('succeeded')
    const items = files.readItems()
    expect(items.find((i) => i.sku === '7002')).toMatchObject({ outcome: '已写入' })
    expect(fixture.ozonSeller.saves.map((s) => s.sku)).toEqual(['7002'])
  }, 60_000)

  it('skips an approved candidate whose price changed before the write, instead of overwriting it', async () => {
    fixture.ozonSeller.reset()
    const { resultPromise, files } = startSeller(`
  approval: 人工确认
  maxItems: "10"
`)
    const awaiting = await waitForReviewStatus(files, 'awaiting')
    const target = awaiting.candidates.find((c) => c.sku === '7002')!
    // While the candidate waits for a decision, someone else changes the field on the real site.
    fixture.ozonSeller.products.find((p) => p.sku === '7002')!.maxPrice = '999'
    submitReview(files, { [target.key]: 'approved' })
    await resultPromise
    const item = files.readItems().find((i) => i.sku === '7002')
    expect(item?.outcome).toBe('行情已变化，已跳过')
    expect(fixture.ozonSeller.saves).toHaveLength(0)
  }, 60_000)

  it('treats an undecided candidate as skipped once the review timeout runs out', async () => {
    fixture.ozonSeller.reset()
    const { resultPromise, files } = startSeller(
      `
  approval: 人工确认
  maxItems: "10"
`,
      { limits: 'loginTimeout: 10000, reviewTimeout: 10000, delayMs: 10, saveTimeout: 5000' },
    )
    await waitForReviewStatus(files, 'awaiting')
    const result = await resultPromise
    expect(result.status).toBe('succeeded')
    expect(fixture.ozonSeller.saves).toHaveLength(0)
  }, 60_000)
})

describe('ozon seller: write failures and ledger', () => {
  it('records a ledger entry after a successful write', async () => {
    fixture.ozonSeller.reset()
    const { resultPromise } = startSeller(`
  approval: 自动确认
  maxItems: "10"
`)
    await resultPromise
    const ledger = JSON.parse(readFileSync(join(paths.data, 'ozon-seller-ledger.json'), 'utf8')) as Record<string, { original: number; written: number }>
    const key = Object.keys(ledger).find((k) => k.endsWith('\u00007002'))
    expect(key).toBeDefined()
    expect(ledger[key as string].written).toBeCloseTo(1280 / 12.8, 2)
  }, 60_000)

  it('marks the row as 写入失败 and keeps the run going when a save fails', async () => {
    fixture.ozonSeller.reset()
    fixture.ozonSeller.products = [
      { sku: '7002', title: 'Will fail to save', status: 'в продаже', priceIndex: '不利', ozonPrice: '1 280 ₽', otherPrice: '', maxPrice: '150' },
    ]
    const { resultPromise, files } = startSeller(`
  approval: 自动确认
  maxItems: "10"
  selectors: { saveButton: "button:has-text(\\"没有这个按钮\\")" }
`)
    const result = await resultPromise
    expect(result.status).toBe('failed')
    const item = files.readItems()[0]
    expect(item.outcome).toBe('写入失败')
    expect(files.listArtifacts().some((a) => a.kind === 'screenshots')).toBe(true)
  }, 60_000)

  it('re-reads both price fields after a successful save and records them as 已写入', async () => {
    fixture.ozonSeller.reset()
    fixture.ozonSeller.products = [
      { sku: '7002', title: 'Ozon competitor priced', status: 'в продаже', priceIndex: '不利', ozonPrice: '1 280 ₽', otherPrice: '', maxPrice: '150' },
    ]
    const { resultPromise, files } = startSeller(`
  approval: 自动确认
  maxItems: "10"
`)
    const result = await resultPromise
    expect(result.status).toBe('succeeded')
    const item = files.readItems()[0]
    expect(item.outcome).toBe('已写入')
    expect(item.newMax).toBeCloseTo(1280 / 12.8, 2)
  }, 60_000)

  it('treats a save that the page silently reverts as 写入未生效 and skips the ledger', async () => {
    fixture.ozonSeller.reset()
    // The ledger file is shared across tests in this file (one `paths.data`), so start from whatever
    // the previous test may have left there and assert this write does not add to or change it.
    const ledgerFile = join(paths.data, 'ozon-seller-ledger.json')
    const before = existsSync(ledgerFile) ? (readFileSync(ledgerFile, 'utf8') as string) : null
    fixture.ozonSeller.products = [
      {
        sku: '7002',
        title: 'Promo field gets rejected',
        status: 'в продаже',
        priceIndex: '不利',
        ozonPrice: '1 280 ₽',
        otherPrice: '',
        maxPrice: '150',
        rejectPromoSave: true,
      },
    ]
    const { resultPromise, files } = startSeller(`
  approval: 自动确认
  maxItems: "10"
`)
    const result = await resultPromise
    expect(result.status).toBe('failed')
    const item = files.readItems()[0]
    expect(item.outcome).toBe('写入未生效')
    expect(item.error).toBe('写入未生效')
    expect(files.listArtifacts().some((a) => a.kind === 'screenshots')).toBe(true)
    const after = existsSync(ledgerFile) ? readFileSync(ledgerFile, 'utf8') : null
    expect(after).toBe(before)
  }, 60_000)
})

describe('ozon seller: 轮询循环', () => {
  it('rechecks previously processed SKUs on the next polling round', async () => {
    fixture.ozonSeller.reset()
    const { resultPromise, files } = startSeller(`
  approval: 自动确认
  scope: 轮询循环
  maxItems: "10"
  maxRounds: "2"
  intervalMinutes: "0"
`)
    const result = await resultPromise
    expect(result.status).toBe('succeeded')
    const items = files.readItems()
    const round1Skus = items.filter((i) => i.round === 1).map((i) => i.sku).sort()
    const round2Skus = items.filter((i) => i.round === 2).map((i) => i.sku).sort()
    expect(round1Skus).toEqual(['7002', '7003', '7004'])
    expect(round2Skus).toEqual(['7002', '7003', '7004'])
  }, 60_000)
})
