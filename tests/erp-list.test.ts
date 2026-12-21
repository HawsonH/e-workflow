import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Browser } from 'playwright'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { launchBrowser } from '../apps/server/src/browser'
import { dismissNotifications, FINAL_CANCEL, FINAL_SUBMIT, finalButtonLabel, MAX_SKUS, parseSkus } from '../apps/server/src/erp-listing'
import { RunFiles } from '../apps/server/src/output'
import { createPaths, ensureDirs, type Paths } from '../apps/server/src/paths'
import { runTask, type RunResult } from '../apps/server/src/runner'
import { parseTask } from '../apps/server/src/schema'
import { startFixture, type Fixture } from './fixture-server'

/* ---------- input rules, no browser ---------- */

describe('parseSkus', () => {
  it('splits on commas, semicolons and white space, and drops repeats', () => {
    expect(parseSkus('1001, 1002;1003\n1004，1005、1001  ')).toEqual(['1001', '1002', '1003', '1004', '1005'])
  })

  it('refuses anything that is not a number instead of skipping it', () => {
    expect(() => parseSkus('1001,abc')).toThrow(/只能是数字.*abc/)
    expect(() => parseSkus('12.5')).toThrow(/只能是数字/)
  })

  it('refuses an empty list and says why', () => {
    expect(() => parseSkus('')).toThrow(/没有可上架的 SKU/)
    expect(() => parseSkus(' , ; ')).toThrow(/没有可上架的 SKU/)
  })

  it('accepts more than one group of SKUs', () => {
    const many = Array.from({ length: MAX_SKUS + 1 }, (_, i) => String(1000 + i)).join(',')
    expect(parseSkus(many)).toHaveLength(MAX_SKUS + 1)
    expect(parseSkus(many.split(',').slice(0, MAX_SKUS).join(','))).toHaveLength(MAX_SKUS)
  })
})

describe('finalButtonLabel', () => {
  it('accepts the two buttons of the dialog footer', () => {
    expect(finalButtonLabel('确定上架到Ozon')).toBe(FINAL_SUBMIT)
    expect(finalButtonLabel(' 确定上架到ozon ')).toBe(FINAL_SUBMIT)
    expect(finalButtonLabel('取 消')).toBe(FINAL_CANCEL)
    expect(finalButtonLabel('取消')).toBe(FINAL_CANCEL)
  })

  it('refuses everything else, so a typo cannot click another button', () => {
    for (const v of ['确定', '上架', '', 'submit', '确定上架']) expect(() => finalButtonLabel(v)).toThrow(/只能是/)
  })
})

/* ---------- the step against the fake favorites page ---------- */

let fixture: Fixture
let browser: Browser
let root: string
let paths: Paths
const prevApi = process.env.WEBSPIDER_ERP_API
const profile = () => join(paths.profiles, 'maozierp.json')
const stateWith = (token: string) =>
  JSON.stringify({ origins: [{ origin: 'https://ozon.maozierp.com', localStorage: [{ name: 'maozierp-core-access', value: JSON.stringify({ accessToken: token }) }] }] })

beforeAll(async () => {
  fixture = await startFixture()
  browser = await launchBrowser({ headless: true })
  root = mkdtempSync(join(tmpdir(), 'webspider-erp-list-'))
  paths = createPaths(root)
  ensureDirs(paths)
  process.env.WEBSPIDER_ERP_API = fixture.url
})

afterAll(async () => {
  await browser?.close()
  await fixture?.close()
  if (prevApi === undefined) delete process.env.WEBSPIDER_ERP_API
  else process.env.WEBSPIDER_ERP_API = prevApi
  rmSync(root, { recursive: true, force: true })
})

beforeEach(() => {
  fixture.erp.reset()
  writeFileSync(profile(), stateWith('tok'))
})

interface Opts {
  shop?: string
  warehouse?: string
  priceFactor?: string
  strikeFactor?: string
  stock?: string
  finalButton?: string
  source?: string
}

const yamlOf = (skus: string, o: Opts = {}) => `
name: erp-list
start: $BASE/erp-favorites
profile: maozierp
limits: { delay: [0, 0], retries: 0, timeout: 8000 }
steps:
  - waitFor: ".vxe-table--main-wrapper tr.vxe-body--row"
  - erpList:
      skus: ${JSON.stringify(skus)}
      source: ${JSON.stringify(o.source ?? '')}
      shop: ${JSON.stringify(o.shop ?? 'zqwanju shop')}
      warehouse: ${JSON.stringify(o.warehouse ?? '不选择仓库')}
      priceFactor: ${JSON.stringify(o.priceFactor ?? '3')}
      strikeFactor: ${JSON.stringify(o.strikeFactor ?? '4.5')}
      ${o.stock === undefined ? '' : 'stock: ' + JSON.stringify(o.stock)}
      finalButton: ${JSON.stringify(o.finalButton ?? FINAL_SUBMIT)}
      settle: 100
      verifyTimeout: 2000
      verifyInterval: 100
`

