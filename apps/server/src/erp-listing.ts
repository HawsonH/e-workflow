import type { Page } from 'playwright'
import { parseAmount, scaleAmount } from './amount'
import { clip } from './bindings'
import { fetchImportLogs, type ImportLog } from './erp'
import { join } from 'node:path'
import { RunFiles } from './output'
import { SAFE_NAME, type Paths } from './paths'
import type { ErpListArgs } from './schema'
import { errMsg } from './util'

/**
 * The `erpList` step: list several favorited products on 毛子ERP in one go and check the ERP's own records afterwards.
 *
 * Why a step of its own and not a chain of clicks: the favorites table forgets its ticks when it changes page,
 * the dialog holds one price row per product, and "the dialog closed" does not prove anything was listed.
 * So this step ticks every wanted product on one page, fills each row from that row's own original price,
 * submits once, and then asks the ERP for the new listing record of each SKU.
 */

export const FINAL_SUBMIT = '确定上架到Ozon'
export const FINAL_CANCEL = '取 消'
export const MAX_SKUS = 50
/** The dialog shows at most this many products at once. */
const PER_ROUND = 20
const MAX_PAGES = 5

/** How a SKU ended. The first three do not fail the node. */
export type ListStatus = '上架成功' | '已上架' | '演练未提交' | '上架失败' | '未确认' | '未找到' | '未提交'
const FINE: ListStatus[] = ['上架成功', '已上架', '演练未提交']

export interface ListResult {
  sku: string
  status: ListStatus
  detail: string
  shop: string
  price: string
  strikePrice: string
}

export interface ErpListEnv {
  page: Page
  paths: Paths
  timeout: number
  log(level: 'info' | 'warn' | 'error', message: string): void
  /** Sleep that stops early (and throws) when the run is cancelled. */
  sleep(ms: number): Promise<void>
  shot(name: string): Promise<void>
  addItem(row: Record<string, unknown>): void
}

/* ---------------------------------------------------------------- input rules */

/** SKUs separated by commas, semicolons or white space. Anything that is not a number is an error, never silently dropped. */
export function parseSkus(text: string): string[] {
  const out: string[] = []
  const bad: string[] = []
  for (const part of text.split(/[\s,;，；、]+/)) {
    if (part === '') continue
    if (!/^\d{1,20}$/.test(part)) bad.push(part)
    else if (!out.includes(part)) out.push(part)
  }
  if (bad.length > 0) throw new Error(`SKU 只能是数字，这些不是：${bad.slice(0, 3).map((b) => clip(b, 20)).join('、')}`)
  if (out.length === 0) throw new Error('没有可上架的 SKU：上一个节点没有产出，或者没有商品通过复核')
  return out
}

/** Only the two buttons of the dialog's footer are allowed: a typo must not click something else. */
export function finalButtonLabel(value: string): string {
  const t = value.trim().replace(/\s+/g, '')
  if (t === '取消') return FINAL_CANCEL
  if (t.toLowerCase() === FINAL_SUBMIT.toLowerCase()) return FINAL_SUBMIT
  throw new Error(`最后点击的按钮只能是“${FINAL_SUBMIT}”或“${FINAL_CANCEL}”，收到“${clip(value, 30)}”`)
}

function factorOf(v: number | string, name: string): number {
  const n = typeof v === 'number' ? v : Number(v.trim())
  if (!Number.isFinite(n) || n <= 0 || n > 1000) throw new Error(`${name} 必须是大于 0 且不超过 1000 的数字，收到“${clip(String(v), 20)}”`)
  return n
}

function stockOf(v: number | string | undefined): string {
  const raw = String(v ?? 20000).trim()
  const n = Number(raw)
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n)) throw new Error('库存必须是非负整数，且不能超过安全整数范围')
  return String(n)
}

const exactly = (text: string) => new RegExp(`^\\s*${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`)

/* ---------------------------------------------------------------- favorites page */

const MAIN_ROWS = '.vxe-table--main-wrapper tr.vxe-body--row'
const DIALOG = '.follow-listing-modal'

