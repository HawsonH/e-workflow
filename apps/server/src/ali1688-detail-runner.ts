import { join } from 'node:path'
import type { BrowserContext, Page } from 'playwright'
import { waitOut1688Verify } from './ali1688-common'
import { launchPersistentBrowserContext, recordingDir, resolveExtensionBrowser } from './browser'
import { prepareTask } from './inputs'
import type { RunFiles } from './output'
import { fromRoot, type Paths } from './paths'
import type { RunEvent, RunResult } from './runner'
import type { Ali1688DetailSpec, Task } from './schema'
import { abortableSleep, errMsg } from './util'

export interface Ali1688DetailRunOptions {
  files: RunFiles
  paths: Paths
  signal: AbortSignal
  inputs?: Record<string, string>
  onEvent?: (e: RunEvent) => void
  onPage?: (page: Page | null) => void
}

/** One product's basic info plus its SKU/spec table, read off a 1688 detail page. */
export interface Ali1688DetailRow {
  url: string
  offerId: string | null
  title: string | null
  priceTiers: string
  moq: string | null
  sales: string | null
  shopName: string | null
  shopUrl: string | null
  mainImage: string | null
  skuProps: string
  skus: string
}

function offerIdOf(url: string): string | null {
  return /\/offer\/(\d+)\.html/i.exec(url)?.[1] ?? null
}

/** True for a 1688 search-by-image or keyword result/listing page, as opposed to a single offer's detail page. */
export function isResultPage(url: string): boolean {
  return /\/(youyuan|image_search|offer_search)/i.test(url) && !/\/offer\/\d+\.html/i.test(url)
}

/** Expands a result page into up to `maxItems` detail-page URLs, by reading its offer card links. */
export async function expandResultPage(page: Page, url: string, maxItems: number): Promise<string[]> {
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  const hrefs = await page.evaluate(() => Array.from(document.querySelectorAll('a[href*="/offer/"]')).map((a) => (a as HTMLAnchorElement).href))
  const seen = new Set<string>()
  const out: string[] = []
  for (const href of hrefs) {
    const id = offerIdOf(href)
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(href.split('?')[0])
    if (out.length >= maxItems) break
  }
  return out
}

/** Reads the basic fields, price tiers and SKU/spec table off a 1688 offer detail page already loaded in `page`. */
export async function readDetail(page: Page, url: string): Promise<Ali1688DetailRow> {
  return page.evaluate((url) => {
    const text = (el: Element | null) => el?.textContent?.trim() ?? null
    const title = text(document.querySelector('h1, .d-title, [class*="title" i]'))
    const moqEl = document.querySelector('[class*="moq" i], [class*="amount-range" i]')
    const moq = text(moqEl)
    const salesEl = Array.from(document.querySelectorAll('*')).find((el) => /成交|月销/.test(el.textContent ?? '') && el.children.length === 0)
    const sales = text(salesEl ?? null)
    const shopNameEl = document.querySelector('[class*="company-name" i], [class*="shop-name" i], a[href*="winport.1688.com"]')
    const shopName = text(shopNameEl)
    const shopUrl = (shopNameEl?.closest('a') as HTMLAnchorElement | null)?.href ?? (shopNameEl as HTMLAnchorElement | null)?.href ?? null
    const mainImg = document.querySelector('[class*="main-image" i] img, .detail-gallery img') as HTMLImageElement | null
    const mainImage = mainImg?.src ?? null

    const tiers: { range: string; price: string }[] = []
    document.querySelectorAll('[class*="price-range" i] li, [class*="ladder" i] li, [class*="price-tier" i] tr').forEach((row) => {
      const cells = Array.from(row.querySelectorAll('span, td')).map((c) => c.textContent?.trim() ?? '')
      if (cells.length >= 2 && cells[0]) tiers.push({ range: cells[0], price: cells[1] })
    })

    const props: Record<string, string> = {}
    document.querySelectorAll('[class*="attributes" i] li, [class*="prop-list" i] li').forEach((li) => {
      const label = li.querySelector('[class*="label" i], .obj-left')?.textContent?.trim()
      const value = li.querySelector('[class*="value" i], .obj-right')?.textContent?.trim() ?? li.textContent?.trim()
      if (label && value) props[label] = value
    })

    const skus: { spec: string; price: string }[] = []
    document.querySelectorAll('[class*="sku-row" i], [class*="sku-item" i], table[class*="sku" i] tr').forEach((row) => {
      const spec = row.querySelector('[class*="spec" i], [class*="name" i]')?.textContent?.trim()
      const price = row.querySelector('[class*="price" i]')?.textContent?.trim()
      if (spec) skus.push({ spec, price: price ?? '' })
    })

    return {
      url,
      offerId: /\/offer\/(\d+)\.html/i.exec(url)?.[1] ?? null,
      title,
      priceTiers: JSON.stringify(tiers),
      moq,
      sales,
      shopName,
      shopUrl,
      mainImage,
      skuProps: JSON.stringify(props),
      skus: JSON.stringify(skus),
    }
  }, url)
}