let n = 0
async function run(skus: string, o: Opts = {}) {
  const parsed = parseTask(yamlOf(skus, o).replaceAll('$BASE', fixture.url))
  if (!parsed.ok) throw new Error(parsed.errors.join('; '))
  const files = new RunFiles(join(root, 'runs', `r${++n}`))
  const logs: string[] = []
  const result: RunResult = await runTask(parsed.task, {
    files,
    paths,
    browser,
    signal: new AbortController().signal,
    onEvent: (e) => {
      if (e.type === 'log') logs.push(`${e.level}: ${e.message}`)
    },
  })
  const items = files.readItems()
  const byStatus = (sku: string) => items.find((i) => i.sku === sku)?.status
  return { result, files, logs, items, byStatus }
}

describe('erpList: factors are checked before any page is touched', () => {
  it('rejects invalid stock before submitting', async () => {
    for (const stock of ['-1', '1.5', '9007199254740992']) {
      const { result } = await run('1002', { stock })
      expect(result.status).toBe('failed')
      expect(result.error).toContain('库存必须是非负整数')
    }
    expect(fixture.erp.submissions).toHaveLength(0)
  })

  it.each(['missing', 'disabled', 'reset'] as const)('does not submit when stock control is %s', async (mode) => {
    fixture.erp.stockMode = mode
    const { result } = await run('1002')
    expect(result.status).toBe('failed')
    expect(result.error).toContain('库存')
    expect(fixture.erp.submissions).toHaveLength(0)
  })

  it('refuses a strike factor that is not above the price factor', async () => {
    const { result } = await run('1002', { priceFactor: '3', strikeFactor: '3' })
    expect(result.status).toBe('failed')
    expect(result.error).toMatch(/必须大于售价的倍数/)
    expect(fixture.erp.submissions).toHaveLength(0)
  })

  it('refuses a misspelt final button before clicking anything', async () => {
    const { result, files } = await run('1002', { finalButton: '确定' })
    expect(result.status).toBe('failed')
    expect(result.error).toMatch(/最后点击的按钮只能是/)
    expect(fixture.erp.submissions).toHaveLength(0)
    expect(files.listArtifacts().some((a) => a.name.startsWith('listing-form'))).toBe(false)
  })
})

