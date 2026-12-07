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
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BrowserContext, Page } from 'playwright'
import { launchPersistentBrowserContext, recordingDir, resolveExtensionBrowser } from './browser'
import { prepareTask } from './inputs'
import { ledgerOriginalFor, recordLedger, writeSellerShops } from './ozon-seller-store'
import { planPrice } from './ozon-seller-calc'
import { readReview, writeReview, waitOutAntibot, type ReviewState } from './ozon-runner'
import type { RunFiles } from './output'
import { fromRoot, type Paths } from './paths'
import type { RunEvent, RunResult } from './runner'
import type { OzonSellerSpec, Task } from './schema'
import { abortableSleep, errMsg } from './util'

export interface OzonSellerRunOptions {
  files: RunFiles
  paths: Paths
  signal: AbortSignal
  inputs?: Record<string, string>
  onEvent?: (e: RunEvent) => void
  onPage?: (page: Page | null) => void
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
  await page.screenshot({ path: files.artifactPath('screenshots', `${name}.png`) }).catch(() => undefined)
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
  return page.evaluate((rowSelector) => {
    const text = (el: Element | null | undefined) => el?.textContent?.trim() ?? null
    const headerIndex = (name: string): number => {
      const th = document.querySelector(`th[data-cell-name="${name}"]`)
      if (!th) return -1
      return Array.from(th.parentElement?.children ?? []).indexOf(th)
    }
    const statusCol = headerIndex('th-status')
    const priceCol = headerIndex('th-sellerPrice')
    const rows = Array.from(document.querySelectorAll(rowSelector))
    return rows
      .map((row): ListRow | null => {
        const cells = Array.from(row.querySelectorAll('td, th'))
        const link = row.querySelector('a[href*="/product/"]') as HTMLAnchorElement | null
        const sku = link?.getAttribute('href')?.match(/-(\d+)\/?(?:\?.*)?$/)?.[1] ?? null
        if (!sku) return null
        const status = statusCol >= 0 ? text(cells[statusCol]) : null
        const priceCell = priceCol >= 0 ? cells[priceCol] : null
        const priceText = text(priceCell)
        const label: ListRow['priceIndexLabel'] = priceText && /不利/.test(priceText)
          ? '不利'
          : priceText && /中等/.test(priceText)
            ? '中等'
            : priceText && /有利/.test(priceText)
              ? '有利'
              : priceText
                ? '无数值'
                : null
        const manageLink = (priceCell?.querySelector('a') as HTMLAnchorElement | null) ?? link
        return {
          sku,
          title: link?.textContent?.trim() || null,
          url: link ? new URL(link.getAttribute('href') ?? '', document.baseURI).href : null,
          status,
          priceIndexLabel: label,
          priceManageUrl: manageLink ? new URL(manageLink.getAttribute('href') ?? '', document.baseURI).href : null,
        }
      })
      .filter((r): r is ListRow => r !== null)
  }, rowSelector)
}

/** The shop names currently offered by the seller-switcher widget, and which one is selected now. */
async function readShopSwitcher(page: Page, itemSelector: string, nameSelector: string): Promise<{ shops: string[]; current: string | null }> {
  return page.evaluate(
    (args) => {
      const [itemSelector, nameSelector] = args
      const current = document.querySelector(nameSelector)?.textContent?.trim() || null
      const items = Array.from(document.querySelectorAll(itemSelector))
        .map((el) => el.textContent?.trim() ?? '')
        .filter(Boolean)
      const shops = [...new Set(current ? [current, ...items] : items)]
      return { shops, current }
    },
    [itemSelector, nameSelector] as const,
  )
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
      await abortableSleep(800, signal)
      return
    }
  }
  throw new Error(`没有在卖家切换菜单里找到店铺 "${shop}"`)
}

/** A labelled money field on the price-management page: `div`/`span` whose own text starts with `label`,
 *  read from the first ancestor block that also holds a ₽-looking number, since Ozon nests the label and
 *  the value in separate sibling nodes rather than one element. */
async function readLabelledPrice(page: Page, label: string): Promise<string | null> {
  return page.evaluate((label) => {
    const nodes = Array.from(document.querySelectorAll('div, span, dt, dd, p'))
    const labelNode = nodes.find((el) => (el.textContent ?? '').trim().startsWith(label) && el.children.length === 0)
    if (!labelNode) return null
    let block: Element | null = labelNode
    for (let i = 0; i < 4 && block; i++) {
      const text = block.textContent ?? ''
      if (/\d/.test(text) && text.length < 400) {
        const m = /[\d\s\u00a0\u202f,.]+\s*(?:₽|руб)/i.exec(text) ?? /(?:₽|руб)\s*[\d\s\u00a0\u202f,.]+/i.exec(text)
        if (m) return m[0]
      }
      block = block.parentElement
    }
    return null
  }, label)
}

/** The two writable price inputs on the price-management page (最高价格/促销活动限制), found by the
 *  label text next to each `<input>` rather than by class, since both inputs share the same hashed
 *  class name and only their neighbouring label text tells them apart. */