export async function dismissNotifications(page: Page): Promise<void> {
  for (const notice of await page.locator('.ant-notification-notice').all()) {
    if (!(await notice.isVisible().catch(() => false))) continue
    const close = notice.locator('.ant-notification-notice-close').first()
    if (await close.isVisible().catch(() => false)) await close.click({ timeout: 3000 })
  }
}

interface FavRow {
  sku: string
  status: string
  checked: boolean
}

/** Rows of the scrolling area only: the fixed "操作" column draws every row a second time. */
function readRows(page: Page): Promise<FavRow[]> {
  return page.evaluate((sel) => {
    return Array.from(document.querySelectorAll(sel)).map((r) => ({
      sku: /\d+/.exec(r.querySelector('td:nth-child(4)')?.textContent ?? '')?.[0] ?? '',
      status: (r.querySelector('td:nth-child(8) .vxe-cell')?.textContent ?? '').trim(),
      checked: r.classList.contains('row--checked'),
    }))
  }, MAIN_ROWS)
}

async function searchBySku(env: ErpListEnv, sku: string, settle: number): Promise<void> {
  await env.page.locator('input[placeholder="请输入SKU"]').first().fill(sku)
  await env.page.locator('button:has-text("搜索")').first().click()
  await env.sleep(settle)
}

async function filterUnlisted(env: ErpListEnv, settle: number): Promise<void> {
  const { page } = env
  await page.locator('.ant-select:has-text("上架状态")').first().click()
  await page.locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option:has-text("未上架")').first().click()
  await searchBySku(env, '', settle)
}

/** 20 rows a page instead of 10. A convenience only: when the control is not there the step goes on with the default. */
async function widenPage(env: ErpListEnv, settle: number): Promise<void> {
  try {
    await env.page.locator('.vxe-pager--sizes').first().click({ timeout: 5000 })
    await env.page.locator('.vxe-select-option').filter({ hasText: '20条/页' }).first().click({ timeout: 5000 })
    await env.sleep(settle)
  } catch (e) {
    if (env.page.isClosed()) throw e
    env.log('warn', `没能把每页条数改成 20，继续用默认值：${errMsg(e).split('\n')[0]}`)
  }
}

async function goNextPage(env: ErpListEnv, settle: number): Promise<boolean> {
  const next = env.page.locator('.vxe-pager--next-btn').first()
  if ((await next.count()) === 0) return false
  if (await next.evaluate((el) => el.classList.contains('is--disabled'))) return false
  await next.click()
  await env.sleep(settle)
  return true
}

/**
 * Tick the wanted, unlisted products of the first page that has any (the table drops its ticks when it changes
 * page, so one batch comes from one page). Returns the SKUs ticked, after checking the table agrees.
 */
async function tickTargets(env: ErpListEnv, remaining: string[], settle: number): Promise<string[]> {
  const want = new Set(remaining)
  for (let p = 1; p <= MAX_PAGES; p++) {
    const rows = await readRows(env.page)
    const take = [...new Set(rows.filter((r) => want.has(r.sku) && r.status === '未上架').map((r) => r.sku))].slice(0, PER_ROUND)
    if (take.length > 0) {
      await env.page.evaluate(
        ({ sel, skus }) => {
          const left = new Set(skus)
          for (const r of Array.from(document.querySelectorAll(sel))) {
            const sku = /\d+/.exec(r.querySelector('td:nth-child(4)')?.textContent ?? '')?.[0] ?? ''
            if (!left.has(sku)) continue
            const box = r.querySelector('td:nth-child(1) .vxe-cell--checkbox') as HTMLElement | null
            if (!box) continue
            if (!r.classList.contains('row--checked')) box.click()
            left.delete(sku)
          }
        },
        { sel: MAIN_ROWS, skus: take },
      )
      const checked = new Set((await readRows(env.page)).filter((r) => r.checked).map((r) => r.sku))
      const same = checked.size === take.length && take.every((s) => checked.has(s))
      if (!same) throw new Error(`勾选结果和预期不一致：要勾 ${take.join('、')}，表格里勾上的是 ${[...checked].join('、') || '没有'}`)
      env.log('info', `第 ${p} 页勾选了 ${take.length} 个 SKU：${take.join('、')}`)
      return take
    }
    if (!(await goNextPage(env, settle))) break
  }
  return []
}