describe('erpList: real listing', () => {
  it('splits 51 products into groups and records every successful SKU once', async () => {
    fixture.erp.products = Array.from({ length: 51 }, (_, i) => ({ sku: String(2000 + i), price: 10, listed: false }))
    const { result, items, logs } = await run(fixture.erp.products.map((p) => p.sku).join(','))
    expect(result.status).toBe('succeeded')
    expect(items).toHaveLength(51)
    expect(new Set(items.map((item) => item.sku)).size).toBe(51)
    expect(items.every((item) => item.status === '上架成功')).toBe(true)
    expect(logs.join('\n')).toContain('开始第 2/2 组')
    expect(fixture.erp.submissions.flatMap((s) => s.rows)).toHaveLength(51)
    expect(fixture.erp.submissions.every((s) => s.stocks['zqwanju shop'] === '20000')).toBe(true)
  }, 120_000)

  it('stops later groups when an earlier submission cannot be confirmed', async () => {
    fixture.erp.products = Array.from({ length: 51 }, (_, i) => ({ sku: String(3000 + i), price: 10, listed: false }))
    fixture.erp.outcome = 'silent'
    const { result, items } = await run(fixture.erp.products.map((p) => p.sku).join(','))
    expect(result.status).toBe('failed')
    expect(result.error).toContain('后续组未提交')
    expect(items.find((item) => item.sku === '3050')?.status).toBe('未提交')
    expect(fixture.erp.submissions.flatMap((s) => s.rows).some((row) => row.sku === '3050')).toBe(false)
    expect(items.some((item) => item.status === '未确认')).toBe(true)
  }, 120_000)

  it('reads SKU rows from the upstream run rather than a long inline list', async () => {
    const source = new RunFiles(join(paths.runs, 'sku-source-test'))
    source.init()
    source.appendItem({ sku: '1002' })
    source.appendItem({ sku: '1003' })
    const { result, items } = await run('', { source: 'sku-source-test' })
    expect(result.status).toBe('succeeded')
    expect(items.map((item) => item.sku)).toEqual(['1002', '1003'])
  }, 60_000)
  it('lists several SKUs with one submit, each row priced from its own original price', async () => {
    const { result, items, byStatus, files } = await run('1002,1003,1004', { warehouse: 'ogl', stock: '123' })
    expect(result).toMatchObject({ status: 'succeeded', items: 3, errors: 0 })

    expect(fixture.erp.submissions).toHaveLength(1)
    const sub = fixture.erp.submissions[0]
    // The dialog opened with SDUFH ticked: only the wanted shop may be left, and "ogl" must not turn into "ozon ogl".
    expect(sub.shops).toEqual(['zqwanju shop'])
    expect(sub.stocks).toEqual({ SDUFH: '', 'Hiiot 15': '', 'zqwanju shop': '123' })
    expect(sub.warehouse).toBe('ogl')
    expect([...sub.rows].sort((a, b) => a.sku.localeCompare(b.sku))).toEqual([
      { sku: '1002', price: '60', strike: '90' },
      { sku: '1003', price: '90', strike: '135' },
      { sku: '1004', price: '120', strike: '180' },
    ])

    for (const sku of ['1002', '1003', '1004']) expect(byStatus(sku)).toBe('上架成功')
    expect(items.find((i) => i.sku === '1003')).toMatchObject({ shop: 'zqwanju shop', price: '90', strikePrice: '135', _key: 'erp:1003' })
    expect(files.listArtifacts().map((a) => a.name)).toEqual(expect.arrayContaining(['listing-form-1.png', 'after-listing-1.png']))
  })

  it('takes SKUs that sit on different pages in separate rounds', async () => {
    const { result, byStatus, files } = await run('1002,1006')
    expect(result.status).toBe('succeeded')
    expect(fixture.erp.submissions.map((s) => s.rows.map((r) => r.sku))).toEqual([['1002'], ['1006']])
    expect(byStatus('1002')).toBe('上架成功')
    expect(byStatus('1006')).toBe('上架成功')
    expect(files.listArtifacts().map((a) => a.name)).toEqual(expect.arrayContaining(['listing-form-1.png', 'listing-form-2.png']))
  })

  it('picks a warehouse by its whole name, so "ozon ogl" is not taken for "ogl" and the other way round', async () => {
    const a = await run('1002', { warehouse: 'ozon ogl' })
    expect(a.result.status).toBe('succeeded')
    expect(fixture.erp.submissions.at(-1)?.warehouse).toBe('ozon ogl')

    fixture.erp.reset()
    const b = await run('1003', { warehouse: 'ogl' })
    expect(b.result.status).toBe('succeeded')
    expect(fixture.erp.submissions.at(-1)?.warehouse).toBe('ogl')
  })

  it('fails before submitting when the shop or the warehouse is not in the dialog', async () => {
    const noShop = await run('1002', { shop: 'no such shop' })
    expect(noShop.result.status).toBe('failed')
    expect(noShop.result.error).toMatch(/弹窗里没有店铺/)

    const noWarehouse = await run('1002', { warehouse: 'no such warehouse' })
    expect(noWarehouse.result.status).toBe('failed')
    expect(noWarehouse.result.error).toMatch(/没有仓库/)
    expect(fixture.erp.submissions).toHaveLength(0)
    expect(noShop.byStatus('1002')).toBe('未提交')
  })

  it('reports a SKU that is already listed as 已上架 and does not fail the node', async () => {
    fixture.erp.products.find((p) => p.sku === '1002')!.listed = true
    const { result, byStatus } = await run('1003,1002')
    expect(result.status).toBe('succeeded')
    expect(byStatus('1003')).toBe('上架成功')
    expect(byStatus('1002')).toBe('已上架')
    expect(fixture.erp.submissions).toHaveLength(1)
    expect(fixture.erp.submissions[0].rows.map((r) => r.sku)).toEqual(['1003'])
  })

  it('fails the node for a SKU that is not in the favorites', async () => {
    const { result, byStatus } = await run('1003,9999')
    expect(result.status).toBe('failed')
    expect(result.error).toMatch(/没有上架成功.*9999 未找到/)
    // The one that could be listed still was, and both are written down.
    expect(byStatus('1003')).toBe('上架成功')
    expect(byStatus('9999')).toBe('未找到')
  })

  it('fails the node when the ERP records a failed listing, with the ERP error text', async () => {
    fixture.erp.outcome = 'failed'
    const { result, items, byStatus } = await run('1002')
    expect(result.status).toBe('failed')
    expect(result.error).toMatch(/1002 上架失败/)
    expect(byStatus('1002')).toBe('上架失败')
    expect(String(items[0].detail)).toContain('Недопустимое значение атрибута')
  })

  it('does not call a click a success: no record in the ERP means 未确认', async () => {
    fixture.erp.outcome = 'silent'
    const { result, byStatus } = await run('1002')
    expect(fixture.erp.submissions).toHaveLength(1)
    expect(result.status).toBe('failed')
    expect(result.error).toMatch(/1002 未确认/)
    expect(byStatus('1002')).toBe('未确认')
  })

  it('reports all_failed as 上架失败 even without a parent error message', async () => {
    fixture.erp.outcome = 'all_failed'
    const { result, items, byStatus } = await run('1002')
    expect(result.status).toBe('failed')
    expect(byStatus('1002')).toBe('上架失败')
    expect(String(items[0].detail)).toContain('all_failed')
  })

  it('does not take an older record of the same SKU as proof', async () => {
    // The fake ERP already holds record 500 (all_imported) for 1001, made before this run.
    fixture.erp.outcome = 'silent'
    const { result, byStatus } = await run('1001')
    expect(result.status).toBe('failed')
    expect(byStatus('1001')).toBe('未确认')

    fixture.erp.reset()
    const ok = await run('1001')
    expect(ok.result.status).toBe('succeeded')
    expect(ok.byStatus('1001')).toBe('上架成功')
    expect(ok.items[0]).toMatchObject({ price: '30', strikePrice: '45' })
  })
})

