import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { launchBrowser } from '../apps/server/src/browser'
import { parseSellerAmount, readProductWeight, runLotmiOrders, runOrderCost, scanOrderRows } from '../apps/server/src/lotmi-orders-runner'
import { RunFiles } from '../apps/server/src/output'
import { createPaths, ensureDirs } from '../apps/server/src/paths'
import { runPricingTask } from '../apps/server/src/pricing-runner'
import { parseTask } from '../apps/server/src/schema'
import { WorkflowLibrary } from '../apps/server/src/workflow'
import { TaskLibrary } from '../apps/server/src/tasks'
import { createApp } from '../apps/server/src/server'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function task(text: string) { const result = parseTask(text); if (!result.ok) throw new Error(result.errors.join('; ')); return result.task }
function saveTestLogin(paths: ReturnType<typeof createPaths>) {
  for (const name of ['test', 'flow']) writeFileSync(join(paths.profiles, name + '.json'), JSON.stringify({ cookies: [], origins: [] }))
}

describe('Lotmi order pricing', () => {
  it('registers the shipped workflow and all its tasks', () => {
    const paths = createPaths(process.cwd())
    const workflow = new WorkflowLibrary(paths).load('二次改价.json')
    const tasks = new TaskLibrary(paths)
    expect(workflow.nodes.map((node) => node.id)).toEqual(['orders', 'cost', 'pricing'])
    for (const node of workflow.nodes) expect(tasks.load(node.task)).toBeTruthy()
  })
  it('parses decimal-comma amounts without silently accepting malformed values', () => {
    expect(parseSellerAmount('23,75 ¥')).toBe(23.75)
    expect(parseSellerAmount('31.64 ¥')).toBe(31.64)
    expect(parseSellerAmount('1,234,56 ¥')).toBeNull()
  })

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
    writeFileSync(join(paths.tasks, 'lotmi-orders.yaml'), 'name: orders\ninputs:\n  shop: { default: "" }\nlotmiOrders:\n  baseUrl: "http://127.0.0.1:' + port + '"\n  profile: flow\n  headless: true\n  shop: "${input.shop}"')
    for (const name of ['order-cost-placeholder.yaml', 'order-pricing.yaml']) writeFileSync(join(paths.tasks, name), readFileSync(join(process.cwd(), 'tasks', name)))
    writeFileSync(join(paths.workflows, 'flow.json'), readFileSync(join(process.cwd(), 'workflows', '二次改价.json')))
    const app = await createApp(root)
    try {
      const started = app.workflows.start('flow.json', { trigger: 'manual' })
      let view = started
      const deadline = Date.now() + 25000
      while (view.status === 'running' && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100))
        view = (await app.app.inject({ method: 'GET', url: '/api/workflow-runs/' + started.id })).json()
      }
      expect(view.status, view.error ?? '').toBe('succeeded')
      const pricing = view.nodes.find((node) => node.id === 'pricing')!
      const items = app.manager.filesOf(pricing.run_id!).readItems()
      expect(items[0]).toMatchObject({ posting: 'order-1', sku: 'mz-1', weight: 250, '结算价': 23.75, '状态': '待补成本' })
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
