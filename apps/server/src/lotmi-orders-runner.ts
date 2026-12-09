import { join } from 'node:path'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import type { Page } from 'playwright'
import { launchPersistentBrowserContext, recordingDir } from './browser'
import { prepareTask } from './inputs'
import { RunFiles } from './output'
import { SAFE_NAME, type Paths } from './paths'
import { isOzonSellerLoginUrl, readShopSwitcherSettled, settleNavigation, switchShop } from './ozon-seller-runner'
import { waitOutAntibot } from './ozon-runner'
import type { RunEvent, RunResult } from './runner'
import type { Task } from './schema'
import { abortableSleep, errMsg } from './util'

type Options = { files: RunFiles; paths: Paths; signal: AbortSignal; inputs?: Record<string, string>; onEvent?: (e: RunEvent) => void; onPage?: (page: Page | null) => void }
export interface OrderRow { posting: string; sku: string; settle: number | null; weight: number | null; status: string; reason: string }
type OrderLocation = { url: string; pageIndex: number; signature: string }
const pageSignature = (rows: OrderRow[]) => JSON.stringify(rows.map((r) => [r.posting, r.sku, r.settle]))

async function nextOrderPage(page: Page): Promise<boolean> {
  const next = page.locator('[aria-label="Следующая страница"], button[data-widget="pagination-next"], button[aria-label="下一页"]').first()
  if (!(await next.count()) || !(await next.isVisible()) || !(await next.isEnabled()) || await next.getAttribute('aria-disabled') === 'true') return false
  const before = await page.locator('tr, [role="row"]').allTextContents()
  await next.click()
  await page.waitForFunction((previous) => JSON.stringify(Array.from(document.querySelectorAll('tr, [role="row"]')).map((row) => row.textContent ?? '')) !== previous, JSON.stringify(before), { timeout: 15000 })
  return true
}

/** Prices in the seller console use a comma as decimal separator. */
export function parseSellerAmount(text: string): number | null {
  const value = text.replace(/[\s\u00a0\u202f¥￥]/g, '')
  if (!/^\d+(?:[.,]\d{1,2})?$/.test(value)) return null
  const amount = Number(value.replace(',', '.'))
  return Number.isFinite(amount) && amount > 0 ? amount : null
}

export async function scanOrderRows(page: Page): Promise<OrderRow[]> {
  const raw = await page.evaluate(() => {
    return Array.from(document.querySelectorAll('tr, [role="row"]')).flatMap((row) => {
      const cells = Array.from(row.querySelectorAll('td, [role="cell"]'))
      const skuNodes = Array.from(row.querySelectorAll('span.dn-c2a[role="button"]'))
      const postingCell = row.querySelector('[data-widget^="fbs-table-column-postingNumber-"]') ?? cells[0]
      const posting = (postingCell?.textContent ?? '').replace(/\s+/g, ' ').trim()
      if (!skuNodes.length || !posting) return []
      const priceCells = cells.filter((cell) => !!cell.querySelector('.dn-dd4t'))
      return skuNodes.map((node) => ({ posting, sku: (node.textContent ?? '').replace(/\s+/g, ' ').trim(), price: skuNodes.length === 1 && priceCells.length === 1 ? (priceCells[0].querySelector('.dn-dd4t')?.textContent ?? '').replace(/\s+/g, ' ').trim() : '' }))
    })
  })
  return raw.map((row) => {
    const settle = parseSellerAmount(row.price)
    return { posting: row.posting, sku: row.sku, settle, weight: null, status: settle === null ? '待核对' : '待补成本', reason: settle === null ? '订单行的最高价格无法明确读取' : '' }
  })
}

async function dismissGuide(page: Page): Promise<void> {
  const button = page.getByRole('button', { name: /^(明白了|知道了|关闭)$/ }).first()
  if (await button.isVisible().catch(() => false)) await button.click({ timeout: 2000 }).catch(() => undefined)
  const dialog = page.getByRole('dialog').first()
  if (await dialog.isVisible().catch(() => false)) {
    const close = dialog.getByRole('button', { name: /关闭|close/i }).first()
    if (await close.isVisible().catch(() => false)) await close.click({ timeout: 2000 }).catch(() => undefined)
    else {
      await page.keyboard.press('Escape').catch(() => undefined)
      if (await dialog.isVisible().catch(() => false)) await page.mouse.click(5, 5).catch(() => undefined)
    }
  }
}