/* ---------------------------------------------------------------- the dialog */

interface Planned {
  price: string
  strike: string
}

async function fillDialog(
  env: ErpListEnv,
  ticked: string[],
  o: { shop: string; warehouse: string; stock: string; priceFactor: number; strikeFactor: number },
): Promise<Map<string, Planned>> {
  const { page } = env
  const dialog = page.locator(DIALOG)
  await dialog.locator('.shop-card').first().waitFor({ timeout: env.timeout })
  const rows = dialog.locator('.vxe-body--row').filter({ has: page.locator('td:nth-child(5) .ant-input-number-input') })
  await rows.first().waitFor({ timeout: env.timeout })

  // The dialog must list exactly what was ticked, before anything is typed into it.
  const count = await rows.count()
  const skuAt: string[] = []
  for (let i = 0; i < count; i++) skuAt.push(/SKU:\s*(\d+)/i.exec((await rows.nth(i).textContent()) ?? '')?.[1] ?? '')
  const same = count === ticked.length && ticked.every((s) => skuAt.includes(s))
  if (!same) throw new Error(`弹窗里的商品和勾选的不一致：勾选 ${ticked.join('、')}，弹窗里是 ${skuAt.join('、') || '没有'}`)

  // The dialog opens with one shop ticked. Untick whatever is ticked, then tick only the wanted one.
  const ticks = dialog.locator('.shop-card-checkbox.ant-checkbox-wrapper-checked')
  for (let i = 0; i < 12 && (await ticks.count()) > 0; i++) await ticks.first().click()
  if ((await ticks.count()) > 0) throw new Error('取消不了弹窗里默认勾选的店铺')
  const name = exactly(o.shop)
  const box = dialog.locator('.shop-card-checkbox').filter({ hasText: name })
  if ((await box.count()) === 0) throw new Error(`弹窗里没有店铺“${clip(o.shop, 40)}”`)
  await box.first().click()
  if ((await dialog.locator('.shop-card-checkbox.ant-checkbox-wrapper-checked').count()) !== 1) throw new Error(`没能只勾选店铺“${clip(o.shop, 40)}”`)

  const card = dialog.locator('.shop-card').filter({ has: page.locator('.shop-card-checkbox').filter({ hasText: name }) })
  await card.first().locator('.shop-warehouse-select').click()
  const option = page
    .locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option')
    .filter({ has: page.locator('.ant-select-item-option-content').filter({ hasText: exactly(o.warehouse) }) })
  if ((await option.count()) === 0) throw new Error(`店铺“${clip(o.shop, 40)}”下没有仓库“${clip(o.warehouse, 40)}”`)
  await option.first().click()

  const stock = card.first().locator('input[placeholder="输入库存"]')
  if (await stock.count() !== 1) throw new Error('所选店铺的库存输入框缺失或不唯一，没有提交上架')
  try {
    await stock.waitFor({ state: 'visible', timeout: env.timeout })
    if (!(await stock.isEnabled())) throw new Error('库存输入框不可用')
    await stock.fill(o.stock, { timeout: env.timeout })
    await stock.press('Tab')
  } catch (e) {
    throw new Error('店铺“' + clip(o.shop, 40) + '”填写库存失败：' + errMsg(e).split('\n')[0] + '，没有提交上架')
  }

  await dialog.locator('button:visible:has-text("一键生成")').first().click()

  const planned = new Map<string, Planned>()
  for (let i = 0; i < count; i++) {
    const row = rows.nth(i)
    const sku = skuAt[i]
    const shown = (await row.locator('td:nth-child(4)').textContent()) ?? ''
    const amount = parseAmount(shown)
    if (amount === null) throw new Error(`SKU ${sku} 的原售价读不出来（内容：“${clip(shown.trim(), 30)}”）`)
    const price = scaleAmount(amount, o.priceFactor, 2)
    const strike = scaleAmount(amount, o.strikeFactor, 0)
    await row.locator('td:nth-child(5) .ant-input-number-input').fill(price)
    await row.locator('td:nth-child(6) .ant-input-number-input').fill(strike)
    planned.set(sku, { price, strike })
    env.log('info', `SKU ${sku}: 原售价 ${amount}，售价 ${price}，划线价 ${strike}`)
  }

  // Leaving the last box makes the dialog check its form; any complaint stops the step before the final click.
  await rows.nth(count - 1).locator('td:nth-child(6) .ant-input-number-input').press('Tab')
  await env.sleep(800)
  try {
    await dialog.locator('.ant-form-item-has-error').first().waitFor({ state: 'detached', timeout: 3000 })
  } catch {
    throw new Error('弹窗的表单还有校验错误（例如划线价必须大于售价），没有提交')
  }
  if ((await stock.inputValue()).trim() !== o.stock) throw new Error('所选店铺的库存填写未生效，没有提交上架')
  env.log('info', '店铺“' + o.shop + '”本轮填写库存 ' + o.stock)
  return planned
}

