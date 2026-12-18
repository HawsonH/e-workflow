/**
 * The "首次上架商品竞价改价" workflow: log into seller.ozon.ru, read the shop name, scan the product
 * list for rows that are 在售 and whose price index is 不利 or 无数值, open each one's price-management
 * detail page, compute a new 最高价格/促销活动限制 pair (see ozon-seller-calc.ts) and write it back,
 * either after a person approves it (borrowing ozon-runner.ts's review.json mechanism) or right away.
 * After clicking save, both fields are re-read; a mismatch is reported as "写入未生效" and skips the
 * ledger instead of being counted as a success.
 *
 * None of the selectors below have been checked against a real logged-in session; they are built from
 * the markup fragments the user pasted (data-cell-name, data-widget ids, and the visible Russian button
 * text) rather than the hashed class names, since those are the parts least likely to change. This task's
 * own persistent browser profile (`ext-profiles/<profile>`) needs its own seller.ozon.ru login — it does
 * NOT share the storageState saved by the console's "打开站点登录" session feature, which is a different
 * profile location used by ordinary (non-extension) runs. A first real run should be watched by a person
 * (the live view is interactive for this task kind) and `selectors` overridden if something does not match.
 */
import { existsSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { BrowserContext, Page } from 'playwright'
import { launchPersistentBrowserContext, recordingDir, resolveExtensionBrowser } from './browser'
import { prepareTask } from './inputs'
import { ledgerOriginalFor, readSellerShops, recordLedger, writeSellerShops } from './ozon-seller-store'
import { parseMoney, planPrice } from './ozon-seller-calc'
import { readReview, writeReview, waitOutAntibot, type ReviewState } from './ozon-runner'
import { RunFiles } from './output'
import { fromRoot, SAFE_NAME, type Paths } from './paths'
import type { RunEvent, RunResult } from './runner'
import type { OzonSellerSpec, Task } from './schema'
import { abortableSleep, errMsg } from './util'
import type { SkuDatabase } from './sku-db'

export interface OzonSellerRunOptions {
  files: RunFiles
  paths: Paths
  signal: AbortSignal
  inputs?: Record<string, string>
  onEvent?: (e: RunEvent) => void
  onPage?: (page: Page | null) => void
  skuDb?: SkuDatabase
}

const firstLine = (s: string) => s.split('\n')[0]

/** True when `u` looks like seller.ozon.ru's own login/auth flow rather than the product list. Covers
 *  the `/auth/...` host redirect, the generic `ozon.ru/login` path, and the real
 *  `/app/registration/signin?redirect=...` page observed on a live, logged-out profile. */
export function isOzonSellerLoginUrl(u: string): boolean {
  return /\/auth\//i.test(u) || /ozon\.ru\/login/i.test(u) || /\/registration\/signin/i.test(u)
}

/** Saves a screenshot and the current HTML into this run's `screenshots`/`html` artifacts so a failure
 *  (missing selector, unreadable detail page, a save that did not stick) leaves something a person can
 *  diff against the real page instead of just a one-line log message. Best-effort: a page that is mid
 *  navigation or already closed should not turn a real failure into a crash while reporting it. */
async function saveFailureEvidence(files: RunFiles, page: Page, label: string): Promise<void> {
  const safeLabel = label.replace(/[^\w\u4e00-\u9fa5-]+/g, '_').slice(0, 60) || 'evidence'
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const name = `${stamp}-${safeLabel}`
  await page.screenshot({ path: files.artifactPath('screenshots', `${name}.png`), timeout: 5000 }).catch(() => undefined)
  try {
    const html = await page.content()
    writeFileSync(files.artifactPath('html', `${name}.html`), html)
  } catch {
    // page already navigated away or closed; the screenshot above is still useful on its own
  }
}

/** One row read off the product list table, before a rule decides whether it is a candidate. */
interface ListRow {
  sku: string
  title: string | null
  url: string | null
  status: string | null
  priceIndexLabel: '有利' | '中等' | '不利' | '无数值' | null
  priceManageUrl: string | null
}

/** Reads every `listRow` row currently in the DOM, matching columns by their `data-cell-name` header
 *  rather than a fixed index, since Ozon can reorder or hide columns per seller. */
async function scanListPage(page: Page, rowSelector: string): Promise<ListRow[]> {
  if (new URL(page.url()).hostname === 'seller.lotmi-market.com') {
    // Snapshot all rows in one browser task; reactive updates cannot mix different rows.
    const source = '(function(){' +
      'const sh=document.querySelector(\u0022th[data-cell-name=th-status]\u0022),ph=document.querySelector(\u0022th[data-cell-name=th-sellerPrice]\u0022);' +
      'if(!sh||!ph)throw Error(\u0022未找到商品状态或价格指数列\u0022);' +
      'const col=e=>Array.from(e.parentElement.children).indexOf(e),sc=col(sh),pc=col(ph),out=[];' +
      'for(const r of document.querySelectorAll(' + JSON.stringify(rowSelector) + ')){' +
      'const c=r.querySelectorAll(\u0022td,th\u0022),status=c[sc]?.textContent?.trim()||null,link=r.querySelector(\u0022a[href*=\\\u0022/product/\\\u0022]\u0022);' +
      'if(!link){if(/в продаже|在售/i.test(status||\u0022\u0022))throw Error(\u0022在售商品缺少 SKU 链接\u0022);continue;}' +
      'const href=link.getAttribute(\u0022href\u0022),sku=/(?:-|\\/)(\\d+)\\/?(?:\\?.*)?$/.exec(href||\u0022\u0022)?.[1];if(!sku)throw Error(\u0022商品链接缺少 SKU\u0022);' +
      'const t=c[pc]?.textContent||\u0022\u0022,label=/不利/.test(t)?\u0022不利\u0022:/中等/.test(t)?\u0022中等\u0022:/有利/.test(t)?\u0022有利\u0022:/没有指数|无数值/.test(t)?\u0022无数值\u0022:null;' +
      'const a=c[pc]?.querySelector(\u0022a[href]\u0022);out.push({sku,title:link.textContent?.trim()||null,url:new URL(href,location.href).href,status,priceIndexLabel:label,priceManageUrl:a?new URL(a.getAttribute(\u0022href\u0022),location.href).href:null});}return out})()'
    return await page.evaluate(source) as ListRow[]
  }
  // Do not inject a callback into the seller page. On this Windows/tsx setup callback serialization
  // can be rewritten before Playwright sends it, breaking the remote page with `__name`/syntax errors.
  // Locator reads keep all extraction in Playwright's protocol instead.
  const statusHeader = page.locator('th[data-cell-name="th-status"]').first()
  const priceHeader = page.locator('th[data-cell-name="th-sellerPrice"]').first()
  // A missing header also has zero preceding siblings. Keep that absence explicit, so a
  // changed table can never make the first column look like status or price index.
  const statusCol = (await statusHeader.count()) > 0 ? await statusHeader.locator('xpath=preceding-sibling::*').count() : -1
  const priceCol = (await priceHeader.count()) > 0 ? await priceHeader.locator('xpath=preceding-sibling::*').count() : -1

  const rows = page.locator(rowSelector)
  if (statusCol < 0 || priceCol < 0) throw new Error('未找到商品状态或价格指数列')
  const out: ListRow[] = []
  for (let i = 0, n = await rows.count(); i < n; i++) {
    const row = rows.nth(i)
    const link = row.locator('a[href*="/product/"]').first()
    if (!(await link.count())) {
      const status = (await row.locator('td, th').nth(statusCol).textContent().catch(() => '')) ?? ''
      if (/в продаже|在售/i.test(status)) throw new Error('在售商品缺少 SKU 链接，无法完整扫描')
      continue
    }
    const href = await link.getAttribute('href').catch(() => null)
    if (!href) continue
    const sku = /(?:-|\/)(\d+)\/?(?:\?.*)?$/.exec(href)?.[1]
    if (!sku) continue
    const cells = row.locator('td, th')
    const status = statusCol >= 0 ? (await cells.nth(statusCol).textContent().catch(() => null))?.trim() ?? null : null
    const priceCell = priceCol >= 0 ? cells.nth(priceCol) : null
    const priceText = priceCell ? (await priceCell.textContent().catch(() => null))?.trim() ?? null : null
    const priceIndexLabel: ListRow['priceIndexLabel'] = priceText && /不利/.test(priceText) ? '不利' : priceText && /中等/.test(priceText) ? '中等' : priceText && /有利/.test(priceText) ? '有利' : priceText && /没有指数|无数值/.test(priceText) ? '无数值' : null
    const priceLink = priceCell?.locator('a').first()
    const priceHref = priceLink && await priceLink.count() ? await priceLink.getAttribute('href').catch(() => null) : null
    out.push({
      sku,
      title: (await link.textContent().catch(() => null))?.trim() ?? null,
      url: new URL(href, page.url()).href,
      status,
      priceIndexLabel,
      priceManageUrl: priceHref ? new URL(priceHref, page.url()).href : null,
    })
  }
  return out
}

/** The shop names currently offered by the seller-switcher widget, and which one is selected now. */
async function readShopSwitcher(page: Page, itemSelector: string, nameSelector: string): Promise<{ shops: string[]; current: string | null }> {
  // Keep shop discovery out of page.evaluate too. This runs before scanning and must be
  // dependable enough to act as the safety boundary for a selected shop.
  const current = (await page.locator(nameSelector).first().textContent().catch(() => null))?.trim() || null
  const values = await page.locator(itemSelector).allTextContents().catch(() => [])
  const shops = [...new Set([...(current ? [current] : []), ...values.map((v) => v.trim()).filter(Boolean)])]
  return { shops, current }
}

/** `page.goto` resolves at `domcontentloaded`, which is often before a SPA's own client-side redirect to
 *  the sign-in page fires. Waiting for the URL to stop changing first means the login-wall check below
 *  sees `/app/registration/signin` instead of the stale product URL, and later `page.evaluate` calls do
 *  not collide with an in-flight navigation ("Execution context was destroyed"). */
export async function settleNavigation(page: Page, signal: AbortSignal, quietMs = 800, maxMs = 20_000): Promise<void> {
  let last = page.url()
  let stableSince = Date.now()
  const deadline = Date.now() + maxMs
  for (;;) {
    if (signal.aborted) throw new Error('__cancelled__')
    await abortableSleep(200, signal)
    const now = page.url()
    if (now !== last) {
      last = now
      stableSince = Date.now()
    } else if (Date.now() - stableSince >= quietMs) {
      return
    }
    if (Date.now() > deadline) return
  }
}

async function openProducts(page: Page, baseUrl: string, rowSelector: string, log: (level: 'info' | 'warn' | 'error', message: string) => void): Promise<void> {
  const url = new URL('/app/products', baseUrl).href
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 })
  } catch (e) {
    // Some seller pages keep loading resources indefinitely even though the table is usable.
    const current = new URL(page.url())
    if (current.origin !== new URL(baseUrl).origin || !current.pathname.startsWith('/app/products')) throw e
    try { await page.locator(rowSelector).first().waitFor({ state: 'attached', timeout: 15000 }) } catch { throw e }
    log('warn', '商品页加载超时，但商品列表已出现，继续检查页面')
  }
}