describe('erpList: rehearsal (最后点 取 消)', () => {
  it('dismisses a notification obscuring the dialog controls', async () => {
    const page = await browser.newPage()
    try {
      await page.setContent('<div class="ant-notification-notice"><button class="ant-notification-notice-close" onclick="this.parentElement.remove()">close</button></div>')
      await dismissNotifications(page)
      expect(await page.locator('.ant-notification-notice').count()).toBe(0)
    } finally { await page.close() }
  })
  it('goes through every step but submits nothing, and does not fail', async () => {
    const { result, byStatus, files } = await run('1002,1003', { finalButton: FINAL_CANCEL })
    expect(result.status).toBe('succeeded')
    expect(fixture.erp.submissions).toHaveLength(0)
    expect(fixture.erp.products.every((p) => !p.listed)).toBe(true)
    expect(byStatus('1002')).toBe('演练未提交')
    expect(byStatus('1003')).toBe('演练未提交')
    expect(files.listArtifacts().some((a) => a.name === 'listing-form-1.png')).toBe(true)
  })

  it('only works through the first batch and says so for the rest', async () => {
    const { result, byStatus, items } = await run('1002,1006', { finalButton: '取消' })
    expect(result.status).toBe('succeeded')
    expect(fixture.erp.submissions).toHaveLength(0)
    expect(byStatus('1002')).toBe('演练未提交')
    expect(byStatus('1006')).toBe('演练未提交')
    expect(String(items.find((i) => i.sku === '1006')?.detail)).toMatch(/第一批/)
  })

  it('needs no ERP login, since there is nothing to check afterwards', async () => {
    unlinkSync(profile())
    const { result } = await run('1002', { finalButton: FINAL_CANCEL })
    expect(result.status).toBe('succeeded')
  })
})

describe('erpList: stops before the irreversible click when it could not check the result', () => {
  it('fails when there is no saved ERP login', async () => {
    unlinkSync(profile())
    const { result, byStatus, files } = await run('1002')
    expect(result.status).toBe('failed')
    expect(result.error).toMatch(/登录态/)
    expect(fixture.erp.submissions).toHaveLength(0)
    expect(byStatus('1002')).toBe('未提交')
    expect(files.listArtifacts().some((a) => a.name.startsWith('listing-form'))).toBe(false)
  })

  it('fails when the saved login has expired', async () => {
    writeFileSync(profile(), stateWith('old-token'))
    const { result, byStatus } = await run('1002')
    expect(result.status).toBe('failed')
    expect(result.error).toMatch(/登录已过期/)
    expect(fixture.erp.submissions).toHaveLength(0)
    expect(byStatus('1002')).toBe('未提交')
  })
})
