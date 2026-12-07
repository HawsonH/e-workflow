import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Browser, BrowserContext, Page } from 'playwright'
import { newContext, recordingDir } from './browser'
import { parseAmount, scaleAmount } from './amount'
import { runErpList } from './erp-listing'
import { extractRows, keyOf, type Row } from './extract'
import { expand, prepareTask } from './inputs'
import type { RunFiles } from './output'
import type { Paths } from './paths'
import { buildPlan, type Collect, type Step, type Task } from './schema'
import { abortableSleep, errMsg } from './util'

export type RunEvent =
  | { type: 'log'; level: 'info' | 'warn' | 'error'; message: string }
  | { type: 'progress'; items: number; pages: number; errors: number }

export interface RunOptions {
  files: RunFiles
  paths: Paths
  browser: Browser
  signal: AbortSignal
  maxPages?: number
  maxItems?: number
  /** Values for the task's declared inputs. Missing ones fall back to the defaults. */
  inputs?: Record<string, string>
  onEvent?: (e: RunEvent) => void
  /** Called with the page a person can watch, and with null when it is gone. */
  onPage?: (page: Page | null) => void
}

export interface RunResult {
  status: 'succeeded' | 'failed' | 'cancelled'
  items: number
  pages: number
  errors: number
  error?: string
}

class Cancelled extends Error {
  constructor() {
    super('cancelled')
  }
}

interface Ctx {
  task: Task
  inputs: Record<string, string>
  opts: RunOptions
  files: RunFiles
  context: BrowserContext
  page: Page
  signal: AbortSignal
  stats: { items: number; pages: number; errors: number }
  seen: Set<string>
  inflight: number
  navCount: number
  shots: number
}

const rand = (lo: number, hi: number) => lo + Math.random() * Math.max(0, hi - lo)
const firstLine = (s: string) => s.split('\n')[0]

function log(ctx: Ctx, level: 'info' | 'warn' | 'error', message: string) {
  ctx.opts.onEvent?.({ type: 'log', level, message })
}

function progress(ctx: Ctx) {
  ctx.opts.onEvent?.({ type: 'progress', ...ctx.stats })
}

function checkAbort(ctx: Ctx) {
  if (ctx.signal.aborted) throw new Cancelled()
}

/** Pause between navigations so a site is not hit in a tight loop. */
async function politeDelay(ctx: Ctx) {
  ctx.navCount++
  if (ctx.navCount <= 1) return
  const [lo, hi] = ctx.task.limits.delay
  await abortableSleep(rand(lo, hi), ctx.signal)
  checkAbort(ctx)
}

async function withRetries<T>(ctx: Ctx, label: string, fn: () => Promise<T>): Promise<T> {
  const max = ctx.task.limits.retries
  for (let attempt = 0; ; attempt++) {
    checkAbort(ctx)
    try {
      return await fn()
    } catch (e) {
      if (ctx.signal.aborted) throw new Cancelled()
      if (attempt >= max) throw e
      log(ctx, 'warn', `${label} failed (${attempt + 1}/${max + 1}): ${firstLine(errMsg(e))}. Retrying`)
      await abortableSleep(1000 * 2 ** attempt, ctx.signal)
    }
  }
}

/** `fill` values may use ${input.*} and ${env.*}; both are expanded in one pass so a value is never read as a placeholder. */
function interpolate(ctx: Ctx, v: string): string {
  return expand(v, { inputs: ctx.inputs, env: true })
}

export { parseAmount, scaleAmount }

async function snapshot(ctx: Ctx, page: Page, name: string) {
  try {
    await page.screenshot({ path: ctx.files.artifactPath('screenshots', `${name}.png`), fullPage: true, timeout: 8000 })
    writeFileSync(ctx.files.artifactPath('html', `${name}.html`), await page.content())
  } catch {
    /* the page may already be closed */
  }
}

/* ------------------------------------------------------------------ steps */