/** Lotmi first serves a partial, non-interactive table. Pagination appears only after the client loads. */
async function waitForProductList(page: Page, baseUrl: string, timeout: number, signal: AbortSignal, log: (level: 'info' | 'warn' | 'error', message: string) => void): Promise<void> {
  if (new URL(baseUrl).hostname !== 'seller.lotmi-market.com') return
  const deadline = Date.now() + timeout
  let warned = false
  while (!(await page.locator('#pagination').count())) {
    if (signal.aborted) throw new Error('__cancelled__')
    if (!warned) {
      log('warn', '商品列表尚未完成加载（当前仅为预览）；请在实时画面检查网络或验证，完成后自动继续')
      warned = true
    }
    if (Date.now() >= deadline) throw new Error('商品列表未完成加载，无法确认全店扫描；请检查网络或页面验证后重试')
    await abortableSleep(2000, signal)
  }
}

async function waitForStableRows(page: Page, selector: string, signal: AbortSignal, expectedPage?: number): Promise<void> {
  let previous = ''
  let stableSince = Date.now()
  const deadline = Date.now() + 30000
  while (Date.now() < deadline) {
    if (signal.aborted) throw new Error('__cancelled__')
    const rows = await page.locator(selector).allTextContents()
    if (expectedPage !== undefined) {
      const selected = (await page.locator('#pagination button[data-selected="true"]').first().textContent({ timeout: 1000 }).catch(() => ''))?.trim()
      const range = await page.locator('#pagination + *').first().textContent({ timeout: 1000 }).catch(() => '')
      const match = /([\d\s\u202f]+)\s*[-–]\s*([\d\s\u202f]+)\s*(?:从|из|of)\s*([\d\s\u202f]+)/i.exec(range ?? '')
      const number = (s: string) => Number(s.replace(/\s/g, ''))
      if (selected !== String(expectedPage) || !match || rows.length !== number(match[2]) - number(match[1]) + 1) {
        previous = ''; stableSince = Date.now(); await abortableSleep(500, signal); continue
      }
    }
    const signature = JSON.stringify(rows)
    if (signature !== previous) { previous = signature; stableSince = Date.now() }
    if (rows.length > 0 && Date.now() - stableSince >= 3000) return
    await abortableSleep(500, signal)
  }
  throw new Error('商品列表未稳定，无法安全扫描')
}

/** Scan the unfiltered product list completely before returning an exact offer-ID match. */
export async function locateOrderProduct(page: Page, baseUrl: string, sku: string, signal: AbortSignal, maxPages = 100): Promise<import('playwright').Locator | null> {
  const url = new URL('/app/products', baseUrl)
  url.searchParams.set('filter', 'all')
  const real = url.hostname === 'seller.lotmi-market.com'
  const selector = 'tbody tr'
  const open = async () => {
    await page.goto(url.href, { waitUntil: 'domcontentloaded' })
    await waitForProductList(page, baseUrl, 60000, signal, () => undefined)
  }
  const advance = async () => {
    let next = page.locator('[aria-label="Следующая страница"], button[data-widget="pagination-next"], button[aria-label="下一页"]').first()
    const numeric = page.locator('#pagination button[data-selected="true"]').locator('xpath=../following-sibling::li[1]//button').first()
    if (await numeric.count()) next = numeric
    if (!(await next.isVisible().catch(() => false)) || await next.isDisabled().catch(() => true)) return false
    const before = JSON.stringify(await page.locator(selector).allTextContents())
    await next.click()
    await page.waitForFunction(({ selector, before }) => JSON.stringify(Array.from(document.querySelectorAll(selector)).map((r) => r.textContent ?? '')) !== before, { selector, before }, { timeout: 15000 })
    return true
  }
  const matching = async () => {
    const found: import('playwright').Locator[] = []
    for (const row of await page.locator(selector).all()) {
      const texts = await row.locator('td, [role="cell"], span, a').allTextContents()
      if (texts.some((text) => text.trim() === sku)) found.push(row)
    }
    return found
  }
  await open()
  let foundPage = -1, count = 0
  for (let index = 0; index < maxPages; index++) {
    if (signal.aborted) throw new Error('__cancelled__')
    if (real) await waitForStableRows(page, selector, signal, index + 1)
    const matches = await matching()
    if (matches.length) { count += matches.length; foundPage = index }
    if (!(await advance())) break
    if (index + 1 === maxPages) throw new Error('商品列表超过最大页数，扫描未完成')
  }
  if (count > 1) throw new Error('商品列表中货号匹配不唯一')
  if (!count) return null
  await open()
  for (let index = 0; index < foundPage; index++) {
    if (real) await waitForStableRows(page, selector, signal, index + 1)
    if (!(await advance())) throw new Error('无法返回商品所在页')
  }
  if (real) await waitForStableRows(page, selector, signal, foundPage + 1)
  const matches = await matching()
  if (matches.length !== 1) throw new Error('商品列表发生变化，无法确认货号')
  const statusHeader = page.locator('th[data-cell-name="th-status"]').first()
  if (await statusHeader.count()) {
    const statusIndex = await statusHeader.locator('xpath=preceding-sibling::*').count()
    const status = await matches[0].locator('td, [role="cell"]').nth(statusIndex).innerText().catch(() => '')
    if (/档案|归档|архив/i.test(status)) throw new Error('商品已归档，需人工核对')
  }
  return matches[0]
}

