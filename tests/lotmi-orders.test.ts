import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { launchBrowser } from '../apps/server/src/browser'
import { orderImageFromState, parseSellerAmount, readOrderWeight, readProductWeight, runLotmiOrders, runOrderCost, scanOrderRows, shouldUseOrderForSingleTest } from '../apps/server/src/lotmi-orders-runner'
import { RunFiles } from '../apps/server/src/output'
import { createPaths, ensureDirs } from '../apps/server/src/paths'
import { runPricingTask } from '../apps/server/src/pricing-runner'
import { locateOrderProduct, openProductFromOrder, runOrderReprice } from '../apps/server/src/ozon-seller-runner'
import { readReview, submitReview } from '../apps/server/src/ozon-runner'
import { parseTask } from '../apps/server/src/schema'
import { WorkflowLibrary } from '../apps/server/src/workflow'
import { TaskLibrary } from '../apps/server/src/tasks'
import { createApp } from '../apps/server/src/server'
import { Store } from '../apps/server/src/db'
import { SkuDatabase } from '../apps/server/src/sku-db'
import type { Page } from 'playwright'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function task(text: string) { const result = parseTask(text); if (!result.ok) throw new Error(result.errors.join('; ')); return result.task }
function saveTestLogin(paths: ReturnType<typeof createPaths>) {
  for (const name of ['test', 'flow']) writeFileSync(join(paths.profiles, name + '.json'), JSON.stringify({ cookies: [], origins: [] }))
}

