import { join } from 'node:path'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import type { Locator, Page } from 'playwright'
import { request } from 'playwright'
import { launchPersistentBrowserContext, recordingDir } from './browser'
import { prepareTask } from './inputs'
import { RunFiles } from './output'
import { SAFE_NAME, type Paths } from './paths'
import { isOzonSellerLoginUrl, locateOrderProduct, readShopSwitcherSettled, settleNavigation, switchShop } from './ozon-seller-runner'
import { waitOutAntibot } from './ozon-runner'
import type { RunEvent, RunResult } from './runner'
import type { Task } from './schema'
import { abortableSleep, errMsg } from './util'
import { sniffMime } from './image-sniff'
import type { SkuDatabase } from './sku-db'

type Options = { files: RunFiles; paths: Paths; signal: AbortSignal; inputs?: Record<string, string>; onEvent?: (e: RunEvent) => void; onPage?: (page: Page | null) => void; skuDb?: SkuDatabase }
export interface OrderRow { posting: string; sku: string; settle: number | null; weight: number | null; status: string; reason: string; image?: string; title?: string }
export function shouldUseOrderForSingleTest(row: OrderRow, selectedSku: string | null): boolean {
  if (selectedSku) return row.sku === selectedSku
  return Boolean(row.sku && row.image && row.settle !== null && row.weight !== null && row.weight > 0 && row.status !== '待核对')
}
type OrderLocation = { url: string; pageIndex: number; signature: string }
async function saveOrderError(files: RunFiles, page: Page, label: string): Promise<void> {
  const name = label.replace(/[^\w\u4e00-\u9fa5-]/g, '_').slice(0, 90)
  await page.screenshot({ path: files.artifactPath('screenshots', name + '.png') }).catch(() => undefined)
  try { writeFileSync(files.artifactPath('html', name + '.html'), await page.content()) } catch { /* page may have closed */ }
}
const pageSignature = (rows: OrderRow[]) => JSON.stringify(rows.map((r) => [r.posting, r.sku, r.settle]))

/** Use the page's order data only when both the posting and offer ID identify one product. */
export function orderImageFromState(script: string, posting: string, sku: string): string | null {
  const marker = '["postings"]='
  const start = script.indexOf(marker)
  if (start < 0) return null
  try {
    const state = JSON.parse(script.slice(start + marker.length).trim().replace(/;$/, '')) as { postings?: { postings?: { postingNumber?: string; products?: { offerId?: string; pictureUrl?: string }[] }[] } }
    const matches = (state.postings?.postings ?? []).filter((order) => order.postingNumber === posting).flatMap((order) => (order.products ?? []).filter((product) => product.offerId === sku))
    if (matches.length !== 1 || !matches[0].pictureUrl) return null
    const url = new URL(matches[0].pictureUrl)
    return url.protocol === 'https:' ? url.href : null
  } catch { return null }
}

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
      const skuNodes = Array.from(row.querySelectorAll('[data-widget^="fbs-table-column-orderDetails-"] [role="button"], span.dn-c2a[role="button"]'))
      const postingCell = row.querySelector('[data-widget^="fbs-table-column-postingNumber-"]') ?? cells[0]
      const posting = (postingCell?.textContent ?? '').replace(/\s+/g, ' ').trim()
      if (!skuNodes.length || !posting) return []
      const explicitPrice = row.querySelector('[data-widget^="fbs-table-column-price-"]')
      const priceCells = cells.filter((cell) => !!cell.querySelector('.dn-dd4t'))
      const price = explicitPrice?.textContent ?? (priceCells.length === 1 ? priceCells[0].querySelector('.dn-dd4t')?.textContent : '') ?? ''
      return skuNodes.map((node) => ({ posting, sku: (node.textContent ?? '').replace(/\s+/g, ' ').trim(), price: skuNodes.length === 1 ? price.replace(/\s+/g, ' ').trim() : '' }))
    })
  })
  return raw.map((row) => {
    const settle = parseSellerAmount(row.price)
    return { posting: row.posting, sku: row.sku, settle, weight: null, status: settle === null ? '待核对' : '待补成本', reason: settle === null ? '订单行的最高价格无法明确读取' : '' }
  })
}