/** Follow the offer in its waiting order, never scanning the shop's product catalogue. */
export async function openProductFromOrder(page: Page, baseUrl: string, posting: string, sku: string, signal: AbortSignal, maxPages: number): Promise<import('playwright').Locator> {
  if (!posting || !sku) throw new Error('缺少订单号或货号')
  const orderPath = new URL(baseUrl).hostname === 'seller.lotmi-market.com' ? '/app/postings/crossborder/fbs' : '/app/postings/fbs'
  await page.goto(new URL(orderPath, baseUrl).href, { waitUntil: 'domcontentloaded' })
  await settleNavigation(page, signal)
  await page.getByText(/^等待备货(?:\s*\d+)?$/).first().click({ timeout: 15000 })
  await settleNavigation(page, signal, 800, 5000)
  let matched: import('playwright').Locator | null = null
  for (let index = 0; index < maxPages; index++) {
    const rows = page.locator('tr, [role="row"]').filter({ hasText: posting })
    const hits = []
    for (const row of await rows.all()) {
      const texts = await row.locator('td, [role="cell"], span, a, button').allTextContents()
      if (!texts.some((s) => s.trim() === posting)) continue
      for (const node of await row.locator('[data-widget^="fbs-table-column-orderDetails-"] [role="button"], span.dn-c2a[role="button"]').all()) {
        if ((await node.textContent())?.trim() === sku) hits.push(node)
      }
    }
    if (hits.length > 1) throw new Error('订单商品匹配不唯一')
    if (hits.length === 1) { matched = hits[0]; break }
    const next = page.locator('[aria-label="Следующая страница"], button[data-widget="pagination-next"], button[aria-label="下一页"]').first()
    if (!(await next.isVisible().catch(() => false)) || await next.isDisabled().catch(() => true)) break
    const before = JSON.stringify(await page.locator('tr, [role="row"]').allTextContents())
    await next.click()
    await page.waitForFunction((previous) => JSON.stringify(Array.from(document.querySelectorAll('tr, [role="row"]')).map((row) => row.textContent ?? '')) !== previous, before, { timeout: 15000 })
    if (index + 1 === maxPages) throw new Error('订单列表超过最大页数')
  }
  if (!matched) throw new Error('等待备货订单中未找到对应货号')
  const popup = page.waitForEvent('popup', { timeout: 3000 }).catch(() => null)
  await matched.click()
  const opened = await popup
  if (opened) {
    await opened.waitForLoadState('domcontentloaded').catch(() => undefined)
    const target = opened.url()
    if (new URL(target).origin !== new URL(baseUrl).origin) { await opened.close(); throw new Error('商品页面不属于卖家后台') }
    await page.goto(target, { waitUntil: 'domcontentloaded' })
    await opened.close()
  } else await page.waitForURL((url) => /\/app\/products\/?$/.test(url.pathname), { timeout: 15000 })
  await settleNavigation(page, signal)
  const candidates = page.locator('tr, [role="row"]').filter({ hasText: sku })
  await candidates.first().waitFor({ state: 'visible', timeout: 15000 })
  const exact = []
  for (const row of await candidates.all()) {
    const parts = await row.locator('td, [role="cell"], span, a').allTextContents()
    if (parts.some((s) => s.trim() === sku)) exact.push(row)
  }
  if (exact.length !== 1) throw new Error('订单跳转后的商品货号不唯一或不存在')
  const statusHeader = page.locator('th[data-cell-name="th-status"]').first()
  if (await statusHeader.count()) {
    const index = await statusHeader.locator('xpath=preceding-sibling::*').count()
    if (/档案|归档|архив/i.test(await exact[0].locator('td, [role="cell"]').nth(index).innerText())) throw new Error('商品已归档，需人工核对')
  }
  return exact[0]
}

const isContextDestroyed = (e: unknown) => /Execution context was destroyed|Execution context is not available/i.test(errMsg(e))

/** Reads the shop switcher, retrying while the page is still navigating itself (SPA redirect or a
 *  post-login hop); anything else, or running out of attempts, propagates. */
export async function readShopSwitcherSettled(
  page: Page,
  itemSelector: string,
  nameSelector: string,
  signal: AbortSignal,
): Promise<{ shops: string[]; current: string | null }> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await readShopSwitcher(page, itemSelector, nameSelector)
    } catch (e) {
      if (attempt >= 4 || !isContextDestroyed(e)) throw e
      await settleNavigation(page, signal)
    }
  }
}

/** Opens the shop switcher (clicking the current shop name opens the menu on seller.ozon.ru) and picks
 *  `shop` from the resulting list by exact text match; a no-op if `shop` is already the current one. */
export async function switchShop(page: Page, shop: string, selectors: OzonSellerSpec['selectors'], signal: AbortSignal): Promise<void> {
  const { current } = await readShopSwitcher(page, selectors.shopItem, selectors.shopName)
  if (current === shop) return
  await page.click(selectors.shopName).catch(() => undefined)
  await abortableSleep(400, signal)
  const items = page.locator(selectors.shopItem)
  const count = await items.count().catch(() => 0)
  for (let i = 0; i < count; i++) {
    const t = (await items.nth(i).textContent().catch(() => null))?.trim()
    if (t === shop) {
      await items.nth(i).click().catch(() => undefined)
      // The menu click starts a SPA reload. Do not trust the click alone: a stale menu, a failed request,
      // or an unchanged page must never let the caller scan/price the previously selected shop.
      for (let attempt = 0; attempt < 12; attempt++) {
        await abortableSleep(500, signal)
        const selected = await readShopSwitcherSettled(page, selectors.shopItem, selectors.shopName, signal)
        if (selected.current === shop) return
      }
      throw new Error(`无法确认已切换到指定店铺 "${shop}"`)
    }
  }
  throw new Error(`没有在卖家切换菜单里找到店铺 "${shop}"`)
}

/** A labelled money field on the price-management page: `div`/`span` whose own text starts with `label`,
 *  read from the first ancestor block that also holds a ₽-looking number, since Ozon nests the label and
 *  the value in separate sibling nodes rather than one element. */
async function readLabelledPrice(page: Page, label: string): Promise<string | null> {
  // Do not inject a callback into a real Lotmi page: this Windows/tsx runtime can rewrite
  // serialized callbacks. Extract text through locator protocol calls and parse it locally.
  const nodes = page.locator('div, span, dt, dd, p').filter({ hasText: label })
  const directMoney = /[\d\s\u00a0\u202f,.]+\s*(?:₽|руб)/i
  const invertedMoney = /(?:₽|руб)\s*[\d\s\u00a0\u202f,.]+/i
  for (let i = 0, count = await nodes.count(); i < count; i++) {
    const node = nodes.nth(i)
    const text = (await node.textContent().catch(() => null))?.trim() ?? ''
    if (!text.startsWith(label)) continue
    const blocks = node.locator('xpath=ancestor-or-self::*[position() <= 4]')
    for (const blockText of await blocks.allTextContents().catch(() => [])) {
      if (!/\d/.test(blockText) || blockText.length >= 400) continue
      const found = directMoney.exec(blockText) ?? invertedMoney.exec(blockText)
      if (found) return found[0]
    }
  }
  return null
}

/** The two writable price inputs on the price-management page (最高价格/促销活动限制), found by the
 *  label text next to each `<input>` rather than by class, since both inputs share the same hashed
 *  class name and only their neighbouring label text tells them apart. */
function priceInputLocator(page: Page, label: string) {
  if (new URL(page.url()).hostname === 'seller.lotmi-market.com') {
    const id = label === '最高价格' ? 'price-manager/price.input' : 'price-manager/min-auto-price.input'
    return page.locator('input[id="' + id + '"]')
  }
  const xp = `//*[self::div or self::span][contains(normalize-space(.), "${label}") and not(.//div) and not(.//span)]/ancestor::*[self::div][.//input][1]//input`
  return page.locator(`xpath=${xp}`)
}

async function readPriceInput(page: Page, label: string): Promise<number | null> {
  const loc = priceInputLocator(page, label)
  const v = await loc.first().inputValue().catch(() => null)
  if (v === null || !v.trim()) return null
  const cleaned = v.replace(/[\s\u00a0\u202f¥￥]/g, '').replace(',', '.')
  if (!/^\d+(?:\.\d{1,2})?$/.test(cleaned)) return null
  const n = Number(cleaned)
  return Number.isFinite(n) && n >= 0 ? n : null
}

async function readCurrentMax(page: Page): Promise<number | null> {
  return readPriceInput(page, '最高价格')
}

/** Reads both writable price fields back, for the before-write staleness check and the after-write
 *  confirmation; a run that cannot tell what actually landed in the page should not report success. */
async function readBothPrices(page: Page): Promise<{ max: number | null; promo: number | null }> {
  return { max: await readPriceInput(page, '最高价格'), promo: await readPriceInput(page, '促销活动限制') }
}