async function execStep(ctx: Ctx, step: Step, index: number): Promise<void> {
  const { page, task } = ctx
  const label = `step ${index + 1} (${step.action})`
  switch (step.action) {
    case 'goto': {
      const a = step.args
      const url = typeof a === 'string' ? a : a.url
      const waitUntil = typeof a === 'string' ? 'domcontentloaded' : (a.waitUntil ?? 'domcontentloaded')
      await withRetries(ctx, label, async () => {
        await politeDelay(ctx)
        const res = await page.goto(url, { waitUntil })
        log(ctx, 'info', `goto ${url} -> ${res?.status() ?? 'no response'}`)
      })
      return
    }
    case 'click': {
      const a = typeof step.args === 'string' ? { selector: step.args } : step.args
      const optional = 'optional' in a && a.optional === true
      const nth = 'nth' in a ? a.nth : undefined
      const timeout = 'timeout' in a ? a.timeout : undefined
      await withRetries(ctx, label, async () => {
        const loc = page.locator(a.selector).nth(nth ?? 0)
        if (optional && (await loc.count()) === 0) {
          log(ctx, 'info', `click skipped, "${a.selector}" not present`)
          return
        }
        await loc.click({ timeout })
        log(ctx, 'info', `click ${a.selector}`)
      })
      return
    }
    case 'fill': {
      const { selector, value } = step.args
      const text = interpolate(ctx, value)
      await withRetries(ctx, label, () => page.locator(selector).first().fill(text))
      log(ctx, 'info', `fill ${selector}`)
      return
    }
    case 'press': {
      const { selector, key } = step.args
      await withRetries(ctx, label, () =>
        selector ? page.locator(selector).first().press(key) : page.keyboard.press(key),
      )
      log(ctx, 'info', `press ${key}`)
      return
    }
    case 'select': {
      const { selector, value } = step.args
      await withRetries(ctx, label, () => page.locator(selector).first().selectOption(value))
      log(ctx, 'info', `select ${selector} = ${value}`)
      return
    }
    case 'wait': {
      await abortableSleep(step.args, ctx.signal)
      checkAbort(ctx)
      return
    }
    case 'waitFor': {
      const a = typeof step.args === 'string' ? { selector: step.args } : step.args
      const state = 'state' in a ? a.state : undefined
      const timeout = 'timeout' in a ? a.timeout : undefined
      await withRetries(ctx, label, () => page.locator(a.selector).first().waitFor({ state, timeout }))
      log(ctx, 'info', `waitFor ${a.selector}`)
      return
    }
    case 'scroll': {
      const a = typeof step.args === 'string' ? { to: step.args } : step.args
      const to = a.to ?? 'bottom'
      const times = 'times' in a && a.times ? a.times : 1
      const delay = 'delay' in a && a.delay !== undefined ? a.delay : 500
      const selector = 'selector' in a ? a.selector : undefined
      for (let i = 0; i < times; i++) {
        checkAbort(ctx)
        await page.evaluate(
          ({ to, selector }) => {
            const el = selector ? document.querySelector(selector) : null
            if (el) el.scrollTop = to === 'top' ? 0 : el.scrollHeight
            else window.scrollTo(0, to === 'top' ? 0 : document.documentElement.scrollHeight)
          },
          { to, selector },
        )
        if (delay > 0) await abortableSleep(delay, ctx.signal)
      }
      log(ctx, 'info', `scroll ${to} x${times}`)
      return
    }
    case 'screenshot': {
      const a = typeof step.args === 'string' ? { name: step.args } : step.args
      const base = a.name ?? `shot-${++ctx.shots}`
      const file = ctx.files.artifactPath('screenshots', base.toLowerCase().endsWith('.png') ? base : `${base}.png`)
      await page.screenshot({ path: file, fullPage: 'fullPage' in a ? a.fullPage === true : false })
      log(ctx, 'info', `screenshot ${base}`)
      return
    }
    case 'download': {
      const { click, saveAs } = step.args
      const [download] = await Promise.all([page.waitForEvent('download'), page.locator(click).first().click()])
      const name = saveAs ?? download.suggestedFilename()
      await download.saveAs(ctx.files.artifactPath('downloads', name))
      log(ctx, 'info', `downloaded ${name}`)
      return
    }
    case 'eval': {
      const result = await page.evaluate(step.args)
      log(ctx, 'info', `eval -> ${JSON.stringify(result)?.slice(0, 200)}`)
      return
    }
    case 'collect': {
      await runCollect(ctx, step.args)
      return
    }
    case 'clickEach': {
      const { row, condition, equals, target, confirm, maxRows, required } = step.args
      const acted = await withRetries(ctx, label, () =>
        page.evaluate(
          ({ row, condition, equals, target, maxRows }) => {
            const rows = Array.from(document.querySelectorAll(row)).slice(0, maxRows)
            let acted = 0
            for (const r of rows) {
              const condEl = r.querySelector(condition)
              const text = (condEl?.textContent ?? '').trim()
              if (!equals.includes(text)) continue
              const targetEl = r.querySelector(target) as HTMLElement | null
              if (!targetEl) continue
              targetEl.click()
              acted++
            }
            return acted
          },
          { row, condition, equals, target, maxRows },
        ),
      )
      log(ctx, 'info', `clickEach ${row}: matched ${acted} row(s) where ${condition} is ${equals.join('/')}`)
      if (required && acted === 0) throw new Error(`no row matched ${condition} = ${equals.join('/')}, nothing was ticked`)
      if (confirm && acted > 0) {
        await withRetries(ctx, `${label} confirm`, () => page.locator(confirm).first().click())
        log(ctx, 'info', `clickEach confirm ${confirm}`)
      }
      return
    }
    case 'fillScaled': {
      const { selector, from, decimals } = step.args
      const factor = typeof step.args.factor === 'number' ? step.args.factor : Number(interpolate(ctx, step.args.factor).trim())
      if (!Number.isFinite(factor) || factor <= 0 || factor > 1000) throw new Error('fillScaled: factor must be a number above 0 and at most 1000')
      await withRetries(ctx, label, async () => {
        const shown = (await page.locator(from).first().textContent({ timeout: task.limits.timeout })) ?? ''
        const amount = parseAmount(shown)
        if (amount === null) throw new Error(`fillScaled: no amount found in "${from}" (text: "${firstLine(shown.trim()).slice(0, 40)}")`)
        const value = scaleAmount(amount, factor, decimals)
        await page.locator(selector).first().fill(value)
        log(ctx, 'info', `fillScaled ${amount} x ${factor} = ${value} -> ${selector}`)
      })
      return
    }
    case 'erpList': {
      const a = step.args
      // One attempt only: clicking "确定上架到Ozon" twice would list twice, so this step is never retried.
      await runErpList(
        {
          page,
          paths: ctx.opts.paths,
          timeout: task.limits.timeout,
          log: (level, message) => log(ctx, level, message),
          sleep: async (ms) => {
            await abortableSleep(ms, ctx.signal)
            checkAbort(ctx)
          },
          shot: async (name) => {
            await page.screenshot({ path: ctx.files.artifactPath('screenshots', `${name}.png`) }).catch(() => undefined)
          },
          addItem: (row) => {
            ctx.files.appendItem({ ...row, _key: `erp:${String(row.sku)}`, _scrapedAt: new Date().toISOString() })
            ctx.stats.items++
            progress(ctx)
          },
        },
        a,
      )
      return
    }
  }
  void task
}