function priceInputLocator(page: Page, label: string) {
  const xp = `//*[self::div or self::span][contains(normalize-space(.), "${label}") and not(.//div) and not(.//span)]/ancestor::*[self::div][.//input][1]//input`
  return page.locator(`xpath=${xp}`)
}

async function readPriceInput(page: Page, label: string): Promise<number | null> {
  const loc = priceInputLocator(page, label)
  const v = await loc.first().inputValue().catch(() => null)
  if (!v) return null
  const n = Number(v.replace(/[^\d.]/g, ''))
  return Number.isFinite(n) && n > 0 ? n : null
}

async function readCurrentMax(page: Page): Promise<number | null> {
  return readPriceInput(page, '最高价格')
}

/** Reads both writable price fields back, for the before-write staleness check and the after-write
 *  confirmation; a run that cannot tell what actually landed in the page should not report success. */
async function readBothPrices(page: Page): Promise<{ max: number | null; promo: number | null }> {
  return { max: await readPriceInput(page, '最高价格'), promo: await readPriceInput(page, '促销活动限制') }
}

async function writePrices(page: Page, newMax: number, newPromo: number): Promise<void> {
  const maxLoc = priceInputLocator(page, '最高价格')
  const promoLoc = priceInputLocator(page, '促销活动限制')
  await maxLoc.first().fill(String(newMax))
  await promoLoc.first().fill(String(newPromo))
}

interface PlannedRow extends ListRow {
  ozonPrice: string | null
  otherPrice: string | null
  oldMax: number | null
  plan: ReturnType<typeof planPrice>
}

/** Visits one product's price-management detail page and reads what the pricing rule needs: the two
 *  competitor-price fields and the current 最高价格. */
async function readDetail(
  page: Page,
  row: ListRow,
  spec: OzonSellerSpec,
  signal: AbortSignal,
  log: (level: 'info' | 'warn' | 'error', message: string) => void,
): Promise<{ ozonPrice: string | null; otherPrice: string | null; oldMax: number | null }> {
  if (!row.priceManageUrl) return { ozonPrice: null, otherPrice: null, oldMax: null }
  await page.goto(row.priceManageUrl, { waitUntil: 'domcontentloaded' })
  await waitOutAntibot(page, log, spec.limits.loginTimeout, signal)
  await abortableSleep(spec.limits.delayMs, signal)
  // The exact Russian wording of the two competitor-price widgets is unverified; read by the widget id
  // from the plan (#price-index-block / #price-index-card-list), falling back to a label-text scan.
  const ozonBlockText = await page
    .locator('#price-index-block')
    .first()
    .textContent()
    .catch(() => null)
  const otherBlockText = await page
    .locator('#price-index-card-list')
    .first()
    .textContent()
    .catch(() => null)
  const ozonFallback = ozonBlockText ?? (await readLabelledPrice(page, 'Ozon').catch(() => null))
  const oldMax = await readCurrentMax(page)
  return {
    ozonPrice: ozonFallback,
    otherPrice: otherBlockText,
    oldMax,
  }
}

/** A short Chinese summary of what a row's plan will do, shown as the review row's "命中规则"/改价方案 text. */
function planSummary(row: PlannedRow): string {
  const p = row.plan
  if (p.rule === 'skip' || p.newMax === null || p.newPromo === null) return '没有可用的改价方案'
  const basis = p.rule === 'ozon' ? 'Ozon竞对价' : p.rule === 'other' ? '其他网站竞对价' : '最高价格×0.49'
  return `${basis} → 最高价格 ${p.newMax}，促销活动限制 ${p.newPromo}`
}