async function writePrices(page: Page, newMax: number, newPromo: number, allowPromotionExit = false): Promise<void> {
  const maxLoc = priceInputLocator(page, '最高价格')
  const promoLoc = priceInputLocator(page, '促销活动限制')
  // The Lotmi controls may render before their client-side input mask is ready.
  // Type into the hydrated control, then verify each field after it loses focus.
  await page.waitForTimeout(2000)
  for (let attempt = 0; attempt < 3; attempt++) {
    await maxLoc.first().focus({ timeout: 10000 })
    await page.keyboard.press('Control+A')
    await page.keyboard.press('Backspace')
    await page.keyboard.insertText(String(newMax))
    await maxLoc.first().blur()
    await page.waitForTimeout(750)
    await promoLoc.first().focus({ timeout: 10000 })
    await page.keyboard.press('Control+A')
    await page.keyboard.press('Backspace')
    await page.keyboard.insertText(String(newPromo))
    await promoLoc.first().blur()
    await page.waitForTimeout(1000)
    const actual = await readBothPrices(page)
    if (actual.max !== null && actual.promo !== null && Math.abs(actual.max - newMax) <= 0.001 && Math.abs(actual.promo - newPromo) <= 0.001) break
    if (attempt < 2) await page.waitForTimeout(2000)
  }
  if (new URL(page.url()).hostname === 'seller.lotmi-market.com') {
    const warning = page.getByText(/将把该商品从促销活动中移除|将退出\s*\d+\s*个促销活动/).first()
    if (!allowPromotionExit && await warning.isVisible().catch(() => false)) throw new Error('改价将使商品退出促销活动，已停止保存并留待核对')
  }
  // Reactive input masks may alter the first field after focus moves. Never save an unapproved value.
  const actual = await readBothPrices(page)
  if (actual.max === null || actual.promo === null || Math.abs(actual.max - newMax) > 0.001 || Math.abs(actual.promo - newPromo) > 0.001) {
    throw new Error('保存前价格与复核不一致：实际 ' + actual.max + '/' + actual.promo + '，批准 ' + newMax + '/' + newPromo)
  }
}

interface PlannedRow extends ListRow {
  ozonPrice: string | null
  otherPrice: string | null
  oldMax: number | null
  oldPromo?: number | null
  plan: ReturnType<typeof planPrice>
}

/** Resolve a single numeric SKU on a fresh search page; never reuse stale paginated SPA state. */
async function resolveLotmiPriceUrl(page: Page, baseUrl: string, sku: string): Promise<string | null> {
  if (!/^\d+$/.test(sku) || new URL(baseUrl).hostname !== 'seller.lotmi-market.com') return null
  const temp = await page.context().newPage()
  try {
    const search = new URL('/app/products', baseUrl)
    search.searchParams.set('filter', 'all'); search.searchParams.set('search', sku)
    await temp.goto(search.href, { waitUntil: 'domcontentloaded', timeout: 30000 })
    const script = (await temp.locator('script').allTextContents()).find((s) => s.includes('window.__MODULE_STATE__') && s.includes('["products"]=') )
    if (!script) return null
    const state = JSON.parse(script.slice(script.indexOf('["products"]=') + '["products"]='.length).trim().replace(/;$/, ''))
    const matches = (state?.productList?.itemFrontItems ?? []).filter((p: any) => String(p.sku) === sku || String(p.ozonSku) === sku)
    if (matches.length !== 1 || !/^\d+$/.test(String(matches[0].id))) return null
    return new URL('/app/prices/manager/' + matches[0].id + '/prices', baseUrl).href
  } catch { return null } finally { await temp.close().catch(() => undefined) }
}

/** Visits one product's price-management detail page and reads what the pricing rule needs: the two
 *  competitor-price fields and the current 最高价格. */
async function readDetail(
  page: Page,
  row: ListRow,
  spec: OzonSellerSpec,
  signal: AbortSignal,
  log: (level: 'info' | 'warn' | 'error', message: string) => void,
): Promise<{ ozonPrice: string | null; otherPrice: string | null; oldMax: number | null; oldPromo: number | null }> {
  if (!row.priceManageUrl) throw new Error('未找到价格管理页面')
  await page.goto(row.priceManageUrl, { waitUntil: 'domcontentloaded' })
  await waitOutAntibot(page, log, spec.limits.loginTimeout, signal)
  await abortableSleep(spec.limits.delayMs, signal)
  await priceInputLocator(page, '最高价格').first().waitFor({ state: 'visible', timeout: 15000 })
  if (new URL(spec.baseUrl).hostname === 'seller.lotmi-market.com') {
    const scripts = await page.locator('script').allTextContents()
    const script = scripts.find((s) => s.includes('window.__MODULE_STATE__') && s.includes('["prices"]='))
    if (!script) throw new Error('无法读取价格页的数据源')
    let product: any
    try { product = JSON.parse(script.slice(script.indexOf('["prices"]=') + '["prices"]='.length).trim().replace(/;$/, '')).priceManager.product } catch { throw new Error('价格页数据格式无法识别') }
    if (String(product?.sellerStock?.sku ?? '') !== row.sku) throw new Error('价格页 SKU 与候选商品不一致')
    const index = Array.isArray(product.priceIndexes) ? product.priceIndexes.find((v: any) => v.indexType === 'RU') : null
    if (!index) throw new Error('无法读取俄罗斯站价格指数数据')
    const extract = (data: any): string | null => {
      if (data?.priceIndexColor === 'WITHOUT_INDEX') return null
      if (data?.minPriceCurrency !== 'RUB' || !Number.isFinite(Number(data?.minPrice)) || Number(data.minPrice) <= 0) throw new Error('竞品价格或币种无法确认')
      return String(data.minPrice) + ' ₽'
    }
    const ozonPrice = extract(index.ozonIndexData)
    const otherPrice = extract(index.externalIndexData)
    const card = await page.locator('#price-index-card-list').first().innerText({ timeout: 20000 })
      .catch(() => { throw new Error('价格指数区域未加载，无法核对竞品价格') })
    const displayed = /电商平台上的竞争对手价格[\s\S]*?价格\s*([\d\s\u00a0\u202f,.]+\s*[¥元])/i.exec(card)?.[1]
    if (ozonPrice && (!displayed || !parseMoney(displayed) || Math.abs(parseMoney(displayed)!.amount - Number(index.ozonIndexData.minPriceInSellerCurrency)) > 0.02)) throw new Error('竞品价格数据与页面显示不一致')
    if (!ozonPrice && displayed) throw new Error('页面显示竞品价格，但数据源未确认')
    return { ozonPrice, otherPrice, oldMax: await readCurrentMax(page), oldPromo: await readPriceInput(page, '促销活动限制') }
  }
  // The exact Russian wording of the two competitor-price widgets is unverified; read by the widget id
  // from the plan (#price-index-block / #price-index-card-list), falling back to a label-text scan.
  const ozonBlockText = await page
    .locator('#price-index-block')
    .first()
    .textContent({ timeout: 1500 })
    .catch(() => null)
  const otherBlockText = await page
    .locator('#price-index-card-list')
    .first()
    .textContent({ timeout: 1500 })
    .catch(() => null)
  const ozonFallback = ozonBlockText ?? (await readLabelledPrice(page, 'Ozon').catch(() => null))
  if (ozonBlockText === null && otherBlockText === null && ozonFallback === null) {
    throw new Error('无法读取竞品价格区域，不能判定是否没有竞品价')
  }
  const oldMax = await readCurrentMax(page)
  return {
    ozonPrice: ozonFallback,
    otherPrice: otherBlockText,
    oldMax,
    oldPromo: await readPriceInput(page, '促销活动限制'),
  }
}

/** A short Chinese summary of what a row's plan will do, shown as the review row's "命中规则"/改价方案 text. */
function planSummary(row: PlannedRow): string {
  const p = row.plan
  if (p.rule === 'skip' || p.newMax === null || p.newPromo === null) return '没有可用的改价方案'
  const basis = p.rule === 'ozon' ? 'Ozon竞对价' : p.rule === 'other' ? '其他网站竞对价' : '最高价格×0.49'
  return `${basis} → 最高价格 ${p.newMax}，促销活动限制 ${p.newPromo}`
}