/* ---------------------------------------------------------------- collect */

function writeItem(ctx: Ctx, row: Row, key: string, pageNo: number, url?: string) {
  const item = { ...row, _key: key, _page: pageNo, ...(url ? { _url: url } : {}), _scrapedAt: new Date().toISOString() }
  ctx.files.appendItem(item)
  ctx.stats.items++
  progress(ctx)
}

function recordError(ctx: Ctx, where: string, message: string, url?: string) {
  ctx.stats.errors++
  ctx.files.appendError({ where, message, url })
  log(ctx, 'warn', `${where}${url ? ` ${url}` : ''}: ${message}`)
  progress(ctx)
}

async function runCollect(ctx: Ctx, c: Collect) {
  const { page, task } = ctx
  const maxPages = ctx.opts.maxPages ?? c.maxPages
  const maxItems = ctx.opts.maxItems ?? task.limits.maxItems
  const keyField = c.key ?? c.detail?.urlField ?? ''
  const full = () => maxItems !== undefined && ctx.stats.items + ctx.inflight >= maxItems

  let pageNo = 0
  for (;;) {
    checkAbort(ctx)
    pageNo++
    const rows = await withRetries(ctx, `list page ${pageNo}`, async () => {
      await page.waitForSelector(c.list, { state: 'attached', timeout: task.limits.timeout })
      return extractRows(page, c.list, c.fields)
    })
    ctx.stats.pages++

    const fresh: { key: string; row: Row }[] = []
    for (const row of rows) {
      const key = keyOf(row, keyField)
      if (ctx.seen.has(key)) continue
      ctx.seen.add(key)
      fresh.push({ key, row })
    }
    log(ctx, 'info', `list page ${pageNo}: ${rows.length} rows, ${fresh.length} new`)
    progress(ctx)

    if (c.detail) {
      await runDetails(ctx, c, fresh, pageNo, full)
    } else {
      for (const { key, row } of fresh) {
        if (full()) break
        writeItem(ctx, row, key, pageNo)
      }
    }

    if (full()) {
      log(ctx, 'info', `maxItems (${maxItems}) reached`)
      return
    }
    if (pageNo >= maxPages) {
      log(ctx, 'info', `maxPages (${maxPages}) reached`)
      return
    }
    if (!c.next || !(await goNext(ctx, c))) return
  }
}