/** Read a product's declared row weight from the order detail; it is the total for the row quantity. */
export async function readOrderWeight(page: Page, posting: string, sku: string, location: OrderLocation, signal: AbortSignal): Promise<number> {
  await page.goto(location.url, { waitUntil: 'domcontentloaded' })
  await settleNavigation(page, signal)
  await page.getByText(/^等待备货(?:\s*\d+)?$/).first().click({ timeout: 15000 })
  await settleNavigation(page, signal, 800, 5000)
  for (let index = 0; index < location.pageIndex; index++) {
    if (signal.aborted) throw new Error('__cancelled__')
    if (!(await nextOrderPage(page))) throw new Error('无法返回原订单页')
  }
  if (location.signature && pageSignature(await scanOrderRows(page)) !== location.signature) throw new Error('订单列表已变化，无法确认原订单页')
  const orders = page.locator('tr, [role="row"]').filter({ hasText: posting })
  const exact = []
  for (const row of await orders.all()) {
    const labels = await row.locator('td, [role="cell"], a, button, span').allTextContents()
    if (labels.some((text) => text.trim() === posting)) exact.push(row)
  }
  if (exact.length !== 1) throw new Error('订单号匹配不唯一或不存在')
  await exact[0].getByText(posting, { exact: true }).first().click()
  await page.getByText('订单' + posting, { exact: true }).first().waitFor({ state: 'visible', timeout: 15000 })
  const table = page.locator('table').filter({ has: page.locator('th, [role="columnheader"]').filter({ hasText: /声明重量/ }) }).filter({ hasText: sku }).last()
  await table.waitFor({ state: 'visible', timeout: 15000 })
  try {
    const headers = table.locator('th, [role="columnheader"]')
    const labels = await headers.allTextContents()
    const quantityIndex = labels.findIndex((s) => /数量/.test(s))
    const weightIndex = labels.findIndex((s) => /声明重量/.test(s) && /千克|公斤|kg/i.test(s))
    if (quantityIndex < 0 || weightIndex < 0) throw new Error('订单详情未显示数量或千克声明重量')
    const matches = []
    for (const row of await table.locator('tr, [role="row"]').all()) {
      const parts = await row.locator('td, [role="cell"], span, a, div').allTextContents()
      if (parts.some((s) => s.trim() === sku)) matches.push(row)
    }
    if (matches.length !== 1) throw new Error('订单详情商品货号不唯一或不存在')
    const cells = matches[0].locator('td, [role="cell"]')
    const quantity = Number((await cells.nth(quantityIndex).innerText()).trim())
    const kilograms = Number((await cells.nth(weightIndex).innerText()).trim().replace(',', '.'))
    const grams = kilograms * 1000 / quantity
    if (!Number.isInteger(quantity) || quantity <= 0 || !Number.isFinite(grams) || grams <= 0) throw new Error('订单商品数量或声明重量无效')
    return Math.round(grams * 1000) / 1000
  } finally {
    await page.keyboard.press('Escape').catch(() => undefined)
  }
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

export async function readProductWeight(page: Page, sku: string, baseUrl: string, onPage?: (page: Page | null) => void, _orderLocation?: string | OrderLocation, onFailure?: (page: Page) => Promise<void>, signal = new AbortController().signal, expectedShop?: string): Promise<number> {
  let productPage = page
  try {
  // The order identifies the offer; locate it by scanning the product list without searching.
  const row = await locateOrderProduct(productPage, baseUrl, sku, signal)
  if (expectedShop) {
    const shop = await readShopSwitcherSettled(productPage, '[data-widget="currentSellerInfo"] [role="menuitem"], [data-widget="currentSellerInfo"] li', '[data-widget="currentSellerInfo"] .n2d-m2, [data-onboarding-target="headerCompanyName"] .n2d-p9', signal)
    if (shop.current !== expectedShop) throw new Error('无法确认当前店铺')
  }
  if (!row) {
    await onFailure?.(productPage)
    throw new Error('商品列表未找到货号，可能已归档，需人工核对')
  }
  await dismissGuide(productPage)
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
  } catch (e) {
    await onFailure?.(productPage).catch(() => undefined)
    throw e
  } finally {
    if (productPage !== page) { await productPage.close().catch(() => undefined); onPage?.(page) }
  }
}

export async function runLotmiOrders(task: Task, opts: Options): Promise<RunResult> {
  const { files, paths, signal } = opts
  files.init()
  const spec = prepareTask(task, opts.inputs).task.lotmiOrders!
  if (spec.scope !== '单品测试' && spec.scope !== '批量巡店') throw new Error('无效的出单调价执行范围')
  const log = (level: 'info' | 'warn' | 'error', message: string) => opts.onEvent?.({ type: 'log', level, message })
  let context: Awaited<ReturnType<typeof launchPersistentBrowserContext>> | undefined
  let imageRequest: Awaited<ReturnType<typeof request.newContext>> | undefined
  const existing = files.loadKeys()
  let count = files.readItems().length, errors = 0
  try {
    if (!SAFE_NAME.test(spec.profile) || spec.profile.includes('..')) throw new Error('浏览器配置名称无效')
    const stateFile = join(paths.profiles, spec.profile + '.json')
    context = await launchPersistentBrowserContext({ userDataDir: join(paths.extProfiles, spec.profile), headless: spec.headless, proxy: spec.proxy, recordVideoDir: recordingDir(files.dir) })
    const cookies = await context.cookies(spec.baseUrl)
    if (!cookies.length && existsSync(stateFile)) {
      const state = JSON.parse(readFileSync(stateFile, 'utf8')) as { cookies: Parameters<Awaited<ReturnType<typeof launchPersistentBrowserContext>>['addCookies']>[0]; origins: { origin: string; localStorage: { name: string; value: string }[] }[] }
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
    }
    const page = context.pages()[0] ?? await context.newPage()
    opts.onPage?.(page)
    const onAbort = () => void context?.close().catch(() => undefined)
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      const orderPath = new URL(spec.baseUrl).hostname === 'seller.lotmi-market.com' ? '/app/postings/crossborder/fbs' : '/app/postings/fbs'
      await page.goto(new URL(orderPath, spec.baseUrl).href, { waitUntil: 'domcontentloaded' })
      await settleNavigation(page, signal)
      const deadline = Date.now() + spec.loginTimeout
      await waitOutAntibot(page, log, spec.loginTimeout, signal)
      const shopName = '[data-widget="currentSellerInfo"] .n2d-m2, [data-onboarding-target="headerCompanyName"] .n2d-p9', shopItem = '[data-widget="currentSellerInfo"] [role="menuitem"], [data-widget="currentSellerInfo"] li'
      await page.waitForFunction(() => /\/auth\/|\/registration\/signin|ozon\.ru\/login/i.test(location.href) || !!document.querySelector('[data-onboarding-target="headerCompanyName"] .n2d-p9, .n2d-m2'), undefined, { timeout: 15000 }).catch(() => undefined)
      let shop = await readShopSwitcherSettled(page, shopItem, shopName, signal)
      if (!shop.current && isOzonSellerLoginUrl(page.url())) {
        log('warn', 'Lotmi 登录状态已失效，请在实时画面登录，登录状态会自动保存')
        while (isOzonSellerLoginUrl(page.url())) {
          if (Date.now() > deadline) throw new Error('Lotmi 登录等待超时')
          await abortableSleep(2000, signal)
        }
        await settleNavigation(page, signal)
        shop = await readShopSwitcherSettled(page, shopItem, shopName, signal)
      }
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
          const rows = document.querySelectorAll('[data-widget^="fbs-table-column-orderDetails-"] [role="button"], span.dn-c2a[role="button"]')
          const empty = /暂无数据|没有订单|无订单|没有找到/.test(document.body?.innerText ?? '')
          return rows.length > 0 || empty
        }, undefined, { timeout: 15000 })
        const rows = await scanOrderRows(page)
        if (!rows.length) {
          if (await page.getByText(/暂无数据|没有订单|无订单|没有找到/).first().isVisible().catch(() => false)) break
          throw new Error('未能读取等待备货列表，请检查页面或登录状态')
        }
        await settleNavigation(page, signal, 800, 5000)
        for (const row of rows) {
          const stage = opts.skuDb?.stage(row.sku, currentShop, 'order')
          if (stage === 'done' || stage === 'pending') {
            row.status = '待核对'
            row.reason = stage === 'done' ? '已完成出单改价' : '上次出单改价待核对'
            log('info', `${row.sku} ${row.reason}，跳过图片和核价`)
            continue
          }
          const orderRows = page.locator('tr, [role="row"]').filter({ hasText: row.posting })
          let imageUrl = ''
          let imageElement: Locator | undefined
          const scripts = await page.locator('script').allTextContents()
          const orderState = scripts.find((script) => script.includes('["postings"]=') && script.includes('pictureUrl'))
          if (orderState) imageUrl = orderImageFromState(orderState, row.posting, row.sku) ?? ''
          for (const orderRow of await orderRows.all()) {
            const skuNodes = orderRow.locator('[data-widget^="fbs-table-column-orderDetails-"] [role="button"], span.dn-c2a[role="button"]')
            let sku = null
            for (const node of await skuNodes.all()) if ((await node.textContent())?.trim() === row.sku) { sku = node; break }
            if (!sku) continue
            const product = sku.locator('xpath=ancestor::td[1]')
            if (!(await product.count())) continue
            if (await product.locator('[role="button"]').count() !== 1) continue
            const image = product.locator('img').first()
            if (!(await image.count())) continue
            imageElement = image
            if (imageUrl) break
            const before = await page.locator('[role="tooltip"] img, [class*="popover"] img, [class*="tooltip"] img').count()
            await image.hover({ timeout: 2000 }).catch(() => undefined)
            const preview = page.locator('[role="tooltip"] img, [class*="popover"] img, [class*="tooltip"] img').last()
            const after = await page.locator('[role="tooltip"] img, [class*="popover"] img, [class*="tooltip"] img').count()
            imageUrl = (after > before && await preview.isVisible().catch(() => false) ? await preview.getAttribute('src').catch(() => null) : null) || (await image.getAttribute('srcset').catch(() => null))?.split(',').at(-1)?.trim().split(/\s+/)[0] || await image.getAttribute('src').catch(() => null) || ''
            row.title = (await product.textContent().catch(() => ''))?.trim().slice(0, 200) || row.sku
            break
          }
          if (!imageUrl) log('warn', row.sku + ' 订单行未找到可用图片地址')
          if (imageUrl) {
            try {
              if (spec.imageProxy && !imageRequest) imageRequest = await request.newContext({ proxy: { server: spec.imageProxy } })
              const response = await (imageRequest ?? context.request).get(new URL(imageUrl, page.url()).href, { timeout: 10000 })
              const bytes = await response.body()
              const mime = sniffMime(bytes)
              if (!response.ok() || !mime || bytes.length > 10 * 1024 * 1024) throw new Error('图片格式无效')
              const suffix = mime === 'image/png' ? '.png' : mime === 'image/webp' ? '.webp' : '.jpg'
              const path = files.artifactPath('downloads', 'order-' + (all.length + rows.indexOf(row) + 1) + suffix)
              writeFileSync(path, bytes)
              row.image = path
            } catch (e) {
              log('warn', row.sku + ' 图片下载失败，尝试读取页面图片：' + errMsg(e).split('\n')[0])
              if (imageElement) {
                try {
                  const bytes = await imageElement.screenshot({ timeout: 5000 })
                  const path = files.artifactPath('downloads', 'order-' + (all.length + rows.indexOf(row) + 1) + '.png')
                  writeFileSync(path, bytes); row.image = path
                } catch { /* Leave the order for manual checking. */ }
              }
            }
          }
          if (!row.image) {
            await saveOrderError(files, page, 'image-error-' + row.posting + '-' + row.sku)
            row.status = '待核对'; row.reason = [row.reason, '无法获取商品图片'].filter(Boolean).join('；')
          }
        }
        const signature = pageSignature(rows)
        if (seenPages.has(signature)) throw new Error('订单翻页没有前进，已停止以避免重复')
        seenPages.add(signature); all.push(...rows.map((row) => ({ ...row, location: { url: startUrl, pageIndex: index, signature } })))
        if (!(await nextOrderPage(page))) break
        if (index + 1 === spec.maxPages) throw new Error('订单页数超过上限，未读取完整列表')
      }
      const weights = new Map<string, { weight: number | null; error: string }>()
      const occurrences = new Map<string, number>()
      let selectedSku: string | null = null
      const getWeight = async (row: typeof all[number]) => {
        if (!weights.has(row.sku)) {
          try { weights.set(row.sku, { weight: await readOrderWeight(page, row.posting, row.sku, row.location, signal), error: '' }) }
          catch (e) { if (signal.aborted) throw e; const error = errMsg(e).split('\n')[0]; log('warn', row.sku + '：' + error); await saveOrderError(files, page, 'weight-error-' + row.sku); weights.set(row.sku, { weight: null, error }) }
        }
        return weights.get(row.sku)!
      }
      if (spec.scope === '单品测试') {
        for (const row of all) {
          if (signal.aborted) throw new Error('__cancelled__')
          if (row.status === '待核对') continue
          if (!row.image || row.settle === null) continue
          const detail = await getWeight(row)
          if (shouldUseOrderForSingleTest({ ...row, weight: detail.weight, status: detail.error ? '待核对' : row.status }, null)) { selectedSku = row.sku; break }
        }
        if (!selectedSku) throw new Error('没有找到尚未完成出单改价且图片、价格和重量均可读取的待备货商品')
        log('info', '单品测试：选中货号 ' + selectedSku + '，仅处理该货号的订单')
      }
      for (const row of all) {
        if (signal.aborted) throw new Error('__cancelled__')
        if (row.reason === '已完成出单改价' || row.reason === '上次出单改价待核对') continue
        if (spec.scope === '单品测试' && selectedSku && !shouldUseOrderForSingleTest(row, selectedSku)) continue
        const identity = JSON.stringify([currentShop, row.posting, row.sku])
        const occurrence = (occurrences.get(identity) ?? 0) + 1
        occurrences.set(identity, occurrence)
        const rowKey = identity + ':' + occurrence
        if (existing.has(rowKey)) continue
        const detail = await getWeight(row)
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
    const current = context?.pages().find((page) => !page.isClosed())
    if (!signal.aborted && current) await saveOrderError(files, current, 'order-run-error')
    if (!signal.aborted) log('error', message)
    files.finalizeCsv()
    return { status: signal.aborted ? 'cancelled' : 'failed', items: count, pages: 0, errors: errors + 1, error: message }
  } finally {
    opts.onPage?.(null)
    await imageRequest?.dispose().catch(() => undefined)
    await context?.close().catch(() => undefined)
  }
}