/**
 * Reads one or more 1688 URLs: a detail-page URL is read as-is, a result-page URL (search-by-image or
 * keyword) is expanded into up to `maxItems` of its offer links first. Runs sequentially in one page
 * with a delay between requests, same shape as runPluginCallTask's call loop; a URL that fails to load
 * or parse is recorded as an error and the rest still run.
 */
export async function runAli1688DetailTask(task: Task, opts: Ali1688DetailRunOptions): Promise<RunResult> {
  const { files, paths, signal } = opts
  const spec = task.ali1688Detail
  if (!spec) throw new Error('this task has no "ali1688Detail" block')
  files.init()

  const prepared = prepareTask(task, opts.inputs)
  const specResolved = prepared.task.ali1688Detail as Ali1688DetailSpec

  const log = (level: 'info' | 'warn' | 'error', message: string) => opts.onEvent?.({ type: 'log', level, message })
  const progress = (items: number, errors: number) => opts.onEvent?.({ type: 'progress', items, pages: 1, errors })
  const existingKeys = files.loadKeys()
  const stats = { items: files.readItems().length, errors: 0 }

  const inputUrls = specResolved.urls
    .split(specResolved.separator)
    .map((s) => s.trim())
    .filter(Boolean)
  if (inputUrls.length === 0) {
    const message = '没有可爬取的链接'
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
    const message = errMsg(e).split('\n')[0]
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

  let cancelled = false
  let failure: string | undefined
  try {
    checkAbort()
    const detailUrls: string[] = []
    for (const u of inputUrls) {
      checkAbort()
      if (isResultPage(u)) {
        log('info', `展开结果页: ${u}`)
        await page.goto(u, { waitUntil: 'domcontentloaded' })
        await waitOut1688Verify(page, log, specResolved.limits.antibotTimeout, signal)
        const expanded = await expandResultPage(page, u, specResolved.maxItems)
        log('info', `结果页展开为 ${expanded.length} 个商品`)
        detailUrls.push(...expanded)
      } else {
        detailUrls.push(u)
      }
    }

    for (const url of detailUrls) {
      checkAbort()
      if (existingKeys.has(url)) continue
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded' })
        await waitOut1688Verify(page, log, specResolved.limits.antibotTimeout, signal)
        checkAbort()
        const row = await readDetail(page, url)
        files.appendItem({ ...row, source: url, _key: url, _scrapedAt: new Date().toISOString() })
        stats.items++
        log('info', `已读取: ${row.title ?? url}`)
      } catch (e) {
        if (errMsg(e) === '__cancelled__' || signal.aborted) throw e
        stats.errors++
        const message = errMsg(e).split('\n')[0]
        files.appendError({ where: url, message, url })
        log('warn', `读取失败: ${url}（${message}）`)
      }
      progress(stats.items, stats.errors)
      await abortableSleep(specResolved.delayMs, signal)
    }

    if (stats.items === 0 && stats.errors > 0) failure = '所有链接都读取失败'
  } catch (e) {
    if (errMsg(e) === '__cancelled__' || signal.aborted) cancelled = true
    else {
      stats.errors++
      failure = errMsg(e).split('\n')[0]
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