async function goNext(ctx: Ctx, c: Collect): Promise<boolean> {
  const { page, task } = ctx
  const next = page.locator(c.next as string).first()
  if ((await next.count()) === 0 || !(await next.isVisible()) || (await next.isDisabled().catch(() => false))) {
    log(ctx, 'info', 'no further page')
    return false
  }
  // Any change in the first rows or the row count means the next page arrived. Written inline
  // because the function is serialised into the browser and must not use outer helpers.
  const before = await page.evaluate((list) => {
    const els = Array.from(document.querySelectorAll(list))
    return els.length + '#' + els.slice(0, 5).map((e) => (e.textContent || '').trim()).join('\u0001')
  }, c.list)
  await politeDelay(ctx)
  await next.click({ timeout: task.limits.timeout })
  try {
    await page.waitForFunction(
      ({ list, before }) => {
        const els = Array.from(document.querySelectorAll(list))
        return els.length + '#' + els.slice(0, 5).map((e) => (e.textContent || '').trim()).join('\u0001') !== before
      },
      { list: c.list, before },
      { timeout: task.limits.timeout },
    )
  } catch (e) {
    checkAbort(ctx)
    log(ctx, 'info', 'the next click did not change the list, stopping here')
    return false
  }
  return true
}

async function runDetails(
  ctx: Ctx,
  c: Collect,
  batch: { key: string; row: Row }[],
  pageNo: number,
  full: () => boolean,
) {
  const detail = c.detail!
  let cursor = 0
  const worker = async () => {
    for (;;) {
      checkAbort(ctx)
      if (full() || cursor >= batch.length) return
      const { key, row } = batch[cursor++]
      const url = row[detail.urlField]
      if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
        recordError(ctx, 'detail', `list field "${detail.urlField}" is not an absolute http(s) URL`, String(url ?? ''))
        continue
      }
      ctx.inflight++
      const p = await ctx.context.newPage()
      try {
        await withRetries(ctx, `detail ${url}`, async () => {
          await politeDelay(ctx)
          await p.goto(url, { waitUntil: 'domcontentloaded' })
          if (detail.waitFor) await p.waitForSelector(detail.waitFor, { timeout: ctx.task.limits.timeout })
        })
        const [d] = await extractRows(p, null, detail.fields)
        const merged: Row = { ...row }
        for (const [k, v] of Object.entries(d ?? {})) if (v != null || !(k in merged)) merged[k] = v
        writeItem(ctx, merged, key, pageNo, url)
      } catch (e) {
        if (e instanceof Cancelled) throw e
        ctx.seen.delete(key)
        recordError(ctx, 'detail', firstLine(errMsg(e)), url)
        await snapshot(ctx, p, `detail-error-${ctx.stats.errors}`)
      } finally {
        ctx.inflight--
        await p.close().catch(() => undefined)
      }
    }
  }
  const n = Math.min(ctx.task.limits.detailConcurrency, Math.max(1, batch.length))
  await Promise.all(Array.from({ length: n }, worker))
}