export async function runOrderReprice(page: Page, shop: string, spec: OzonSellerSpec, opts: OzonSellerRunOptions): Promise<RunResult> {
  const { files, paths, signal } = opts
  if (!spec.rows || !SAFE_NAME.test(spec.rows)) throw new Error('无效的算价运行 ID')
  const upstream = new RunFiles(join(paths.runs, spec.rows))
  if (!existsSync(upstream.itemsPath) && !existsSync(upstream.csvPath)) throw new Error('找不到出单算价结果')
  const rows = upstream.readItems()
  if (rows.length === 0) return { status: 'succeeded', items: 0, pages: 0, errors: 0 }
  const groups = new Map<string, Record<string, unknown>[]>()
  for (const row of rows) {
    const sku = String(row.sku ?? '')
    if (!sku) continue
    groups.set(sku, [...(groups.get(sku) ?? []), row])
  }
  const review: ReviewState = { status: 'collecting', candidates: [], updatedAt: new Date().toISOString(), action: 'reprice' }
  const plans = new Map<string, { url: string; oldMax: number; oldPromo: number | null; newMax: number; newPromo: number }>()
  const completed = files.loadKeys()
  let errors = 0
  for (const [sku, group] of groups) {
    if (signal.aborted) throw new Error('__cancelled__')
    if (completed.has(sku)) continue
    if (group.some((row) => String(row.shop ?? '') !== shop)) {
      files.appendItem({ shop, sku, outcome: '待核对', error: '订单店铺与目标店铺不一致', _key: sku }); continue
    }
    const stage = opts.skuDb?.stage(sku, shop, 'order')
    if (stage === 'done' || stage === 'pending') {
      files.appendItem({ shop, sku, outcome: stage === 'done' ? '已完成出单改价' : '上次出单改价待核对', _key: sku })
      continue
    }
    const valid = group.filter((row) => row['状态'] === '已计算')
    const choices = new Set(valid.map((row) => JSON.stringify([row['销售价'], row['保底价']])))
    if (valid.length !== group.length || choices.size !== 1) {
      files.appendItem({ shop, sku, outcome: '待核对', error: choices.size > 1 ? '同货号订单算价不一致' : '订单成本、价格或重量未核定', _key: sku })
      continue
    }
    const item = valid[0]
    const newMax = Number(item['销售价']), newPromo = Number(item['保底价'])
    if (!(newMax > 0 && newPromo > 0 && newPromo <= newMax)) {
      files.appendItem({ shop, sku, outcome: '待核对', error: '算出价格无效或保底价高于销售价', _key: sku }); continue
    }
    let matchedRow: import('playwright').Locator | null
    try { matchedRow = await openProductFromOrder(page, spec.baseUrl, String(item.posting ?? ''), sku, signal, spec.limits.maxPages) }
    catch (e) { files.appendItem({ shop, sku, outcome: '待核对', error: firstLine(errMsg(e)), _key: sku }); continue }
    await waitOutAntibot(page, () => undefined, spec.limits.loginTimeout, signal)
    const confirmed = await readShopSwitcherSettled(page, spec.selectors.shopItem, spec.selectors.shopName, signal)
    if (confirmed.current !== shop) throw new Error('无法确认当前店铺')
    if (!matchedRow) { await saveFailureEvidence(files, page, 'order-product-' + sku); files.appendItem({ shop, sku, outcome: '待核对', error: '商品列表未找到货号（可能已归档）', _key: sku }); continue }
    const header = page.locator('th[data-cell-name="th-sellerPrice"]').first()
    const index = await header.count() ? await header.locator('xpath=preceding-sibling::*').count() : -1
    const link = index >= 0 ? matchedRow.locator('td, [role="cell"]').nth(index).locator('a').first() : matchedRow.locator('a[href*="price"]').first()
    const href = await link.getAttribute('href', { timeout: 1500 }).catch(() => null)
    let url = href ? new URL(href, page.url()).href : ''
    if (!url && index >= 0) {
      const popup = page.waitForEvent('popup', { timeout: 10000 }).catch(() => null)
      try {
        await matchedRow.locator('td, [role="cell"]').nth(index).locator('button').first().click({ timeout: 5000 })
        const detail = await popup
        if (detail) { await detail.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => undefined); url = detail.url(); await detail.close() }
      } catch { /* reported below */ }
    }
    if (!url && new URL(spec.baseUrl).hostname === 'seller.lotmi-market.com') {
      const script = (await page.locator('script').allTextContents()).find((s) => s.includes('window.__MODULE_STATE__') && s.includes('["products"]='))
      try {
        const state = JSON.parse(script!.slice(script!.indexOf('["products"]=') + '["products"]='.length).trim().replace(/;$/, ''))
        const found = state?.productList?.itemFrontItems?.filter((p: any) => String(p.offerId) === sku) ?? []
        if (found.length === 1 && /^\d+$/.test(String(found[0].id))) url = new URL('/app/prices/manager/' + found[0].id + '/prices', spec.baseUrl).href
      } catch { /* data source unavailable; keep the row pending */ }
    }
    if (!url) { await saveFailureEvidence(files, page, 'order-price-link-' + sku); files.appendItem({ shop, sku, outcome: '待核对', error: '未找到价格管理链接', _key: sku }); continue }
    if (new URL(url).origin !== new URL(spec.baseUrl).origin) { files.appendItem({ shop, sku, outcome: '待核对', error: '价格管理链接不属于卖家后台', _key: sku }); continue }
    await page.goto(url, { waitUntil: 'domcontentloaded' })
    if (new URL(spec.baseUrl).hostname === 'seller.lotmi-market.com') {
      const script = (await page.locator('script').allTextContents()).find((s) => s.includes('window.__MODULE_STATE__') && s.includes('["prices"]='))
      let offer = ''
      try { offer = String(JSON.parse(script!.slice(script!.indexOf('["prices"]=') + '["prices"]='.length).trim().replace(/;$/, '')).priceManager.product.offerId ?? '') } catch { /* refuse unverified identity */ }
      if (offer !== sku) { await saveFailureEvidence(files, page, 'order-price-identity-' + sku); files.appendItem({ shop, sku, outcome: '待核对', error: '价格页货号不匹配或无法验证', _key: sku }); continue }
    }
    await priceInputLocator(page, '最高价格').first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => undefined)
    const old = await readBothPrices(page)
    if (old.max === null || !(await priceInputLocator(page, '促销活动限制').count())) { await saveFailureEvidence(files, page, 'order-price-read-' + sku); files.appendItem({ shop, sku, outcome: '待核对', error: '无法读取原价格', _key: sku }); continue }
    plans.set(sku, { url, oldMax: old.max, oldPromo: old.promo, newMax, newPromo })
    review.candidates.push({ key: sku, term: shop, sku, title: String(item.title || sku), url, sales: null, turnover: null, isNew: false, listedAt: null, reasons: ['现毛利率 ' + String(item['现毛利率']) + '，目标 ' + String(item['应得毛利率']), '最高价格 ' + old.max + ' → ' + newMax + '，促销活动限制 ' + old.promo + ' → ' + newPromo, ...(spec.allowPromotionExitSku === sku ? ['已获用户允许：此次调价可能退出促销活动'] : [])], decision: 'pending' })
  }
  if (review.candidates.length) {
    review.status = 'awaiting'; review.updatedAt = new Date().toISOString(); review.deadline = new Date(Date.now() + spec.limits.reviewTimeout).toISOString(); writeReview(files, review)
    while (!signal.aborted) {
      const latest = readReview(files) ?? review
      if (latest.candidates.every((c) => c.decision !== 'pending')) { review.candidates = latest.candidates; break }
      if (Date.now() > Date.parse(review.deadline!)) throw new Error('出单改价复核超时')
      await abortableSleep(1000, signal)
    }
    if (signal.aborted) throw new Error('__cancelled__')
    for (const candidate of review.candidates) {
      const plan = plans.get(candidate.sku)!
      if (candidate.decision !== 'approved') { files.appendItem({ shop, sku: candidate.sku, outcome: '已跳过', _key: candidate.sku }); continue }
      const runId = basename(files.dir)
      if (opts.skuDb && !opts.skuDb.claimStage(candidate.sku, shop, 'order', runId, plan)) { files.appendItem({ shop, sku: candidate.sku, outcome: '已完成或待核对', _key: candidate.sku }); continue }
      let attempted = false
      try {
        await page.goto(new URL('/app/postings/crossborder/fbs', spec.baseUrl).href, { waitUntil: 'domcontentloaded' })
        await settleNavigation(page, signal)
        const currentShop = await readShopSwitcherSettled(page, spec.selectors.shopItem, spec.selectors.shopName, signal)
        if (currentShop.current !== shop) throw new Error('无法确认当前店铺')
        await page.goto(plan.url, { waitUntil: 'domcontentloaded' })
        await waitOutAntibot(page, () => undefined, spec.limits.loginTimeout, signal)
        await priceInputLocator(page, '最高价格').first().waitFor({ state: 'visible', timeout: 15000 })
        const old = await readBothPrices(page)
        if (old.max === null || Math.abs(old.max - plan.oldMax) > 0.01 || (old.promo === null || plan.oldPromo === null ? old.promo !== plan.oldPromo : Math.abs(old.promo - plan.oldPromo) > 0.01)) throw new Error('原价格已变化')
        await writePrices(page, plan.newMax, plan.newPromo, spec.allowPromotionExitSku === candidate.sku)
        attempted = true
        await page.locator(spec.selectors.saveButton).first().click({ timeout: spec.limits.saveTimeout })
        await page.waitForTimeout(spec.limits.delayMs)
        await page.reload({ waitUntil: 'commit', timeout: 30000 })
        await priceInputLocator(page, '最高价格').first().waitFor({ state: 'visible', timeout: 15000 })
        const saved = await readBothPrices(page)
        if (saved.max === null || saved.promo === null || Math.abs(saved.max - plan.newMax) > 0.01 || Math.abs(saved.promo - plan.newPromo) > 0.01) throw new Error('保存后回读不一致')
        opts.skuDb?.completeStage(candidate.sku, shop, 'order', runId, plan)
        files.appendItem({ shop, sku: candidate.sku, ...plan, promotionExitAllowed: spec.allowPromotionExitSku === candidate.sku, outcome: '已写入', _key: candidate.sku })
      } catch (e) {
        if (!attempted) opts.skuDb?.releaseStage(candidate.sku, shop, 'order', runId)
        errors++
        await saveFailureEvidence(files, page, 'order-write-' + candidate.sku)
        files.appendItem({ shop, sku: candidate.sku, ...plan, outcome: '待核对', error: firstLine(errMsg(e)), _key: candidate.sku })
        break
      }
    }
    review.status = 'done'; writeReview(files, review)
  }
  return { status: errors ? 'failed' : 'succeeded', items: files.readItems().length, pages: 1, errors, ...(errors ? { error: '出单改价遇到异常，已停止后续处理；详情见待核对记录' } : {}) }
}