export async function readProductWeight(page: Page, sku: string, baseUrl: string, onPage?: (page: Page | null) => void, orderLocation?: string | OrderLocation, onFailure?: (page: Page) => Promise<void>): Promise<number> {
  let productPage = page
  try {
  if (orderLocation) {
    const location = typeof orderLocation === 'string' ? { url: orderLocation, pageIndex: 0, signature: '' } : orderLocation
    await page.goto(location.url, { waitUntil: 'domcontentloaded' })
    const waiting = page.getByText(/^等待备货(?:\s*\d+)?$/).first()
    await waiting.waitFor({ state: 'visible', timeout: 15000 }).catch(() => { throw new Error('返回订单页后未找到等待备货标签') })
    await waiting.click()
    const candidates = page.locator('span.dn-c2a[role="button"]')
    await candidates.first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => { throw new Error('返回订单页后未找到货号') })
    for (let index = 0; index < location.pageIndex; index++) {
      if (!(await nextOrderPage(page))) throw new Error('无法返回原订单页')
    }
    if (location.signature && pageSignature(await scanOrderRows(page)) !== location.signature) throw new Error('订单列表已变化，无法确认原订单页')
    let item = null
    for (const candidate of await candidates.all()) {
      if ((await candidate.textContent())?.trim() === sku) { item = candidate; break }
    }
    if (!item) throw new Error('订单页面未找到该货号')
    const opened = page.waitForEvent('popup', { timeout: 2500 }).catch(() => null)
    await item.click()
    productPage = (await opened) ?? page
    if (productPage !== page) onPage?.(productPage)
    try {
      await productPage.waitForURL((url) => /^\/app\/products\/?$/.test(url.pathname) && url.searchParams.get('search') === sku, { timeout: 15000 })
    } catch {
      const url = new URL('/app/products', baseUrl)
      url.searchParams.set('filter', 'all'); url.searchParams.set('search', sku)
      await productPage.goto(url.href, { waitUntil: 'domcontentloaded' })
    }
  } else {
    const url = new URL('/app/products', baseUrl)
    url.searchParams.set('filter', 'all'); url.searchParams.set('search', sku)
    await page.goto(url.href, { waitUntil: 'domcontentloaded' })
  }
  await dismissGuide(productPage)
  const rows = productPage.locator('tr, [role="row"]').filter({ hasText: sku })
  await rows.first().waitFor({ state: 'visible', timeout: 15000 }).catch(async () => { await onFailure?.(productPage); throw new Error('商品列表未显示匹配货号：' + productPage.url()) })
  const matches = []
  for (const row of await rows.all()) {
    const exact = await row.evaluate((el, value) => Array.from(el.querySelectorAll('td, [role="cell"], span, a')).some((n) => (n.textContent ?? '').trim() === value), sku)
    if (exact) matches.push(row)
  }
  if (matches.length !== 1) throw new Error('商品列表中货号匹配不唯一或不存在')
  const row = matches[0]
  const pencil = row.locator('button[title="编辑商品"]').first()
  const explicitEdit = row.locator('[aria-label*="编辑"], [title*="编辑"], a[href*="edit"]').first()
  const edit = await pencil.count() ? pencil : await explicitEdit.count() ? explicitEdit : row.locator('.c9r135-a0').first()
  if (!(await edit.count())) throw new Error('找不到对应商品的编辑入口')
  await productPage.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => undefined)
  const popup = productPage.context().waitForEvent('page', { timeout: 15000 }).catch(() => null)
  const navigation = productPage.waitForURL((url) => /\/edit(?:\/|$)/i.test(url.pathname), { timeout: 15000 }).then(() => productPage).catch(() => null)
  await edit.click()
  let target = (await Promise.race([popup, navigation])) ?? productPage
  if (target === productPage) {
    const menuEdit = productPage.locator('[role="menu"], [role="menuitem"], [class*="dropdown"], [class*="popover"]').getByText(/^(编辑商品|修改商品|编辑)$/).last()
    if (await menuEdit.isVisible().catch(() => false)) {
      const menuPopup = productPage.waitForEvent('popup', { timeout: 2500 }).catch(() => null)
      await menuEdit.click()
      target = (await menuPopup) ?? productPage
    }
  }
  if (target !== productPage) onPage?.(target)
  try {
    await target.waitForLoadState('domcontentloaded').catch(() => undefined)
    await dismissGuide(target)
    const label = target.locator('label').filter({ hasText: /含包装重量\s*[，,]?\s*克/ }).first()
    try { await label.waitFor({ state: 'visible', timeout: 15000 }) }
    catch { await onFailure?.(target); throw new Error('商品编辑页未显示含包装重量字段：' + target.url()) }
    await dismissGuide(target)
    const id = await label.getAttribute('for')
    if (!id) throw new Error('包装重量标签缺少输入框关联')
    const input = label.locator('..').locator('input').first()
    await input.waitFor({ state: 'attached', timeout: 10000 })
    await target.waitForTimeout(1000)
    await dismissGuide(target)
    const value = await input.inputValue()
    const weight = Number(value.replace(/\s/g, '').replace(',', '.'))
    if (!value.trim() || !Number.isFinite(weight) || weight <= 0) { await onFailure?.(target); throw new Error('含包装重量为空或无效') }
    return weight
  } finally {
    if (target !== productPage) { await target.close().catch(() => undefined); onPage?.(productPage) }
  }
  } finally {
    if (productPage !== page) { await productPage.close().catch(() => undefined); onPage?.(page) }
  }
}