describe('Lotmi order pricing', () => {
  it('opens the exact product from its waiting order without scanning the catalogue', async () => {
    const browser = await launchBrowser({ headless: true })
    try {
      const page = await browser.newPage()
      await page.route('http://fixture.test/**', async (route) => {
        const url = new URL(route.request().url())
        if (url.pathname === '/app/postings/fbs') {
          await route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<button>等待备货</button><table><tr><td><span>order-1</span></td><td><span class="dn-c2a" role="button" onclick="location.href='/app/products?filter=all&search=mz-1'">mz-1</span></td></tr></table>` })
        } else {
          expect(url.searchParams.get('search')).toBe('mz-1')
          await route.fulfill({ contentType: 'text/html', body: '<table><tr><td><span>mz-1</span></td></tr></table>' })
        }
      })
      const row = await openProductFromOrder(page, 'http://fixture.test', 'order-1', 'mz-1', new AbortController().signal, 5)
      expect(await row.innerText()).toContain('mz-1')
    } finally { await browser.close() }
  }, 30000)
  it('reads the matching order row weight per item without opening product pages', async () => {
    const browser = await launchBrowser({ headless: true })
    try {
      const page = await browser.newPage()
      await page.route('http://fixture.test/**', async (route) => {
        expect(new URL(route.request().url()).pathname).toBe('/orders')
        await route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<button>等待备货</button><table><tr><td><button onclick="document.querySelector('dialog').showModal()">order-1</button></td></tr></table><dialog><h1>订单order-1</h1><table><thead><tr><th>商品</th><th>数量</th><th>声明重量，千克</th></tr></thead><tbody><tr><td><span>mz-1</span></td><td>3</td><td>0.312</td></tr><tr><td><span>mz-10</span></td><td>1</td><td>1</td></tr></tbody></table></dialog>` })
      })
      expect(await readOrderWeight(page, 'order-1', 'mz-1', { url: 'http://fixture.test/orders', pageIndex: 0, signature: '' }, new AbortController().signal)).toBe(104)
    } finally { await browser.close() }
  }, 30000)
  it('scans all product pages without a search query and rejects duplicate offer IDs', async () => {
    const browser = await launchBrowser({ headless: true })
    try {
      const page = await browser.newPage()
      let duplicate = false
      await page.route('http://fixture.test/**', async (route) => {
        const url = new URL(route.request().url())
        expect(url.searchParams.has('search')).toBe(false)
        const second = url.searchParams.get('page') === '2'
        const sku = second ? 'mz-2' : duplicate ? 'mz-2' : 'mz-20'
        await route.fulfill({ contentType: 'text/html', body: '<table><tbody><tr><td><span>' + sku + '</span></td><td>' + (second ? 'second' : 'first') + '</td></tr></tbody></table>' + (second ? '' : '<form action="/app/products"><input type="hidden" name="page" value="2"><button data-widget="pagination-next">next</button></form>') })
      })
      const signal = new AbortController().signal
      const match = await locateOrderProduct(page, 'http://fixture.test', 'mz-2', signal)
      expect(await match?.innerText()).toContain('mz-2')
      duplicate = true
      await expect(locateOrderProduct(page, 'http://fixture.test', 'mz-2', signal)).rejects.toThrow('匹配不唯一')
    } finally { await browser.close() }
  }, 30000)
  it('does not review or open the seller page for an already completed order repricing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lotmi-order-done-')); roots.push(root)
    const paths = createPaths(root); ensureDirs(paths)
    const upstream = new RunFiles(join(paths.runs, 'priced')); upstream.init()
    upstream.appendItem({ sku: 'mz-1', shop: 'shop', '状态': '已计算', '销售价': 30, '保底价': 25, '现毛利率': 0, '应得毛利率': 0.3 })
    const files = new RunFiles(join(paths.runs, 'run')); files.init()
    const store = new Store(':memory:'); const db = new SkuDatabase(store)
    try {
      expect(db.claimStage('mz-1', 'shop', 'order', 'old')).toBe(true)
      db.completeStage('mz-1', 'shop', 'order', 'old', {})
      const spec = task('name: reprice\nozonSeller: { mode: order, rows: priced }').ozonSeller!
      const result = await runOrderReprice({} as Page, 'shop', spec, { files, paths, skuDb: db, signal: new AbortController().signal })
      expect(result.status).toBe('succeeded')
      expect(files.readItems()).toContainEqual(expect.objectContaining({ sku: 'mz-1', outcome: '已完成出单改价' }))
      expect(readReview(files)).toBeNull()
    } finally { store.close() }
  })
  it('resolves a picture only for a unique matching posting and offer ID', () => {
    const state = (products: unknown[]) => `(window.__MODULE_STATE__=window.__MODULE_STATE__||{})["postings"]=${JSON.stringify({ postings: { postings: [{ postingNumber: 'order-1', products }] } })}`
    const product = { offerId: 'offer-1', pictureUrl: 'https://example.test/product.jpg' }
    expect(orderImageFromState(state([product]), 'order-1', 'offer-1')).toBe(product.pictureUrl)
    expect(orderImageFromState(state([product]), 'order-2', 'offer-1')).toBeNull()
    expect(orderImageFromState(state([product, product]), 'order-1', 'offer-1')).toBeNull()
    expect(orderImageFromState(state([{ ...product, pictureUrl: 'http://example.test/a' }]), 'order-1', 'offer-1')).toBeNull()
  })
  it('registers the shipped workflow and all its tasks', () => {
    const paths = createPaths(process.cwd())
    const workflow = new WorkflowLibrary(paths).load('二次改价.json')
    const tasks = new TaskLibrary(paths)
    expect(workflow.nodes.map((node) => node.id)).toEqual(['orders', 'images', 'match', 'cost', 'pricing', 'reprice'])
    for (const node of workflow.nodes) expect(tasks.load(node.task)).toBeTruthy()
  })
  it('parses decimal-comma amounts without silently accepting malformed values', () => {
    expect(parseSellerAmount('23,75 ¥')).toBe(23.75)
    expect(parseSellerAmount('31.64 ¥')).toBe(31.64)
    expect(parseSellerAmount('1,234,56 ¥')).toBeNull()
  })

  it('single-order mode chooses only a complete SKU and retains its other orders', () => {
    const row = { posting: 'a', sku: 'one', image: 'image.png', settle: 12, weight: 100, status: '待补成本', reason: '' }
    expect(shouldUseOrderForSingleTest({ ...row, weight: null }, null)).toBe(false)
    expect(shouldUseOrderForSingleTest({ ...row, image: undefined }, null)).toBe(false)
    expect(shouldUseOrderForSingleTest(row, null)).toBe(true)
    expect(shouldUseOrderForSingleTest({ ...row, posting: 'b', settle: null }, 'one')).toBe(true)
    expect(shouldUseOrderForSingleTest({ ...row, sku: 'two' }, 'one')).toBe(false)
  })

  it('searches once per SKU and carries verified costs back to every order', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lotmi-cost-')); roots.push(root)
    const paths = createPaths(root); ensureDirs(paths)
    const orders = new RunFiles(join(paths.runs, 'orders')); orders.init()
    const image = orders.artifactPath('downloads', 'item.png')
    writeFileSync(image, Buffer.from('89504e470d0a1a0a', 'hex'))
    orders.appendItem({ _key: 'a', shop: 'shop', posting: 'a', sku: 'one', image, settle: 23, weight: 250, status: '待补成本' })
    orders.appendItem({ _key: 'b', shop: 'shop', posting: 'b', sku: 'one', settle: 24, weight: 250, status: '待核对', reason: '无法获取商品图片' })
    orders.appendItem({ _key: 'c', shop: 'shop', posting: 'c', sku: 'missing', status: '待核对', reason: '无法获取商品图片' })
    const prepared = new RunFiles(join(paths.runs, 'prepared'))
    await runOrderCost(task('name: images\norderCost: { source: orders, prepare: true }'), { files: prepared, paths, signal: new AbortController().signal })
    expect(prepared.readItems()).toHaveLength(1)
    const match = new RunFiles(join(paths.runs, 'match')); match.init()
    match.appendItem({ _key: '订单商品!1', 状态: '已核算', 成本价: 12, 同款商品明细: '[]' })
    const output = new RunFiles(join(paths.runs, 'cost'))
    await runOrderCost(task('name: cost\norderCost: { source: orders, prepared: prepared, match: match }'), { files: output, paths, signal: new AbortController().signal })
    expect(output.readItems().map((row) => [row.posting, row.cost, row.status])).toEqual([['a', 12, '待补成本'], ['b', 12, '待补成本'], ['c', null, '待核对']])
  })

  it('requires approval and verifies both prices after saving', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lotmi-reprice-')); roots.push(root)
    const paths = createPaths(root); ensureDirs(paths)
    let maximum = '20', promo = '18', saves = 0
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      res.setHeader('content-type', 'text/html; charset=utf-8')
      if (url.pathname === '/save') {
        maximum = url.searchParams.get('max')!; promo = url.searchParams.get('promo')!; saves++
        res.end('ok'); return
      }
      if (url.pathname === '/price') {
        res.end('<div><div>最高价格</div><input value="' + maximum + '"></div><div><div>促销活动限制</div><input value="' + promo + '"></div><button onclick="fetch(\'/save?max=\'+document.querySelectorAll(\'input\')[0].value+\'&promo=\'+document.querySelectorAll(\'input\')[1].value)">Сохранить</button>'); return
      }
      res.end('<div data-widget="currentSellerInfo"><span class="n2d-m2">shop</span></div><table><thead><tr><th>货号</th><th data-cell-name="th-sellerPrice">价格</th></tr></thead><tbody><tr><td><span>mz-1</span></td><td><a href="/price">管理</a></td></tr></tbody></table>')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    const pricing = new RunFiles(join(paths.runs, 'priced')); pricing.init()
    pricing.appendItem({ shop: 'shop', sku: 'mz-1', 状态: '已计算', 销售价: 30, 保底价: 25, 现毛利率: 0.5, 应得毛利率: 0.3 })
    pricing.appendItem({ shop: 'shop', sku: 'conflict', 状态: '已计算', 销售价: 30, 保底价: 25, 现毛利率: 0.1, 应得毛利率: 0.3 })
    pricing.appendItem({ shop: 'shop', sku: 'conflict', 状态: '已计算', 销售价: 31, 保底价: 25, 现毛利率: 0.1, 应得毛利率: 0.3 })
    const files = new RunFiles(join(paths.runs, 'reprice')); files.init()
    const spec = task('name: reprice\nozonSeller: { mode: order, rows: priced, baseUrl: "http://127.0.0.1:' + port + '", headless: true, limits: { delayMs: 100 } }').ozonSeller!
    const browser = await launchBrowser({ headless: true })
    try {
      const page = await browser.newPage()
      const running = runOrderReprice(page, 'shop', spec, { files, paths, signal: new AbortController().signal })
      for (let i = 0; i < 100 && readReview(files)?.status !== 'awaiting'; i++) await new Promise((resolve) => setTimeout(resolve, 100))
      expect(saves).toBe(0)
      expect(readReview(files)?.candidates).toHaveLength(1)
      submitReview(files, { 'mz-1': 'approved' })
      expect((await running).status).toBe('succeeded')
      expect([maximum, promo, saves]).toEqual(['30', '25', 1])
      expect(files.readItems()).toContainEqual(expect.objectContaining({ sku: 'mz-1', outcome: '已写入' }))
      expect(files.readItems()).toContainEqual(expect.objectContaining({ sku: 'conflict', outcome: '待核对', error: '同货号订单算价不一致' }))
    } finally { await browser.close(); await new Promise<void>((resolve) => server.close(() => resolve())) }
  }, 30000)

  it('reviews and reads back multiple order products in one run', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lotmi-batch-')); roots.push(root)
    const paths = createPaths(root); ensureDirs(paths)
    const saved = new Map<string, { max: string; promo: string }>()
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      res.setHeader('content-type', 'text/html; charset=utf-8')
      if (url.pathname === '/save') { saved.set(url.searchParams.get('sku')!, { max: url.searchParams.get('max')!, promo: url.searchParams.get('promo')! }); res.end('ok'); return }
      if (url.pathname === '/price') {
        const sku = url.searchParams.get('sku')!, values = saved.get(sku) ?? { max: '20', promo: '18' }
        res.end('<div><div>最高价格</div><input value="' + values.max + '"></div><div><div>促销活动限制</div><input value="' + values.promo + '"></div><button onclick="fetch(\'/save?sku=' + sku + '&max=\'+document.querySelectorAll(\'input\')[0].value+\'&promo=\'+document.querySelectorAll(\'input\')[1].value)">Сохранить</button>'); return
      }
      res.end('<div data-widget="currentSellerInfo"><span class="n2d-m2">shop</span></div><table><thead><tr><th>货号</th><th data-cell-name="th-sellerPrice">价格</th></tr></thead><tbody>' + ['mz-1', 'mz-2'].map((sku) => '<tr><td><span>' + sku + '</span></td><td><a href="/price?sku=' + sku + '">管理</a></td></tr>').join('') + '</tbody></table>')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    const pricing = new RunFiles(join(paths.runs, 'priced')); pricing.init()
    for (const sku of ['mz-1', 'mz-2']) pricing.appendItem({ shop: 'shop', sku, 状态: '已计算', 销售价: 30, 保底价: 25, 现毛利率: 0.1, 应得毛利率: 0.3 })
    const files = new RunFiles(join(paths.runs, 'reprice')); files.init()
    const spec = task('name: reprice\nozonSeller: { mode: order, rows: priced, baseUrl: "http://127.0.0.1:' + port + '", headless: true, limits: { delayMs: 100 } }').ozonSeller!
    const browser = await launchBrowser({ headless: true })
    try {
      const page = await browser.newPage()
      const running = runOrderReprice(page, 'shop', spec, { files, paths, signal: new AbortController().signal })
      for (let i = 0; i < 150 && readReview(files)?.status !== 'awaiting'; i++) await new Promise((resolve) => setTimeout(resolve, 100))
      expect(readReview(files)?.candidates).toHaveLength(2)
      submitReview(files, { 'mz-1': 'approved', 'mz-2': 'approved' })
      const result = await running
      expect(result.status, result.error).toBe('succeeded')
      expect([...saved.entries()].sort()).toEqual([['mz-1', { max: '30', promo: '25' }], ['mz-2', { max: '30', promo: '25' }]])
      expect(files.readItems().filter((row) => row.outcome === '已写入')).toHaveLength(2)
    } finally { await browser.close(); await new Promise<void>((resolve) => server.close(() => resolve())) }
  }, 60000)

  it('extracts separate order rows and reads weight through the matching product and label', async () => {
    const browser = await launchBrowser({ headless: true })
    try {
      const page = await browser.newPage()
      await page.setContent('<table><tr><td>order-1</td><td><span class="dn-c2a" role="button">mz-1</span></td><td><span class="dn-dd4t">23,75 ¥</span></td></tr><tr><td>order-2</td><td><span class="dn-c2a" role="button">mz-1</span></td><td><span class="dn-dd4t">31,64 ¥</span></td></tr></table>')
      expect((await scanOrderRows(page)).map((r) => [r.posting, r.sku, r.settle])).toEqual([['order-1', 'mz-1', 23.75], ['order-2', 'mz-1', 31.64]])
      await page.context().route('http://fixture.test/**', async (route) => {
        const url = route.request().url()
        if (url.includes('/app/products')) return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<button onclick="this.remove()">明白了</button><table><tr><td><span>mz-1</span></td><td><a href="/edit" aria-label="编辑">编辑</a></td></tr><tr><td><span>mz-10</span></td><td><a href="/wrong" aria-label="编辑">编辑</a></td></tr></table>' })
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<label for="dynamic-id">含包装重量，克 *</label><input id="dynamic-id" value="250">' })
      })
      expect(await readProductWeight(page, 'mz-1', 'http://fixture.test')).toBe(250)
    } finally { await browser.close() }
  }, 40000)

  it('reads the current Lotmi nested SKU button without including its quantity', async () => {
    const browser = await launchBrowser({ headless: true })
    try {
      const page = await browser.newPage()
      await page.setContent('<table><tr><td data-widget="fbs-table-column-postingNumber-0">123-4</td><td data-widget="fbs-table-column-orderDetails-0"><span><span>2个</span><span role="button">mz-123</span></span></td><td data-widget="fbs-table-column-price-0">25,66 ¥</td></tr></table>')
      expect((await scanOrderRows(page)).map((r) => [r.posting, r.sku, r.settle])).toEqual([['123-4', 'mz-123', 25.66]])
    } finally { await browser.close() }
  }, 20000)

  it('passes each order through the cost placeholder and prices valid rows without treating missing cost as zero', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lotmi-')); roots.push(root)
    const paths = createPaths(root); ensureDirs(paths)
    const source = new RunFiles(join(paths.runs, 'orders')); source.init()
    source.appendItem({ posting: 'a', sku: 'mz-1', settle: 23.75, weight: 250, status: '待补成本', reason: '' })
    source.appendItem({ posting: 'b', sku: 'mz-1', settle: 31.64, weight: 250, status: '待补成本', reason: '' })
    const costFiles = new RunFiles(join(paths.runs, 'cost'))
    const costTask = task('name: cost\norderCost: { source: orders }')
    await runOrderCost(costTask, { files: costFiles, paths, signal: new AbortController().signal })
    const priceTask = task('name: price\npricing: { rows: cost }')
    const priced = new RunFiles(join(paths.runs, 'priced'))
    await runPricingTask(priceTask, { files: priced, paths, signal: new AbortController().signal })
    expect(priced.readItems().map((r) => [r.posting, r['结算价'], r['状态'], r['销售价']])).toEqual([['a', 23.75, '待补成本', ''], ['b', 31.64, '待补成本', '']])
    const supplied = new RunFiles(join(paths.runs, 'supplied')); supplied.init()
    for (const row of costFiles.readItems()) supplied.appendItem({ ...row, cost: 5 })
    const calculated = new RunFiles(join(paths.runs, 'calculated'))
    await runPricingTask(task('name: price\npricing: { rows: supplied }'), { files: calculated, paths, signal: new AbortController().signal })
    const results = calculated.readItems()
    expect(results.map((r) => r['状态'])).toEqual(['已计算', '已计算'])
    expect(results[0]['销售价']).not.toEqual(results[1]['销售价'])
  })

  it('follows a SKU link that opens a new tab', async () => {
    const browser = await launchBrowser({ headless: true })
    try {
      const page = await browser.newPage()
      await page.context().route('http://fixture.test/**', async (route) => {
        const url = new URL(route.request().url())
        let body: string
        if (url.pathname === '/orders') body = '<button>等待备货</button><span class="dn-c2a" role="button" onclick="window.open(\'/app/products?filter=all&search=mz-1\')">mz-1</span>'
        else if (url.pathname === '/app/products') body = '<table><tr><td>mz-1</td><td><a href="/edit" target="_blank" aria-label="编辑">编辑</a></td></tr></table>'
        else body = '<label for="w">含包装重量，克 *</label><input id="w" value="320">'
        await route.fulfill({ contentType: 'text/html; charset=utf-8', body })
      })
      const shown: string[] = []
      expect(await readProductWeight(page, 'mz-1', 'http://fixture.test', (p) => { if (p) shown.push(p.url()) }, 'http://fixture.test/orders')).toBe(320)
      expect(shown.length).toBeGreaterThan(1)
      expect(page.context().pages()).toHaveLength(1)
    } finally { await browser.close() }
  }, 20000)

  it('opens the product edit option from a row menu', async () => {
    const browser = await launchBrowser({ headless: true })
    try {
      const page = await browser.newPage()
      await page.context().route('http://fixture.test/**', async (route) => {
        const url = new URL(route.request().url())
        const body = url.pathname === '/app/products'
          ? '<table><tr><td>mz-1</td><td><div class="c9r135-a0" onclick="document.querySelector(\'[role=menu]\').hidden=false">菜单</div></td></tr></table><div role="menu" hidden><a href="/edit">编辑商品</a></div>'
          : '<label for="w">含包装重量，克 *</label><input id="w" value="320">'
        await route.fulfill({ contentType: 'text/html; charset=utf-8', body })
      })
      expect(await readProductWeight(page, 'mz-1', 'http://fixture.test')).toBe(320)
    } finally { await browser.close() }
  }, 20000)

  it('collects paginated orders, caches each SKU weight and keeps unparseable prices', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lotmi-')); roots.push(root)
    const paths = createPaths(root); ensureDirs(paths); saveTestLogin(paths)
    let productHits = 0
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      res.setHeader('content-type', 'text/html; charset=utf-8')
      if (url.pathname === '/app/postings/fbs') {
        const second = url.searchParams.get('page') === '2'
        res.end('<span class="n2d-m2">shop A</span><button>等待备货</button><table><tr><td>' + (second ? 'order-2' : 'order-1') + '</td><td><span class="dn-c2a" role="button" onclick="location.href=\'/app/products?filter=all&search=mz-1\'">mz-1</span></td><td><span class="dn-dd4t">' + (second ? '31,64' : '23,75') + ' ¥</span></td></tr>' + (second ? '<tr><td>order-3</td><td><span class="dn-c2a" role="button" onclick="location.href=\'/app/products?filter=all&search=mz-2\'">mz-2</span></td><td><span class="dn-dd4t">未知</span></td></tr>' : '') + '</table>' + (second ? '<button data-widget="pagination-next" disabled>下一页</button>' : '<button data-widget="pagination-next" onclick="location.href=\'?page=2\'">下一页</button>'))
      } else if (url.pathname === '/app/products') {
        productHits++
        const sku = url.searchParams.get('search')
        res.end('<table><tr><td><span>' + sku + '</span></td><td><a href="/edit?sku=' + sku + '" aria-label="编辑">编辑</a></td></tr></table>')
      } else res.end('<button onclick="this.remove()">明白了</button><label for="w">含包装重量，克 *</label><input id="w" value="250">')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const port = (server.address() as AddressInfo).port
      const files = new RunFiles(join(paths.runs, 'orders'))
      const result = await runLotmiOrders(task('name: orders\nlotmiOrders: { baseUrl: "http://127.0.0.1:' + port + '", profile: test, headless: true }'), { files, paths, signal: new AbortController().signal })
      expect(result.status, result.error).toBe('succeeded')
      expect(files.readItems().map((r) => [r.posting, r.sku, r.settle, r.weight])).toEqual([['order-1', 'mz-1', 23.75, 250], ['order-2', 'mz-1', 31.64, 250], ['order-3', 'mz-2', null, 250]])
      expect(productHits).toBe(2)
      expect(files.readItems()[2].status).toBe('待核对')
    } finally { await new Promise<void>((resolve) => server.close(() => resolve())) }
  }, 30000)

  it('returns to a client-side pagination page before opening its SKU', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lotmi-spa-')); roots.push(root)
    const paths = createPaths(root); ensureDirs(paths); saveTestLogin(paths)
    let productHits = 0
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      res.setHeader('content-type', 'text/html; charset=utf-8')
      if (url.pathname === '/app/postings/fbs') res.end(`<span class="n2d-m2">shop</span><button>等待备货</button>
        <table><tbody id="rows"></tbody></table><button data-widget="pagination-next" onclick="show(1)">下一页</button>
        <script>function show(n) {
          document.querySelector('#rows').innerHTML = n ? row('order-2','mz-1') + row('order-3','mz-2') : row('order-1','mz-1');
          document.querySelector('[data-widget]').disabled = !!n;
        }
        function row(order, sku) { return '<tr><td>'+order+'</td><td><span class="dn-c2a" role="button" data-sku="'+sku+'">'+sku+'</span></td><td><span class="dn-dd4t">23,75 ¥</span></td></tr>' }
        document.addEventListener('click', e => { if (e.target.dataset.sku) location.href = '/app/products?filter=all&search=' + e.target.dataset.sku })
        show(0)</script>`)
      else if (url.pathname === '/app/products') {
        productHits++
        const sku = url.searchParams.get('search')
        res.end('<table><tr><td>' + sku + '</td><td><a href="/edit" aria-label="编辑">编辑</a></td></tr></table>')
      } else res.end('<label for="w">含包装重量，克 *</label><input id="w" value="250">')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const port = (server.address() as AddressInfo).port
      const files = new RunFiles(join(paths.runs, 'orders'))
      const result = await runLotmiOrders(task('name: orders\nlotmiOrders: { baseUrl: "http://127.0.0.1:' + port + '", profile: test, headless: true }'), { files, paths, signal: new AbortController().signal })
      expect(result.status, result.error).toBe('succeeded')
      expect(files.readItems().map((row) => [row.posting, row.sku, row.weight])).toEqual([['order-1', 'mz-1', 250], ['order-2', 'mz-1', 250], ['order-3', 'mz-2', 250]])
      expect(productHits).toBe(2)
    } finally { await new Promise<void>((resolve) => server.close(() => resolve())) }
  }, 30000)

  it('runs the three-node workflow and preserves orders awaiting cost', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lotmi-flow-')); roots.push(root)
    const paths = createPaths(root); ensureDirs(paths); saveTestLogin(paths)
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      res.setHeader('content-type', 'text/html; charset=utf-8')
      if (url.pathname === '/app/postings/fbs') res.end('<span class="n2d-m2">shop A</span><button>等待备货</button><table><tr><td>order-1</td><td><span class="dn-c2a" role="button" onclick="location.href=\'/app/products?filter=all&search=mz-1\'">mz-1</span></td><td><span class="dn-dd4t">23,75 ¥</span></td></tr></table>')
      else if (url.pathname === '/app/products') res.end('<table><tr><td>mz-1</td><td><a aria-label="编辑" href="/edit">编辑</a></td></tr></table>')
      else res.end('<label for="w">含包装重量，克 *</label><input id="w" value="250">')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    writeFileSync(join(paths.tasks, 'lotmi-orders.yaml'), 'name: orders\ninputs:\n  shop: { default: "" }\n  scope: { default: "批量巡店" }\nlotmiOrders:\n  baseUrl: "http://127.0.0.1:' + port + '"\n  profile: flow\n  headless: true\n  shop: "${input.shop}"\n  scope: "${input.scope}"')
    for (const name of ['order-cost-placeholder.yaml', 'order-pricing.yaml']) writeFileSync(join(paths.tasks, name), readFileSync(join(process.cwd(), 'tasks', name)))
    const workflow = JSON.parse(readFileSync(join(process.cwd(), 'workflows', '二次改价.json'), 'utf8'))
    workflow.inputs.shop.default = 'shop A'
    workflow.inputs.scope.default = '批量巡店'
    workflow.nodes = workflow.nodes.filter((node: { id: string }) => ['orders', 'cost', 'pricing'].includes(node.id))
    workflow.nodes.find((node: { id: string }) => node.id === 'cost').task = 'order-cost-placeholder.yaml'
    workflow.nodes.find((node: { id: string }) => node.id === 'cost').inputs = { source: '{{orders.runId}}' }
    workflow.edges = [{ from: 'orders', to: 'cost' }, { from: 'cost', to: 'pricing' }]
    writeFileSync(join(paths.workflows, 'flow.json'), JSON.stringify(workflow))
    const app = await createApp(root)
    try {
      const started = app.workflows.start('flow.json', { trigger: 'manual' })
      let view = started
      const deadline = Date.now() + 25000
      while (view.status === 'running' && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100))
        view = (await app.app.inject({ method: 'GET', url: '/api/workflow-runs/' + started.id })).json()
      }
      const orderNode = view.nodes.find((node) => node.id === 'orders')
      const detail = orderNode?.run_id ? app.manager.filesOf(orderNode.run_id).readLog() : ''
      expect(view.status, `${view.error ?? ''} ${JSON.stringify(orderNode)} ${JSON.stringify(detail)}`).toBe('succeeded')
      const pricing = view.nodes.find((node) => node.id === 'pricing')!
      const items = app.manager.filesOf(pricing.run_id!).readItems()
      expect(items[0]).toMatchObject({ posting: 'order-1', sku: 'mz-1', weight: 250, '结算价': 23.75, '状态': '待核对' })
    } finally {
      await app.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }, 30000)

  it('requires a saved login and reports an expired login', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lotmi-login-')); roots.push(root)
    const paths = createPaths(root); ensureDirs(paths)
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      if (req.url?.startsWith('/app/registration/signin')) res.end('<div>登录</div>')
      else res.end('<script>setTimeout(() => location.href = "/app/registration/signin", 1200)</script>')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const logs: string[] = []
    try {
      const port = (server.address() as AddressInfo).port
      const spec = task('name: orders\nlotmiOrders: { baseUrl: "http://127.0.0.1:' + port + '", profile: test, headless: true }')
      const run = (name: string) => runLotmiOrders(spec, { files: new RunFiles(join(paths.runs, name)), paths, signal: new AbortController().signal, onEvent: (event) => { if (event.type === 'log') logs.push(event.message) } })
      expect((await run('missing')).error).toContain('请先在登录状态中登录')
      saveTestLogin(paths)
      expect((await run('expired')).error).toContain('登录状态已失效')
    } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) }
  }, 20000)

  it('imports the saved seller cookies and local storage before reading orders', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lotmi-state-')); roots.push(root)
    const paths = createPaths(root); ensureDirs(paths)
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end('<script>if (document.cookie.includes("session=valid") && localStorage.getItem("seller") === "valid") document.write(\'<span class="n2d-m2">shop</span><button>等待备货</button><div>暂无数据</div>\'); else location.href="/app/registration/signin"</script>')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const port = (server.address() as AddressInfo).port
      const origin = 'http://127.0.0.1:' + port
      writeFileSync(join(paths.profiles, 'test.json'), JSON.stringify({ cookies: [{ name: 'session', value: 'valid', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }], origins: [{ origin, localStorage: [{ name: 'seller', value: 'valid' }] }] }))
      const result = await runLotmiOrders(task('name: orders\nlotmiOrders: { baseUrl: "' + origin + '", profile: test, headless: true }'), { files: new RunFiles(join(paths.runs, 'orders')), paths, signal: new AbortController().signal })
      expect(result.status, result.error).toBe('succeeded')
      expect(result.items).toBe(0)
    } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) }
  }, 20000)

  it('keeps missing-weight rows and accepts a confirmed empty order list', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lotmi-')); roots.push(root)
    const paths = createPaths(root); ensureDirs(paths); saveTestLogin(paths)
    let empty = false
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      res.setHeader('content-type', 'text/html; charset=utf-8')
      if (url.pathname === '/app/postings/fbs') res.end('<span class="n2d-m2">shop</span><button>等待备货</button>' + (empty ? '<div>暂无数据</div>' : '<table><tr><td>order</td><td><span class="dn-c2a" role="button" onclick="location.href=\'/app/products?filter=all&search=bad\'">bad</span></td><td><span class="dn-dd4t">12 ¥</span></td></tr></table>'))
      else res.end('<table><tr><td>bad</td></tr><tr><td>bad</td></tr></table>')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const port = (server.address() as AddressInfo).port
      const spec = task('name: orders\nlotmiOrders: { baseUrl: "http://127.0.0.1:' + port + '", profile: test, headless: true }')
      empty = true
      const emptyFiles = new RunFiles(join(paths.runs, 'empty'))
      const result = await runLotmiOrders(spec, { files: emptyFiles, paths, signal: new AbortController().signal })
      expect(result.status, result.error).toBe('succeeded')
      expect(result.items).toBe(0)
      expect(emptyFiles.readItems()).toEqual([])
      empty = false
      const failedFiles = new RunFiles(join(paths.runs, 'failed-weight'))
      const failed = await runLotmiOrders(spec, { files: failedFiles, paths, signal: new AbortController().signal })
      expect(failed.status, failed.error).toBe('succeeded')
      expect(failedFiles.readItems()[0]).toMatchObject({ sku: 'bad', weight: null, status: '待核对' })
    } finally { await new Promise<void>((resolve) => server.close(() => resolve())) }
  }, 30000)
})