/* ---------------------------------------------------------------- the ERP's own records */

/** Highest record id each SKU already has, so only records made by this run count as proof. */
async function baselineOf(env: ErpListEnv, skus: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  for (const sku of skus) {
    const logs = await fetchImportLogs(env.paths, sku)
    out.set(sku, Math.max(0, ...logs.filter((l) => l.sku === sku).map((l) => l.id)))
  }
  return out
}

interface Verdict {
  status: ListStatus
  detail: string
  log?: ImportLog
}

async function confirmListed(
  env: ErpListEnv,
  skus: string[],
  baseline: Map<string, number>,
  o: { timeout: number; interval: number },
): Promise<Map<string, Verdict>> {
  const out = new Map<string, Verdict>()
  const newest = new Map<string, ImportLog>()
  const pending = new Set(skus)
  let lastError = ''
  const deadline = Date.now() + o.timeout
  for (;;) {
    for (const sku of [...pending]) {
      let logs: ImportLog[]
      try {
        logs = await fetchImportLogs(env.paths, sku)
      } catch (e) {
        lastError = errMsg(e)
        continue
      }
      const fresh = logs.filter((l) => l.sku === sku && l.id > (baseline.get(sku) ?? 0)).sort((a, b) => b.id - a.id)
      const done = fresh.find((l) => l.importStatus === 'all_imported')
      if (done) {
        out.set(sku, { status: '上架成功', detail: `ERP 上架记录 #${done.id}：${done.importStatus}`, log: done })
        pending.delete(sku)
      } else if (fresh[0]) newest.set(sku, fresh[0])
    }
    if (pending.size === 0 || Date.now() >= deadline) break
    await env.sleep(o.interval)
  }
  for (const sku of pending) {
    const l = newest.get(sku)
    if (l) {
      const state = l.importStatus || `status ${l.status}`
      out.set(sku, { status: l.errorMsg || l.importStatus === 'all_failed' ? '上架失败' : '未确认', detail: `ERP 上架记录 #${l.id} 的状态是 ${state}${l.errorMsg ? `：${clip(l.errorMsg, 160)}` : ''}`, log: l })
    } else {
      out.set(sku, { status: '未确认', detail: `点了确定，但 ${Math.round(o.timeout / 1000)} 秒内没有查到新的上架记录${lastError ? `（${clip(lastError, 80)}）` : ''}` })
    }
  }
  return out
}

/** What the favorites list says about a SKU that was never ticked. */
async function lookUp(env: ErpListEnv, sku: string, settle: number): Promise<Verdict> {
  try {
    await env.page.reload({ waitUntil: 'domcontentloaded' })
    await env.page.locator(MAIN_ROWS).first().waitFor({ timeout: env.timeout }).catch(() => undefined)
    await searchBySku(env, sku, settle)
    const row = (await readRows(env.page)).find((r) => r.sku === sku)
    if (!row) return { status: '未找到', detail: '收藏夹里搜不到这个 SKU，可能已被移出收藏夹' }
    if (row.status === '已上架') return { status: '已上架', detail: '收藏夹里它已经是“已上架”' }
    return { status: '未找到', detail: `收藏夹里它的状态是“${row.status}”，没有在“未上架”列表里找到` }
  } catch (e) {
    if (env.page.isClosed()) throw e
    return { status: '未确认', detail: `查收藏夹时出错：${clip(errMsg(e), 120)}` }
  }
}