export async function runLotmiOrders(task: Task, opts: Options): Promise<RunResult> {
  const { files, paths, signal } = opts
  files.init()
  const spec = prepareTask(task, opts.inputs).task.lotmiOrders!
  const log = (level: 'info' | 'warn' | 'error', message: string) => opts.onEvent?.({ type: 'log', level, message })
  let context: Awaited<ReturnType<typeof launchPersistentBrowserContext>> | undefined
  const existing = files.loadKeys()
  let count = files.readItems().length, errors = 0
  try {
    if (!SAFE_NAME.test(spec.profile) || spec.profile.includes('..')) throw new Error('浏览器配置名称无效')
    const stateFile = join(paths.profiles, spec.profile + '.json')
    if (!existsSync(stateFile)) throw new Error('请先在登录状态中登录 Lotmi 卖家后台并保存登录态')
    const state = JSON.parse(readFileSync(stateFile, 'utf8')) as { cookies: Parameters<Awaited<ReturnType<typeof launchPersistentBrowserContext>>['addCookies']>[0]; origins: { origin: string; localStorage: { name: string; value: string }[] }[] }
    context = await launchPersistentBrowserContext({ userDataDir: join(paths.extProfiles, spec.profile), headless: spec.headless, proxy: spec.proxy, recordVideoDir: recordingDir(files.dir) })
    await context.clearCookies({ domain: /(^|\.)lotmi-market\.com$/ })
    await context.addCookies(state.cookies)
    await context.addInitScript((origins) => {
      if (sessionStorage.getItem('__webspider_login_imported')) return
      const saved = origins.find((entry) => entry.origin === location.origin)
      if (saved) {
        localStorage.clear()
        for (const item of saved.localStorage) localStorage.setItem(item.name, item.value)
      }
      sessionStorage.setItem('__webspider_login_imported', '1')
    }, state.origins)
    const page = context.pages()[0] ?? await context.newPage()
    opts.onPage?.(page)
    const onAbort = () => void context?.close().catch(() => undefined)
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      await page.goto(new URL('/app/postings/fbs', spec.baseUrl).href, { waitUntil: 'domcontentloaded' })
      await settleNavigation(page, signal)
      const deadline = Date.now() + spec.loginTimeout
      await waitOutAntibot(page, log, spec.loginTimeout, signal)
      const shopName = '[data-widget="currentSellerInfo"] .n2d-m2, [data-onboarding-target="headerCompanyName"] .n2d-p9', shopItem = '[data-widget="currentSellerInfo"] [role="menuitem"], [data-widget="currentSellerInfo"] li'
      await page.waitForFunction(() => /\/auth\/|\/registration\/signin|ozon\.ru\/login/i.test(location.href) || !!document.querySelector('[data-onboarding-target="headerCompanyName"] .n2d-p9, .n2d-m2'), undefined, { timeout: 15000 }).catch(() => undefined)
      let shop = await readShopSwitcherSettled(page, shopItem, shopName, signal)
      if (!shop.current && isOzonSellerLoginUrl(page.url())) throw new Error('Lotmi 登录状态已失效，请在登录状态中重新登录并保存，然后重新运行节点')
      if (spec.shop && shop.current !== spec.shop) {
        await switchShop(page, spec.shop, { shopName, shopItem } as Parameters<typeof switchShop>[2], signal)
        const selected = await readShopSwitcherSettled(page, shopItem, shopName, signal)
        if (selected.current !== spec.shop) throw new Error('无法确认已切换到指定店铺')
      }
      const currentShop = (await readShopSwitcherSettled(page, shopItem, shopName, signal)).current
      if (!currentShop) {
        await page.screenshot({ path: files.artifactPath('screenshots', 'shop-unavailable.png') }).catch(() => undefined)
        try { writeFileSync(files.artifactPath('html', 'shop-unavailable.html'), await page.content()) } catch { /* best effort */ }
        let location = '未知页面'
        try { const url = new URL(page.url()); location = url.origin + url.pathname } catch { /* page may be closing */ }
        throw new Error('无法读取当前店铺，请检查登录状态和页面。当前地址：' + location)
      }
      const waiting = page.getByText(/^等待备货(?:\s*\d+)?$/).first()
      await waiting.waitFor({ state: 'visible', timeout: 15000 })
      await waiting.click()
      const startUrl = page.url()
      const all: (OrderRow & { location: OrderLocation })[] = []
      const seenPages = new Set<string>()
      for (let index = 0; index < spec.maxPages; index++) {
        if (signal.aborted) throw new Error('__cancelled__')
        await page.waitForFunction(() => {
          const rows = document.querySelectorAll('span.dn-c2a[role="button"]')
          const empty = /暂无数据|没有订单|无订单|没有找到/.test(document.body?.innerText ?? '')
          return rows.length > 0 || empty
        }, undefined, { timeout: 15000 })
        const rows = await scanOrderRows(page)
        if (!rows.length) {
          if (await page.getByText(/暂无数据|没有订单|无订单|没有找到/).first().isVisible().catch(() => false)) break
          throw new Error('未能读取等待备货列表，请检查页面或登录状态')
        }
        const signature = pageSignature(rows)
        if (seenPages.has(signature)) throw new Error('订单翻页没有前进，已停止以避免重复')
        seenPages.add(signature); all.push(...rows.map((row) => ({ ...row, location: { url: startUrl, pageIndex: index, signature } })))
        if (!(await nextOrderPage(page))) break
        if (index + 1 === spec.maxPages) throw new Error('订单页数超过上限，未读取完整列表')
      }
      const weights = new Map<string, { weight: number | null; error: string }>()
      const occurrences = new Map<string, number>()
      for (const row of all) {
        if (signal.aborted) throw new Error('__cancelled__')
        const identity = JSON.stringify([currentShop, row.posting, row.sku])
        const occurrence = (occurrences.get(identity) ?? 0) + 1
        occurrences.set(identity, occurrence)
        const rowKey = identity + ':' + occurrence
        if (existing.has(rowKey)) continue
        if (!weights.has(row.sku)) {
          try { weights.set(row.sku, { weight: await readProductWeight(page, row.sku, spec.baseUrl, opts.onPage, row.location, async (p) => { await p.screenshot({ path: files.artifactPath('screenshots', 'product-error.png') }).catch(() => undefined); try { writeFileSync(files.artifactPath('html', 'product-error.html'), await p.content()) } catch { /* best effort */ } }), error: '' }) }
          catch (e) { if (signal.aborted) throw e; await page.screenshot({ path: files.artifactPath('screenshots', 'weight-error.png') }).catch(() => undefined); weights.set(row.sku, { weight: null, error: errMsg(e).split('\n')[0] }) }
        }
        const detail = weights.get(row.sku)!
        row.weight = detail.weight
        if (detail.error) { row.status = '待核对'; row.reason = [row.reason, detail.error].filter(Boolean).join('；'); errors++ }
        const { location: _location, ...item } = row
        files.appendItem({ ...item, shop: currentShop, cost: null, _key: rowKey, _scrapedAt: new Date().toISOString() })
        count++
        opts.onEvent?.({ type: 'progress', items: count, pages: seenPages.size, errors })
      }
    } finally { signal.removeEventListener('abort', onAbort) }
    files.finalizeCsv()
    return { status: 'succeeded', items: count, pages: 1, errors }
  } catch (e) {
    const message = errMsg(e).split('\n')[0]
    if (!signal.aborted) log('error', message)
    files.finalizeCsv()
    return { status: signal.aborted ? 'cancelled' : 'failed', items: count, pages: 0, errors: errors + 1, error: message }
  } finally {
    opts.onPage?.(null)
    await context?.close().catch(() => undefined)
  }
}

export async function runOrderCost(task: Task, opts: Options): Promise<RunResult> {
  opts.files.init()
  const source = prepareTask(task, opts.inputs).task.orderCost!.source
  if (!SAFE_NAME.test(source)) throw new Error('无效的上游运行 ID')
  const upstream = new RunFiles(join(opts.paths.runs, source))
  if (!existsSync(upstream.csvPath) && !existsSync(upstream.itemsPath)) throw new Error('找不到上游订单结果')
  const existing = opts.files.loadKeys()
  let count = opts.files.readItems().length
  for (const [index, row] of upstream.readItems().entries()) {
    if (opts.signal.aborted) return { status: 'cancelled', items: count, pages: 0, errors: 0 }
    const key = String(row._key ?? index)
    if (existing.has(key)) continue
    opts.files.appendItem({ ...row, _key: key, cost: null }); count++
  }
  opts.files.finalizeCsv()
  return { status: 'succeeded', items: count, pages: 0, errors: 0 }
}