export async function runOrderCost(task: Task, opts: Options): Promise<RunResult> {
  opts.files.init()
  const spec = prepareTask(task, opts.inputs).task.orderCost!
  const source = spec.source
  if (!SAFE_NAME.test(source)) throw new Error('无效的上游运行 ID')
  const upstream = new RunFiles(join(opts.paths.runs, source))
  if (!existsSync(upstream.csvPath) && !existsSync(upstream.itemsPath)) throw new Error('找不到上游订单结果')
  const existing = opts.files.loadKeys()
  const input = upstream.readItems()
  if (spec.prepared && spec.match) {
    if (!SAFE_NAME.test(spec.prepared) || !SAFE_NAME.test(spec.match)) throw new Error('无效的成本运行 ID')
    const prepared = new RunFiles(join(opts.paths.runs, spec.prepared)).readItems()
    const matched = new RunFiles(join(opts.paths.runs, spec.match)).readItems()
    if ((!existsSync(join(opts.paths.runs, spec.prepared)) || !existsSync(join(opts.paths.runs, spec.match)))) throw new Error('找不到上游成本运行')
    const bySku = new Map(prepared.map((r) => [JSON.stringify([r.shop, r.sku]), r]))
    const results = new Map(matched.map((r) => [String(r._key), r]))
    let count = opts.files.readItems().length
    for (const [index, row] of input.entries()) {
      const key = String(row._key ?? index)
      if (existing.has(key)) continue
      const search = bySku.get(JSON.stringify([row.shop, row.sku]))
      const result = search && results.get(String(search.sheet) + '!' + String(search.row))
      const valid = result?.状态 === '已核算' && Number(result.成本价) > 0
      const existingReasons = String(row.reason ?? '').split('；').filter(Boolean)
      const unresolved = valid ? existingReasons.filter((reason) => reason !== '无法获取商品图片') : [...existingReasons, String(result?.提示 || result?.状态 || '商品图片或成本未核定')]
      const status = unresolved.length || row.weight == null || row.settle == null ? '待核对' : valid ? '待补成本' : '待核对'
      opts.files.appendItem({ ...row, _key: key, cost: valid ? Number(result!.成本价) : null, status, reason: unresolved.join('；'), costDetails: result?.同款商品明细 ?? '', costSearchUrl: result?.搜索链接 ?? '' })
      count++
    }
    opts.files.finalizeCsv()
    return { status: 'succeeded', items: count, pages: 0, errors: 0 }
  }
  let count = opts.files.readItems().length
  const seen = new Set<string>()
  for (const [index, row] of input.entries()) {
    if (opts.signal.aborted) return { status: 'cancelled', items: count, pages: 0, errors: 0 }
    const key = String(row._key ?? index)
    if (existing.has(key)) continue
    if (!spec.prepare) { opts.files.appendItem({ ...row, _key: key, cost: null }); count++; continue }
    const sku = String(row.sku ?? '')
    const identity = JSON.stringify([row.shop, sku])
    if (!sku || seen.has(identity) || !row.image || !existsSync(String(row.image))) continue
    seen.add(identity)
    opts.files.appendItem({ shop: row.shop, sku, sheet: '订单商品', row: index + 1, name: String(row.title || sku), cost: '', image: row.image, rotation: 0, _key: key }); count++
  }
  opts.files.finalizeCsv()
  return { status: 'succeeded', items: count, pages: 0, errors: 0 }
}