/* ---------------------------------------------------------------- the step */

export async function runErpList(env: ErpListEnv, a: ErpListArgs): Promise<void> {
  let skus: string[]
  if (a.source?.trim()) {
    const id = a.source.trim()
    if (!SAFE_NAME.test(id)) throw new Error('无效的上游 SKU 运行记录')
    const rows = new RunFiles(join(env.paths.runs, id)).readItems()
    skus = parseSkus(rows.map((row) => String(row.sku ?? '')).join(','))
  } else skus = parseSkus(a.skus)
  const groups = Array.from({ length: Math.ceil(skus.length / MAX_SKUS) }, (_, i) => skus.slice(i * MAX_SKUS, (i + 1) * MAX_SKUS))
  env.log('info', `共 ${skus.length} 个 SKU，分为 ${groups.length} 组，每组最多 ${MAX_SKUS} 个`)
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i]
    env.log('info', `开始第 ${i + 1}/${groups.length} 组，共 ${group.length} 个 SKU`)
    const recorded = new Set<string>()
    try {
      if (i > 0) {
        await env.page.reload({ waitUntil: 'domcontentloaded' })
        await env.page.locator(MAIN_ROWS).first().waitFor({ timeout: env.timeout }).catch(() => undefined)
      }
      await runErpGroup({ ...env, addItem: (row) => { recorded.add(String(row.sku)); env.addItem(row) }, shot: (name) => env.shot(groups.length === 1 ? name : `group-${i + 1}-${name}`) }, a, group)
    } catch (error) {
      const why = errMsg(error).split('\n')[0]
      for (const sku of group.filter((sku) => !recorded.has(sku))) env.addItem({ sku, status: '未提交', detail: clip(why, 150), shop: a.shop.trim(), price: '', strikePrice: '' })
      for (const sku of groups.slice(i + 1).flat()) env.addItem({ sku, status: '未提交', detail: `前一组处理失败，未继续提交：${clip(why, 150)}`, shop: a.shop.trim(), price: '', strikePrice: '' })
      throw new Error(`第 ${i + 1}/${groups.length} 组处理失败：${why}；后续组未提交`)
    }
  }
}