export async function runOzonSellerTask(task: Task, opts: OzonSellerRunOptions): Promise<RunResult> {
  const { files, paths, signal } = opts
  const spec = task.ozonSeller
  if (!spec) throw new Error('this task has no "ozonSeller" block')
  files.init()

  const prepared = prepareTask(task, opts.inputs)
  const specResolved = prepared.task.ozonSeller as OzonSellerSpec
  const rate = Number(specResolved.rate)
  const maxItems = specResolved.scope === '单品测试' ? 1 : Number(specResolved.maxItems)
  const intervalMinutes = Number(specResolved.intervalMinutes)
  const maxRounds = Number(specResolved.maxRounds)

  const log = (level: 'info' | 'warn' | 'error', message: string) => opts.onEvent?.({ type: 'log', level, message })
  const progress = (items: number, errors: number) => opts.onEvent?.({ type: 'progress', items, pages: 1, errors })
  const stats = { items: files.readItems().length, errors: 0 }

  if (specResolved.mode === 'reprice' && specResolved.shop.trim()) {
    const cache = readSellerShops(paths)
    if (!cache?.shops.includes(specResolved.shop)) {
      const message = `所选店铺 "${specResolved.shop}" 不在已刷新店铺列表中，请先刷新店铺列表并重新选择`
      log('error', message)
      files.finalizeCsv()
      return { status: 'failed', items: 0, pages: 0, errors: 1, error: message }
    }
  }

  if (!Number.isFinite(rate) || rate <= 0) {
    const message = `汇率 "${specResolved.rate}" 不是有效数字`
    log('error', message)
    files.finalizeCsv()
    return { status: 'failed', items: 0, pages: 0, errors: 1, error: message }
  }

  const userDataDir = join(paths.extProfiles, specResolved.profile)
  let context: BrowserContext
  try {
    log('info', `浏览器: ${resolveExtensionBrowser().source}`)
    if (specResolved.proxy) log('info', `代理: ${specResolved.proxy}`)
    context = await launchPersistentBrowserContext({
      userDataDir,
      extensionDir: specResolved.extension ? fromRoot(paths, specResolved.extension) : undefined,
      recordVideoDir: recordingDir(files.dir),
      headless: specResolved.headless,
      proxy: specResolved.proxy,
    })
  } catch (e) {
    const message = firstLine(errMsg(e))
    log('error', message)
    files.finalizeCsv()
    return { status: 'failed', items: 0, pages: 0, errors: 1, error: message }
  }
  context.setDefaultTimeout(task.limits.timeout)
  context.setDefaultNavigationTimeout(task.limits.timeout)
  const onAbort = () => void context.close().catch(() => undefined)
  signal.addEventListener('abort', onAbort, { once: true })

  const page = context.pages()[0] ?? (await context.newPage())
  opts.onPage?.(page)

  const checkAbort = () => {
    if (signal.aborted) throw new Error('__cancelled__')
  }

  /** Waits for a person to clear a login wall. seller.ozon.ru redirects to its own auth host when the
   *  persistent profile has no session; this blocks until the URL leaves that host or the timeout runs out. */
  const waitOutLogin = async (): Promise<void> => {
    if (!isOzonSellerLoginUrl(page.url())) return
    log('warn', `请在浏览器窗口里手动登录 seller.ozon.ru，最长等待 ${Math.round(specResolved.limits.loginTimeout / 1000)} 秒`)
    const deadline = Date.now() + specResolved.limits.loginTimeout
    for (;;) {
      checkAbort()
      await abortableSleep(2000, signal)
      if (!isOzonSellerLoginUrl(page.url())) {
        log('info', '已登录，继续执行')
        return
      }
      if (Date.now() > deadline) throw new Error('登录未在限定时间内完成')
    }
  }

  let cancelled = false
  let failure: string | undefined
  let shopName: string | null = null
  try {
    checkAbort()
    await openProducts(page, specResolved.baseUrl, specResolved.selectors.listRow, log)
    await settleNavigation(page, signal)
    await waitOutLogin()
    checkAbort()
    await waitOutAntibot(page, log, specResolved.limits.loginTimeout, signal)
    if (specResolved.mode === 'reprice') await waitForProductList(page, specResolved.baseUrl, specResolved.limits.loginTimeout, signal, log)
    checkAbort()

    const switcher = await readShopSwitcherSettled(page, specResolved.selectors.shopItem, specResolved.selectors.shopName, signal)
    if (specResolved.shop && switcher.current !== specResolved.shop) {
      log('info', `切换店铺到 "${specResolved.shop}"`)
      await switchShop(page, specResolved.shop, specResolved.selectors, signal)
    }
    const afterSwitch = await readShopSwitcherSettled(page, specResolved.selectors.shopItem, specResolved.selectors.shopName, signal)
    shopName = afterSwitch.current ?? switcher.current
    if (specResolved.shop && shopName !== specResolved.shop) {
      await saveFailureEvidence(files, page, 'shop-switch-not-confirmed')
      throw new Error(`无法确认已切换到指定店铺 "${specResolved.shop}"`)
    }
    if (!shopName) {
      await saveFailureEvidence(files, page, 'shop-name-not-found')
      throw new Error(`没有读到店铺名称（选择器 "${specResolved.selectors.shopName}"）`)
    }
    log('info', `已选择店铺: ${shopName}`)
    writeSellerShops(paths, afterSwitch.shops.length > 0 ? afterSwitch.shops : switcher.shops, shopName)

    if (specResolved.mode === 'shops') {
      files.finalizeCsv()
      return { status: 'succeeded', items: 0, pages: 1, errors: 0 }
    }

    if (specResolved.mode === 'order') {
      const result = await runOrderReprice(page, shopName, specResolved, opts)
      stats.items = result.items; stats.errors = result.errors
      if (result.status === 'failed') failure = result.error || '出单改价失败'
      return result
    }

    const review: ReviewState = { status: 'collecting', candidates: [], updatedAt: new Date().toISOString(), action: 'reprice' }
    const needsReview = specResolved.approval === '人工确认'
    if (needsReview) writeReview(files, review)

    let round = 0
    for (;;) {
      round++
      const touched = new Set<string>()
      checkAbort()
      if (round > 1) {
        await openProducts(page, specResolved.baseUrl, specResolved.selectors.listRow, log)
        await settleNavigation(page, signal)
        await waitOutAntibot(page, log, specResolved.limits.loginTimeout, signal)
        await waitForProductList(page, specResolved.baseUrl, specResolved.limits.loginTimeout, signal, log)
      }
      checkAbort()

      const planned: PlannedRow[] = []
      let scanned = 0, pagesScanned = 0
      const scannedSkus = new Set<string>()
      const fullStore = specResolved.scope !== '选取一些' && specResolved.scope !== '单品测试'
      for (let p = 0; p < specResolved.limits.maxPages && (fullStore || planned.length < maxItems); p++) {
        checkAbort()
        await waitForStableRows(page, specResolved.selectors.listRow, signal, new URL(specResolved.baseUrl).hostname === 'seller.lotmi-market.com' ? p + 1 : undefined)
        let pageCandidates: ListRow[]
        try { pageCandidates = await scanListPage(page, specResolved.selectors.listRow) }
        catch (e) {
          if (!errMsg(e).includes('在售商品缺少 SKU 链接')) throw e
          log('warn', '检测到列表更新，等待稳定后重新读取本页')
          await waitForStableRows(page, specResolved.selectors.listRow, signal, new URL(specResolved.baseUrl).hostname === 'seller.lotmi-market.com' ? p + 1 : undefined)
          pageCandidates = await scanListPage(page, specResolved.selectors.listRow)
        }
        if (p > 0 && pageCandidates.some((row) => scannedSkus.has(row.sku))) {
          const deadline = Date.now() + 30000
          do {
            await abortableSleep(1000, signal)
            await waitForStableRows(page, specResolved.selectors.listRow, signal, new URL(specResolved.baseUrl).hostname === 'seller.lotmi-market.com' ? p + 1 : undefined)
            pageCandidates = await scanListPage(page, specResolved.selectors.listRow)
          } while (pageCandidates.some((row) => scannedSkus.has(row.sku)) && Date.now() < deadline)
          if (pageCandidates.some((row) => scannedSkus.has(row.sku))) throw new Error('商品列表翻页后仍包含上一页商品，无法确认扫描完整')
        }
        for (const row of pageCandidates) scannedSkus.add(row.sku)
        pagesScanned++; scanned += pageCandidates.length
        log('info', `第 ${round} 轮：正在扫描第 ${pagesScanned} 页，读取到 ${pageCandidates.length} 个商品`)
        for (const row of pageCandidates) {
          if (!fullStore && planned.length >= maxItems) break
          if (touched.has(row.sku)) continue
          const stage = opts.skuDb?.stage(row.sku, shopName, 'initial')
          if (stage === 'done') continue
          if (stage === 'pending') { log('warn', `SKU ${row.sku} 的上次调价结果待核对，已跳过`); continue }
          if (!row.status || !/в продаже|在售/i.test(row.status)) continue
          if (row.priceIndexLabel !== '不利' && row.priceIndexLabel !== '无数值') continue
          if (!row.priceManageUrl) {
            const header = page.locator('th[data-cell-name="th-sellerPrice"]').first()
            const column = await header.count() ? await header.locator('xpath=preceding-sibling::*').count() : -1
            const sourceRow = page.locator(specResolved.selectors.listRow).filter({ has: page.locator('a[href*="/product/' + row.sku + '"]') }).first()
            const button = column >= 0 ? sourceRow.locator('td, th').nth(column).locator('button').first() : sourceRow.locator('button').filter({ hasText: row.priceIndexLabel }).first()
            try {
              const popup = page.waitForEvent('popup', { timeout: 10000 }).catch(() => null)
              await button.click({ timeout: 5000 })
              const detail = await popup
              if (!detail) throw new Error('价格管理页面没有打开')
              await detail.waitForLoadState('domcontentloaded').catch(() => undefined)
              if (new URL(detail.url()).origin === new URL(specResolved.baseUrl).origin) row.priceManageUrl = detail.url()
              await detail.close()
              if (!row.priceManageUrl || !/\/app\/prices\/manager\/\d+\/prices/.test(new URL(row.priceManageUrl).pathname)) { row.priceManageUrl = null; throw new Error('打开的页面不是价格管理页') }
            } catch (e) {
              row.priceManageUrl = await resolveLotmiPriceUrl(page, specResolved.baseUrl, row.sku)
              if (!row.priceManageUrl) {
                await saveFailureEvidence(files, page, 'price-entry-' + row.sku)
                throw new Error(row.sku + ' 无法打开价格管理页面：' + firstLine(errMsg(e)))
              }
              log('info', row.sku + ' 通过商品搜索定位价格管理页，后续将核验 SKU')
            }
          }
          planned.push({ ...row, ozonPrice: null, otherPrice: null, oldMax: null, plan: { rule: 'skip', base: null, newMax: null, newPromo: null } })
          touched.add(row.sku)
        }
        if (!fullStore && planned.length >= maxItems) break
        let next = page.locator(specResolved.selectors.nextPage).first()
        const numeric = page.locator('#pagination button[data-selected="true"]').locator('xpath=../following-sibling::li[1]//button').first()
        if (await numeric.count()) next = numeric
        if (!(await next.isVisible().catch(() => false)) || (await next.isDisabled().catch(() => true))) break
        const before = JSON.stringify(await page.locator(specResolved.selectors.listRow).allTextContents())
        try {
          await next.click()
          await page.waitForFunction(({ selector, previous }) => JSON.stringify(Array.from(document.querySelectorAll(selector)).map((row) => row.textContent ?? '')) !== previous, { selector: specResolved.selectors.listRow, previous: before }, { timeout: 15000 })
        } catch (e) { await saveFailureEvidence(files, page, 'pagination-' + (p + 1)); throw new Error('商品列表翻页未成功：' + firstLine(errMsg(e))) }
        if (p + 1 === specResolved.limits.maxPages) throw new Error('商品列表超过最大页数，扫描未完成')
        checkAbort()
      }
      log('info', `第 ${round} 轮：筛出 ${planned.length} 个"在售"且价格指数"不利/无数值"的商品`)

      log('info', '本轮扫描 ' + pagesScanned + ' 页、' + scanned + ' 个商品，候选 ' + planned.length + ' 个')
      for (const [index, row] of planned.entries()) {
        checkAbort()
        log('info', `正在读取价格详情 ${index + 1}/${planned.length}：${row.sku}`)
        try {
          const detail = await readDetail(page, row, specResolved, signal, log)
          row.ozonPrice = detail.ozonPrice
          row.otherPrice = detail.otherPrice
          row.oldMax = detail.oldMax
          row.oldPromo = detail.oldPromo
          const ledgerOriginal = row.oldMax !== null ? ledgerOriginalFor(paths, shopName, row.sku, row.oldMax) : null
          row.plan = planPrice({ ozon: detail.ozonPrice, other: detail.otherPrice, rate, currentMax: row.oldMax, ledgerOriginal })
        } catch (e) {
          if (errMsg(e) === '__cancelled__' || signal.aborted) throw e
          stats.errors++
          const message = firstLine(errMsg(e))
          files.appendError({ where: row.sku, message, url: row.url ?? undefined })
          files.appendItem({ shop: shopName, sku: row.sku, title: row.title, priceIndex: row.priceIndexLabel, outcome: '待核对', error: message, url: row.priceManageUrl ?? row.url, round, _key: `${shopName}:${row.sku}:${round}` })
          log('warn', `读取详情失败: ${row.title ?? row.sku}（${message}）`)
          await saveFailureEvidence(files, page, `detail-${row.sku}`)
        }
      }

      const actionable = planned.filter((r) => r.plan.rule !== 'skip' && r.plan.newMax !== null)
      if (stats.errors > 0) log('warn', `本轮有 ${stats.errors} 个商品读取失败，已记录为待核对，不会参与自动改价`)
      if (needsReview) {
        for (const row of actionable) {
          review.candidates.push({
            key: `${shopName}:${row.sku}:${round}`,
            term: shopName,
            sku: row.sku,
            title: row.title,
            url: row.priceManageUrl ?? row.url,
            sales: null,
            turnover: null,
            isNew: false,
            listedAt: null,
            reasons: ['价格指数：' + row.priceIndexLabel, 'Ozon竞品价：' + (row.ozonPrice ?? '无') + '，其他网站竞品价：' + (row.otherPrice ?? '无'), '原最高价：' + (row.oldMax ?? '未读取') + '，原促销限制：' + (row.oldPromo ?? '未设置'), planSummary(row)],
            decision: 'pending',
          })
        }
        review.updatedAt = new Date().toISOString()
        writeReview(files, review)
      }

      const toWrite: PlannedRow[] = []
      if (needsReview) {
        if (actionable.length > 0) {
          const deadline = Date.now() + specResolved.limits.reviewTimeout
          review.status = 'awaiting'
          review.updatedAt = new Date().toISOString()
          review.deadline = new Date(deadline).toISOString()
          writeReview(files, review)
          log('info', `等待人工复核：${actionable.length} 个待改价商品，最长等待 ${Math.round(specResolved.limits.reviewTimeout / 1000)} 秒`)
          const roundKeys = new Set(actionable.map((r) => `${shopName}:${r.sku}:${round}`))
          for (;;) {
            checkAbort()
            const current = readReview(files)
            const relevant = current?.candidates.filter((c) => roundKeys.has(c.key)) ?? []
            if (relevant.length > 0 && relevant.every((c) => c.decision !== 'pending')) {
              review.candidates = current!.candidates
              break
            }
            if (Date.now() > deadline) {
              log('warn', '复核超时，未决定的商品按跳过处理')
              review.candidates = (readReview(files) ?? review).candidates.map((c) =>
                roundKeys.has(c.key) && c.decision === 'pending' ? { ...c, decision: 'skipped' as const } : c,
              )
              break
            }
            await abortableSleep(2000, signal)
          }
          const approvedSkus = new Set(
            review.candidates.filter((c) => c.decision === 'approved' && roundKeys.has(c.key)).map((c) => c.sku),
          )
          for (const row of actionable) if (approvedSkus.has(row.sku)) toWrite.push(row)
        }
      } else {
        toWrite.push(...actionable)
      }

      for (const row of toWrite) {
        checkAbort()
        const runId = basename(files.dir)
        if (opts.skuDb && !opts.skuDb.claimStage(row.sku, shopName, 'initial', runId, { title: row.title, url: row.url, oldMax: row.oldMax, newMax: row.plan.newMax, newPromo: row.plan.newPromo })) {
          log('warn', `SKU ${row.sku} 已完成或有待核对的首次调价记录，跳过`)
          continue
        }
        let saveAttempted = false
        let outcome = '待写入'
        try {
          if (!row.priceManageUrl) throw new Error('没有价格管理链接')
          await page.goto(row.priceManageUrl, { waitUntil: 'domcontentloaded' })
          await waitOutAntibot(page, log, specResolved.limits.loginTimeout, signal)
          await abortableSleep(specResolved.limits.delayMs, signal)
          const fresh = await readBothPrices(page)
          const freshMax = fresh.max
          const promoChanged = fresh.promo === null || row.oldPromo == null ? fresh.promo !== (row.oldPromo ?? null) : Math.abs(fresh.promo - row.oldPromo) > 0.01
          if (freshMax === null || row.oldMax === null || Math.abs(freshMax - row.oldMax) > 0.01 || promoChanged) {
            outcome = '行情已变化，已跳过'
            log('warn', `${row.title ?? row.sku}: 行情已变化（当前最高价格 ${freshMax}，复核时是 ${row.oldMax}），跳过写入`)
          } else if (row.plan.newMax !== null && row.plan.newPromo !== null) {
            await writePrices(page, row.plan.newMax, row.plan.newPromo)
            saveAttempted = true
            const saved = await page
              .locator(specResolved.selectors.saveButton)
              .first()
              .click({ timeout: specResolved.limits.saveTimeout })
              .then(() => true)
              .catch(() => false)
            if (!saved) throw new Error('没有找到保存按钮')
            await abortableSleep(specResolved.limits.delayMs, signal)
            // The click only proves a save request was sent, not that Ozon actually accepted and kept
            // the values; re-read both fields so a silently-rejected write (validation error, stale
            // session, a field that snapped back) is reported as a failure instead of "已写入".
            await page.reload({ waitUntil: 'commit', timeout: 30000 })
            await priceInputLocator(page, '最高价格').first().waitFor({ state: 'visible', timeout: 30000 })
            const after = await readBothPrices(page)
            const maxOk = after.max !== null && Math.abs(after.max - row.plan.newMax) <= 0.01
            const promoOk = after.promo !== null && Math.abs(after.promo - row.plan.newPromo) <= 0.01
            if (!maxOk || !promoOk) {
              outcome = '写入未生效'
              log(
                'warn',
                `${row.title ?? row.sku}: 保存后回读不一致（预期最高价格 ${row.plan.newMax}/促销活动限制 ${row.plan.newPromo}，` +
                  `回读到 ${after.max ?? '无'}/${after.promo ?? '无'}），未计入账本`,
              )
              await saveFailureEvidence(files, page, `write-mismatch-${row.sku}`)
            } else {
              opts.skuDb?.completeStage(row.sku, shopName, 'initial', runId, { title: row.title, url: row.url, oldMax: row.oldMax, newMax: row.plan.newMax, newPromo: row.plan.newPromo, rule: row.plan.rule })
              if (row.plan.rule === 'fallback') recordLedger(paths, shopName, row.sku, row.plan.base ?? row.plan.newMax, row.plan.newMax)
              else recordLedger(paths, shopName, row.sku, row.plan.newMax, row.plan.newMax)
              outcome = '已写入'
              log('info', `已改价: ${row.title ?? row.sku} -> 最高价格 ${row.plan.newMax}，促销活动限制 ${row.plan.newPromo}（已回读核对）`)
            }
          } else {
            outcome = '没有可用的改价方案'
          }
        } catch (e) {
          if (errMsg(e) === '__cancelled__' || signal.aborted) throw e
          stats.errors++
          outcome = '写入失败'
          const message = firstLine(errMsg(e))
          files.appendError({ where: row.sku, message, url: row.url ?? undefined })
          log('warn', `写入失败: ${row.title ?? row.sku}（${message}）`)
          await saveFailureEvidence(files, page, `write-fail-${row.sku}`)
        }
        if (outcome !== '已写入' && !saveAttempted) opts.skuDb?.releaseStage(row.sku, shopName, 'initial', runId)
        files.appendItem({
          shop: shopName,
          sku: row.sku,
          title: row.title,
          priceIndex: row.priceIndexLabel,
          ozonPrice: row.ozonPrice,
          otherPrice: row.otherPrice,
          rule: row.plan.rule,
          rate,
          oldMax: row.oldMax,
          oldPromo: row.oldPromo ?? null,
          newMax: row.plan.newMax,
          newPromo: row.plan.newPromo,
          outcome,
          url: row.priceManageUrl ?? row.url,
          round,
          error: outcome === '写入失败' || outcome === '写入未生效' || outcome === '行情已变化，已跳过' ? outcome : null,
          _key: `${shopName}:${row.sku}:${round}`,
          _scrapedAt: new Date().toISOString(),
        })
        stats.items++
        progress(stats.items, stats.errors)
        if (outcome === '写入失败' || outcome === '写入未生效') {
          throw new Error('商品 ' + row.sku + ' 的写入结果未确认，已停止后续改价，请先人工核对')
        }
      }

      if (needsReview) {
        review.status = 'done'
        writeReview(files, review)
      }
      if (stats.errors > 0) throw new Error(`本轮有 ${stats.errors} 个商品处理失败，请查看待核对记录和截图`)

      if (specResolved.scope !== '轮询循环') break
      if (maxRounds > 0 && round >= maxRounds) break
      log('info', `轮询循环：${intervalMinutes} 分钟后进行下一轮`)
      await abortableSleep(Math.max(0, intervalMinutes) * 60_000, signal)
    }
  } catch (e) {
    if (errMsg(e) === '__cancelled__' || signal.aborted) cancelled = true
    else {
      await saveFailureEvidence(files, page, 'seller-run-error')
      stats.errors++
      failure = firstLine(errMsg(e))
      log('error', failure)
    }
  } finally {
    signal.removeEventListener('abort', onAbort)
    opts.onPage?.(null)
    await context.close().catch(() => undefined)
    files.finalizeCsv()
  }

  if (cancelled) return { status: 'cancelled', items: stats.items, pages: 1, errors: stats.errors }
  if (failure) return { status: 'failed', items: stats.items, pages: 1, errors: stats.errors, error: failure }
  return { status: 'succeeded', items: stats.items, pages: 1, errors: stats.errors }
}