/* -------------------------------------------------------------------- run */

export async function runTask(task: Task, opts: RunOptions): Promise<RunResult> {
  const { files, paths, signal } = opts
  if (task.sheet) throw new Error('a "sheet" task reads a spreadsheet and has no page to run; use runSheetTask')
  files.init()

  // Fails before any browser work when a required input has no value or an address turns out invalid.
  const prepared = prepareTask(task, opts.inputs)
  task = prepared.task

  const profilePath = task.profile ? join(paths.profiles, `${task.profile}.json`) : undefined
  const context = await newContext(opts.browser, {
    storageState: profilePath && existsSync(profilePath) ? profilePath : undefined,
    recordVideoDir: recordingDir(files.dir),
  })
  context.setDefaultTimeout(task.limits.timeout)
  context.setDefaultNavigationTimeout(task.limits.timeout)
  context.on('page', (p) => p.on('dialog', (d) => void d.accept().catch(() => undefined)))
  const onAbort = () => void context.close().catch(() => undefined)
  signal.addEventListener('abort', onAbort, { once: true })

  const existing = files.readItems()
  const page = await context.newPage()
  const ctx: Ctx = {
    task,
    inputs: prepared.inputs,
    opts,
    files,
    context,
    page,
    signal,
    stats: { items: existing.length, pages: 0, errors: 0 },
    seen: new Set(existing.map((i) => i._key).filter((k): k is string => typeof k === 'string')),
    inflight: 0,
    navCount: 0,
    shots: 0,
  }

  if (task.profile && !profilePath) log(ctx, 'warn', 'profile is set but has no path')
  else if (task.profile && !existsSync(profilePath as string)) {
    log(ctx, 'warn', `profile "${task.profile}" has no saved login yet, continuing without it`)
  }
  if (existing.length > 0) log(ctx, 'info', `resuming with ${existing.length} items already saved`)

  opts.onPage?.(page)
  let result: RunResult
  try {
    const plan = buildPlan(task)
    for (let i = 0; i < plan.length; i++) {
      checkAbort(ctx)
      try {
        await execStep(ctx, plan[i], i)
      } catch (e) {
        if (e instanceof Cancelled || signal.aborted) throw new Cancelled()
        await snapshot(ctx, page, `failure-step-${i + 1}`)
        throw new Error(`step ${i + 1} (${plan[i].action}) failed: ${firstLine(errMsg(e))}`)
      }
    }
    await page.screenshot({ path: files.artifactPath('screenshots', 'final.png') }).catch(() => undefined)
    result = { status: 'succeeded', ...ctx.stats }
  } catch (e) {
    if (e instanceof Cancelled || signal.aborted) {
      result = { status: 'cancelled', ...ctx.stats }
    } else {
      log(ctx, 'error', errMsg(e))
      result = { status: 'failed', ...ctx.stats, error: firstLine(errMsg(e)) }
    }
  } finally {
    signal.removeEventListener('abort', onAbort)
    opts.onPage?.(null)
    await context.close().catch(() => undefined)
    files.finalizeCsv()
  }
  return result
}