async function runErpGroup(env: ErpListEnv, a: ErpListArgs, skus: string[]): Promise<void> {
  const priceFactor = factorOf(a.priceFactor, 'priceFactor')
  const strikeFactor = factorOf(a.strikeFactor, 'strikeFactor')
  const stock = stockOf(a.stock)
  if (strikeFactor <= priceFactor) throw new Error(`划线价的倍数（${strikeFactor}）必须大于售价的倍数（${priceFactor}）`)
  const finalLabel = finalButtonLabel(a.finalButton)
  const real = finalLabel === FINAL_SUBMIT
  const shop = a.shop.trim()
  if (shop === '') throw new Error('没有选择上架店铺')
  const warehouse = a.warehouse.trim() || '不选择仓库'

  env.log('info', `${real ? '真实上架' : '演练（最后点“取 消”）'}：${skus.length} 个 SKU → 店铺“${shop}”，仓库“${warehouse}”，售价 x${priceFactor}，划线价 x${strikeFactor}`)

  const results = new Map<string, ListResult>()
  const finish = (sku: string, v: Verdict, p?: Planned) => {
    results.set(sku, {
      sku,
      status: v.status,
      detail: v.detail,
      shop,
      price: v.log?.price != null ? String(v.log.price) : (p?.price ?? ''),
      strikePrice: v.log?.oldPrice != null ? String(v.log.oldPrice) : (p?.strike ?? ''),
    })
  }
  let remaining = [...skus]
  /** Clicked "确定上架到Ozon" but not yet checked against the ERP's records. */
  let submitting: string[] = []
  let rehearsed = false
  let failure: unknown = null

  try {
    for (let round = 1; remaining.length > 0; round++) {
      if (round > 1) {
        await env.page.reload({ waitUntil: 'domcontentloaded' })
        await env.page.locator(MAIN_ROWS).first().waitFor({ timeout: env.timeout }).catch(() => undefined)
      }
      await filterUnlisted(env, a.settle)
      await widenPage(env, a.settle)
      let ticked = await tickTargets(env, remaining, a.settle)
      if (ticked.length === 0) {
        for (const sku of remaining) {
          await searchBySku(env, sku, a.settle)
          ticked = await tickTargets(env, [sku], a.settle)
          if (ticked.length) break
        }
      }
      if (ticked.length === 0) {
        env.log('warn', `第 ${round} 轮在“未上架”列表里没有找到：${remaining.join('、')}`)
        break
      }

      // Without a way to check the result there is no point doing something that cannot be undone.
      const baseline = real ? await baselineOf(env, ticked) : new Map<string, number>()

      await env.page.locator('button.ant-btn-primary:has-text("批量上架")').first().click()
      const planned = await fillDialog(env, ticked, { shop, warehouse, stock, priceFactor, strikeFactor })
      await env.shot(`listing-form-${round}`)

      await dismissNotifications(env.page)
      await env.page.locator(`${DIALOG} button`).filter({ hasText: finalLabel }).first().click()
      if (real) submitting = ticked
      await env.page.locator(DIALOG).first().waitFor({ state: 'hidden', timeout: 15_000 })
      await env.sleep(a.settle)
      await env.shot(`after-listing-${round}`)

      if (!real) {
        for (const sku of ticked) finish(sku, { status: '演练未提交', detail: '最后点的是“取 消”，没有提交任何东西' }, planned.get(sku))
        remaining = remaining.filter((s) => !ticked.includes(s))
        rehearsed = true
        break
      }
      const verdicts = await confirmListed(env, ticked, baseline, { timeout: a.verifyTimeout, interval: a.verifyInterval })
      for (const sku of ticked) finish(sku, verdicts.get(sku) as Verdict, planned.get(sku))
      submitting = []
      remaining = remaining.filter((s) => !ticked.includes(s))
      env.log('info', `第 ${round} 轮：${ticked.map((s) => `${s} ${results.get(s)?.status}`).join('；')}`)
      if (ticked.some((sku) => !FINE.includes(results.get(sku)!.status))) {
        for (const sku of remaining) finish(sku, { status: '未提交', detail: '本组有商品上架失败或结果未确认，已停止后续提交' })
        remaining = []
        break
      }
    }

    for (const sku of remaining) {
      // A rehearsal stops after its first batch; the SKUs it did not reach are not a problem. Anything else is looked up.
      const v: Verdict = rehearsed
        ? { status: '演练未提交', detail: '演练只处理第一批，这个 SKU 没有勾选' }
        : await lookUp(env, sku, a.settle)
      finish(sku, v)
    }
  } catch (e) {
    failure = e
    const why = errMsg(e).split('\n')[0]
    for (const sku of submitting) finish(sku, { status: '未确认', detail: `点了确定之后出错，不知道有没有上架成功：${clip(why, 160)}` })
    for (const sku of skus) if (!results.has(sku)) finish(sku, { status: '未提交', detail: clip(why, 200) })
  }

  for (const sku of skus) {
    const r = results.get(sku)
    if (r) env.addItem({ ...r })
  }
  if (failure) throw failure

  const bad = [...results.values()].filter((r) => !FINE.includes(r.status))
  const summary = [...results.values()].reduce<Record<string, number>>((m, r) => ({ ...m, [r.status]: (m[r.status] ?? 0) + 1 }), {})
  env.log('info', `结果：${Object.entries(summary).map(([k, v]) => `${k} ${v}`).join('，')}`)
  if (bad.length > 0) {
    throw new Error(`有 ${bad.length} 个 SKU 没有上架成功：${bad.slice(0, 5).map((r) => `${r.sku} ${r.status}`).join('；')}${bad.length > 5 ? '…' : ''}`)
  }
}