export async function runOzonSellerTask(task: Task, opts: OzonSellerRunOptions): Promise<RunResult> {
  const { files, paths, signal } = opts
  const spec = task.ozonSeller
  if (!spec) throw new Error('this task has no "ozonSeller" block')
  files.init()

  const prepared = prepareTask(task, opts.inputs)
  const specResolved = prepared.task.ozonSeller as OzonSellerSpec
  const rate = Number(specResolved.rate)
  const maxItems = Number(specResolved.maxItems)
  const intervalMinutes = Number(specResolved.intervalMinutes)
  const maxRounds = Number(specResolved.maxRounds)

  const log = (level: 'info' | 'warn' | 'error', message: string) => opts.onEvent?.({ type: 'log', level, message })
  const progress = (items: number, errors: number) => opts.onEvent?.({ type: 'progress', items, pages: 1, errors })
  const stats = { items: files.readItems().length, errors: 0 }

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
    await page.goto(`${specResolved.baseUrl}/app/products`, { waitUntil: 'domcontentloaded' })
    await settleNavigation(page, signal)
    await waitOutLogin()
    checkAbort()
    await waitOutAntibot(page, log, specResolved.limits.loginTimeout, signal)
    checkAbort()

    const switcher = await readShopSwitcherSettled(page, specResolved.selectors.shopItem, specResolved.selectors.shopName, signal)
    if (specResolved.shop && switcher.current !== specResolved.shop) {
      log('info', `切换店铺到 "${specResolved.shop}"`)
      await switchShop(page, specResolved.shop, specResolved.selectors, signal)
    }
    const afterSwitch = await readShopSwitcherSettled(page, specResolved.selectors.shopItem, specResolved.selectors.shopName, signal)
    shopName = afterSwitch.current ?? switcher.current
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

    const review: ReviewState = { status: 'collecting', candidates: [], updatedAt: new Date().toISOString(), action: 'reprice' }
    const needsReview = specResolved.approval === '人工确认'
    if (needsReview) writeReview(files, review)

    const touched = new Set<string>()
    let round = 0
    for (;;) {
      round++
      checkAbort()
      await page.goto(`${specResolved.baseUrl}/app/products`, { waitUntil: 'domcontentloaded' })
      await settleNavigation(page, signal)
      await waitOutAntibot(page, log, specResolved.limits.loginTimeout, signal)
      checkAbort()

      const planned: PlannedRow[] = []
      for (let p = 0; p < specResolved.limits.maxPages && planned.length < maxItems; p++) {
        checkAbort()
        const pageCandidates = await scanListPage(page, specResolved.selectors.listRow)
        for (const row of pageCandidates) {
          if (planned.length >= maxItems) break
          if (touched.has(row.sku)) continue
          if (row.status !== null && !/в продаже|在售/i.test(row.status)) continue
          if (row.priceIndexLabel !== '不利' && row.priceIndexLabel !== '无数值') continue
          planned.push({ ...row, ozonPrice: null, otherPrice: null, oldMax: null, plan: { rule: 'skip', base: null, newMax: null, newPromo: null } })
        }
        if (planned.length >= maxItems) break
        const next = page.locator(specResolved.selectors.nextPage).first()
        if (!(await next.isVisible().catch(() => false)) || (await next.isDisabled().catch(() => true))) break
        await next.click().catch(() => undefined)
        await abortableSleep(specResolved.limits.delayMs, signal)
        checkAbort()
      }
      log('info', `第 ${round} 轮：筛出 ${planned.length} 个"在售"且价格指数"不利/无数值"的商品`)

      for (const row of planned) {
        checkAbort()
        touched.add(row.sku)
        try {
          const detail = await readDetail(page, row, specResolved, signal, log)
          row.ozonPrice = detail.ozonPrice
          row.otherPrice = detail.otherPrice
          row.oldMax = detail.oldMax
          const ledgerOriginal = row.oldMax !== null ? ledgerOriginalFor(paths, shopName, row.sku, row.oldMax) : null
          row.plan = planPrice({ ozon: detail.ozonPrice, other: detail.otherPrice, rate, currentMax: row.oldMax, ledgerOriginal })
        } catch (e) {
          if (errMsg(e) === '__cancelled__' || signal.aborted) throw e
          stats.errors++
          const message = firstLine(errMsg(e))
          files.appendError({ where: row.sku, message, url: row.url ?? undefined })
          log('warn', `读取详情失败: ${row.title ?? row.sku}（${message}）`)
          await saveFailureEvidence(files, page, `detail-${row.sku}`)
        }
      }

      const actionable = planned.filter((r) => r.plan.rule !== 'skip' && r.plan.newMax !== null)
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
            reasons: [planSummary(row)],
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
        let outcome = '待写入'
        try {
          if (!row.priceManageUrl) throw new Error('没有价格管理链接')
          await page.goto(row.priceManageUrl, { waitUntil: 'domcontentloaded' })
          await waitOutAntibot(page, log, specResolved.limits.loginTimeout, signal)
          await abortableSleep(specResolved.limits.delayMs, signal)
          const freshMax = await readCurrentMax(page)
          if (freshMax !== null && row.oldMax !== null && Math.abs(freshMax - row.oldMax) > 0.01) {
            outcome = '行情已变化，已跳过'
            log('warn', `${row.title ?? row.sku}: 行情已变化（当前最高价格 ${freshMax}，复核时是 ${row.oldMax}），跳过写入`)
          } else if (row.plan.newMax !== null && row.plan.newPromo !== null) {
            await writePrices(page, row.plan.newMax, row.plan.newPromo)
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
          oldPromo: row.oldMax !== null ? Math.round(row.oldMax * 0.95 * 100) / 100 : null,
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
      }

      if (needsReview) {
        review.status = 'done'
        writeReview(files, review)
      }

      if (specResolved.scope !== '轮询循环') break
      if (maxRounds > 0 && round >= maxRounds) break
      log('info', `轮询循环：${intervalMinutes} 分钟后进行下一轮`)
      await abortableSleep(Math.max(0, intervalMinutes) * 60_000, signal)
    }
  } catch (e) {
    if (errMsg(e) === '__cancelled__' || signal.aborted) cancelled = true
    else {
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
