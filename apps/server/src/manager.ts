import { EventEmitter } from 'node:events'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { rename, writeFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { Browser, BrowserContext, Page } from 'playwright'
import { launchBrowser, launchPersistentBrowserContext, newContext } from './browser'
import { type RunRow, type RunStatus, Store, type Trigger } from './db'
import { InputError, prepareTask } from './inputs'
import { RunFiles } from './output'
import { type Paths, safeFile, SAFE_NAME } from './paths'
import { runTask, type RunEvent } from './runner'
import type { Task } from './schema'
import { runSheetTask } from './sheet-runner'
import { runSheetImagesTask } from './sheet-images-runner'
import { runOzonTask } from './ozon-runner'
import { runOzonImageTask } from './ozon-image-runner'
import { runPluginCallTask } from './plugin-runner'
import { runPriceMatchTask } from './price-match-runner'
import { runSheetMergeTask } from './sheet-merge-runner'
import { runAli1688PriceMatchTask } from './ali1688-price-match-runner'
import { SkuDatabase } from './sku-db'
import { runSkuCheck, runSkuRecord } from './sku-runner'
import { runAli1688ImageTask } from './ali1688-image-runner'
import { runAli1688DetailTask } from './ali1688-detail-runner'
import { runOzonSellerTask } from './ozon-seller-runner'
import { runPricingTask } from './pricing-runner'
import { runLotmiOrders, runOrderCost } from './lotmi-orders-runner'
import { TaskLibrary } from './tasks'
import { errMsg, HttpError, newRunId } from './util'
import { exportListedProducts } from './listing-export'
import { markPersistentLoginVerified } from './logins'

export interface EnqueueOptions {
  file: string
  trigger: Trigger
  headless?: boolean
  maxPages?: number
  maxItems?: number
  /** Values for the task's declared inputs; missing ones use the defaults. */
  inputs?: Record<string, string>
  skuSource?: string
}

export interface LogEntry {
  ts: number
  level: string
  message: string
}

interface Job {
  id: string
  file: string
  task: Task
  headless: boolean
  maxPages?: number
  maxItems?: number
  inputs: Record<string, string>
  controller: AbortController
  skuSource?: string
  profile: string | null
}

/** Persistent Chromium profiles cannot be opened by two contexts at the same time. */
function persistentProfile(task: Task): string | null {
  return task.ozon?.profile ?? task.ozonImage?.profile ?? task.pluginCall?.profile ?? task.priceMatch?.profile ??
    task.ali1688PriceMatch?.profile ?? task.ali1688Image?.profile ?? task.ali1688Detail?.profile ??
    task.ozonSeller?.profile ?? task.lotmiOrders?.profile ?? null
}

/** One shared Chromium per mode, started on first use and closed when the last user leaves. */
class BrowserPool {
  private entries = new Map<boolean, { browser: Promise<Browser>; refs: number }>()

  constructor(private readonly edge = false) {}

  async acquire(headless: boolean): Promise<Browser> {
    let e = this.entries.get(headless)
    if (!e) {
      const browser = launchBrowser({ headless, edge: this.edge })
      const entry = { browser, refs: 0 }
      e = entry
      this.entries.set(headless, entry)
      browser
        .then((b) =>
          b.on('disconnected', () => {
            if (this.entries.get(headless) === entry) this.entries.delete(headless)
          }),
        )
        .catch(() => {
          if (this.entries.get(headless) === entry) this.entries.delete(headless)
        })
    }
    e.refs++
    try {
      return await e.browser
    } catch (err) {
      e.refs--
      throw err
    }
  }

  release(headless: boolean, browser: Browser): void {
    const e = this.entries.get(headless)
    if (!e) return
    e.refs--
    if (e.refs <= 0) {
      this.entries.delete(headless)
      void browser.close().catch(() => undefined)
    }
  }

  async closeAll(): Promise<void> {
    const all = [...this.entries.values()]
    this.entries.clear()
    await Promise.all(all.map((e) => e.browser.then((b) => b.close()).catch(() => undefined)))
  }
}

export interface Session {
  id: string
  url: string
  profile: string | null
  createdAt: string
  lastUsed: number
  savedAt: string | null
  saveError: string | null
  browser: Browser | null
  context: BrowserContext
  page: Page
}

const MAX_SESSIONS = 3
const SESSION_IDLE_MS = 30 * 60_000

/** Save open origins through CDP without Playwright opening foreground pages for previously visited origins. */
async function quietStorageState(context: BrowserContext, previousFile: string): Promise<Awaited<ReturnType<BrowserContext['storageState']>>> {
  type State = Awaited<ReturnType<BrowserContext['storageState']>>
  let previous: State = { cookies: [], origins: [] }
  try { previous = JSON.parse(readFileSync(previousFile, 'utf8')) as State } catch { /* first save */ }
  const origins = new Map((previous.origins ?? []).map((entry) => [entry.origin, entry]))
  for (const page of context.pages()) {
    if (page.isClosed()) continue
    const seen = new Set<string>()
    for (const frame of page.frames()) {
      try { const origin = new URL(frame.url()).origin; if (origin !== 'null') seen.add(origin) } catch { /* non-web frame */ }
    }
    if (!seen.size) continue
    const cdp = await context.newCDPSession(page)
    try {
      await cdp.send('DOMStorage.enable')
      for (const origin of seen) {
        try {
          const { entries } = await cdp.send('DOMStorage.getDOMStorageItems', { storageId: { securityOrigin: origin, isLocalStorage: true } })
          origins.set(origin, { origin, localStorage: entries.map(([name, value]) => ({ name, value })) })
        } catch { /* Preserve the last saved value if a frame navigated or is inaccessible. */ }
      }
    } finally { await cdp.detach().catch(() => undefined) }
  }
  return { cookies: await context.cookies(), origins: [...origins.values()] }
}

export class Manager {
  readonly events = new EventEmitter()
  private pool = new BrowserPool()
  private loginPool = new BrowserPool(true)
  private queue: Job[] = []
  private active = new Map<string, Job>()
  private pages = new Map<string, Page>()
  private sessions = new Map<string, Session>()
  private sessionSaves = new Map<string, Promise<void>>()
  private profileChecks = new Map<string, Promise<string | null>>()
  private openingProfiles = new Set<string>()
  private stopping = false
  private sweeper: NodeJS.Timeout
  readonly sku: SkuDatabase

  constructor(
    readonly paths: Paths,
    readonly store: Store,
    readonly tasks: TaskLibrary,
    readonly concurrency = 2,
  ) {
    this.sku = new SkuDatabase(store)
    this.sku.importHistory(paths)
    this.events.setMaxListeners(100)
    this.sweeper = setInterval(() => void this.sweepSessions(), 10_000)
    this.sweeper.unref()
  }

  filesOf(id: string): RunFiles {
    return new RunFiles(safeFile(this.paths.runs, id, SAFE_NAME))
  }

  /* ------------------------------------------------------------- runs */

  enqueue(o: EnqueueOptions): RunRow {
    if (this.stopping) throw new HttpError(503, 'server is shutting down')
    const task = this.tasks.load(o.file)
    let inputs: Record<string, string>
    let profile: string | null
    try {
      // Resolve now so a missing value is refused here instead of producing a failed run.
      const prepared = prepareTask(task, o.inputs)
      inputs = prepared.inputs
      profile = persistentProfile(prepared.task)
    } catch (e) {
      if (e instanceof InputError) throw new HttpError(422, e.message)
      throw e
    }
    const headless = o.headless ?? task.headless
    const id = newRunId(task.name)
    this.store.insertRun({
      id,
      task_file: o.file,
      task_name: task.name,
      trigger: o.trigger,
      headless,
      options: { maxPages: o.maxPages, maxItems: o.maxItems, inputs },
    })
    this.filesOf(id).init()
    this.queue.push({ id, file: o.file, task, headless, maxPages: o.maxPages, maxItems: o.maxItems, inputs, profile, skuSource: o.skuSource, controller: new AbortController() })
    this.emitRun(id)
    this.pump()
    return this.store.getRun(id) as RunRow
  }

  /** Re-run a failed or cancelled run in its own folder; items already saved are kept and skipped. */
  resume(id: string): RunRow {
    const row = this.store.getRun(id)
    if (!row) throw new HttpError(404, 'run not found')
    if (row.status !== 'failed' && row.status !== 'cancelled') {
      throw new HttpError(409, `only failed or cancelled runs can resume (this one is ${row.status})`)
    }
    if (this.stopping) throw new HttpError(503, 'server is shutting down')
    const task = this.tasks.load(row.task_file)
    const opts = row.options ? (JSON.parse(row.options) as { maxPages?: number; maxItems?: number; inputs?: Record<string, string> }) : {}
    let inputs: Record<string, string>
    let profile: string | null
    try {
      // The values this run started with. Inputs added to the task since then use their defaults.
      // Inputs removed from the task since then are dropped, and ones added since use their defaults.
      const kept = Object.fromEntries(Object.entries(opts.inputs ?? {}).filter(([k]) => Object.hasOwn(task.inputs, k)))
      const prepared = prepareTask(task, kept)
      inputs = prepared.inputs
      profile = persistentProfile(prepared.task)
    } catch (e) {
      if (e instanceof InputError) throw new HttpError(422, e.message)
      throw e
    }
    this.store.requeueRun(id)
    this.queue.push({
      id,
      file: row.task_file,
      task,
      headless: row.headless === 1,
      maxPages: opts.maxPages,
      maxItems: opts.maxItems,
      inputs,
      profile,
      controller: new AbortController(),
    })
    this.emitRun(id)
    this.pump()
    return this.store.getRun(id) as RunRow
  }

  cancel(id: string): RunRow {
    const row = this.store.getRun(id)
    if (!row) throw new HttpError(404, 'run not found')
    const queued = this.queue.findIndex((j) => j.id === id)
    if (queued >= 0) {
      this.queue.splice(queued, 1)
      this.store.finishRun(id, { status: 'cancelled', items: row.items, pages: row.pages, errors: row.errors })
      this.emitRun(id)
    } else {
      const job = this.active.get(id)
      if (!job) throw new HttpError(409, `run is ${row.status}, nothing to cancel`)
      job.controller.abort()
    }
    return this.store.getRun(id) as RunRow
  }

  remove(id: string): void {
    const row = this.store.getRun(id)
    if (!row) throw new HttpError(404, 'run not found')
    if (row.status === 'queued' || row.status === 'running') throw new HttpError(409, 'cancel the run before deleting it')
    const dir = this.filesOf(id).dir
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
    this.store.deleteRun(id)
  }

  hasPending(file: string): boolean {
    return this.queue.some((j) => j.file === file) || [...this.active.values()].some((j) => j.file === file)
  }

  profileInUse(profile: string): boolean {
    return this.profileChecks.has(profile) || this.openingProfiles.has(profile) || [...this.active.values()].some((job) => job.profile === profile) || [...this.sessions.values()].some((session) => !session.browser && session.profile === profile)
  }

  async checkProfile(profile: string, check: () => Promise<string | null>): Promise<string | null> {
    const runningCheck = this.profileChecks.get(profile)
    if (runningCheck) return runningCheck
    if (this.profileInUse(profile)) return null
    const pending = Promise.resolve().then(check)
    this.profileChecks.set(profile, pending)
    try { return await pending } finally { this.profileChecks.delete(profile); this.pump() }
  }

  private pump(): void {
    while (!this.stopping && this.active.size < this.concurrency && this.queue.length > 0) {
      const occupied = new Set([...this.active.values()].map((job) => job.profile).filter((p): p is string => p !== null))
      for (const profile of this.profileChecks.keys()) occupied.add(profile)
      for (const profile of this.openingProfiles) occupied.add(profile)
      for (const session of this.sessions.values()) if (!session.browser && session.profile) occupied.add(session.profile)
      const index = this.queue.findIndex((candidate) => !candidate.profile || !occupied.has(candidate.profile))
      if (index < 0) return
      const [job] = this.queue.splice(index, 1)
      this.active.set(job.id, job)
      void this.execute(job).finally(() => {
        this.active.delete(job.id)
        this.pump()
      })
    }
  }

  private emitLog(id: string, files: RunFiles, level: string, message: string): void {
    const entry: LogEntry = { ts: Date.now(), level, message }
    files.appendLog(level, message)
    this.events.emit('log', id, entry)
  }

  private emitRun(id: string): void {
    this.events.emit('run', id)
  }

  private async execute(job: Job): Promise<void> {
    const files = this.filesOf(job.id)
    this.store.markRunning(job.id)
    this.emitRun(job.id)
    let browser: Browser | undefined
    let final: { status: RunStatus; items: number; pages: number; errors: number; error?: string } = {
      status: 'failed',
      items: 0,
      pages: 0,
      errors: 0,
    }
    const onEvent = (e: RunEvent) => {
      if (e.type === 'log') this.emitLog(job.id, files, e.level, e.message)
      else {
        this.store.updateProgress(job.id, e)
        this.emitRun(job.id)
      }
    }
    try {
      if (job.task.lotmiOrders) {
        final = await runLotmiOrders(job.task, { files, paths: this.paths, skuDb: this.sku, signal: job.controller.signal, inputs: job.inputs, onEvent, onPage: (p) => { if (p) this.pages.set(job.id, p); else this.pages.delete(job.id); this.events.emit('page', job.id) } })
      } else if (job.task.orderCost) {
        final = await runOrderCost(job.task, { files, paths: this.paths, signal: job.controller.signal, inputs: job.inputs, onEvent })
      } else if (job.task.skuCheck) {
        final = await runSkuCheck(job.task, { files, paths: this.paths, db: this.sku, signal: job.controller.signal, inputs: job.inputs })
      } else if (job.task.skuRecord) {
        final = await runSkuRecord(job.task, { files, paths: this.paths, db: this.sku, signal: job.controller.signal, inputs: job.inputs })
      } else if (job.task.ali1688PriceMatch) {
        final = await runAli1688PriceMatchTask(job.task, { files, paths: this.paths, signal: job.controller.signal, inputs: job.inputs, onEvent, onPage: (p) => { if (p) this.pages.set(job.id, p); else this.pages.delete(job.id); this.events.emit('page', job.id) } })
      } else if (job.task.sheetMerge) {
        final = await runSheetMergeTask(job.task, { files, paths: this.paths, signal: job.controller.signal, inputs: job.inputs })
      } else if (job.task.sheet) {
        // A spreadsheet task only reads a file, so no browser is started for it.
        this.emitLog(job.id, files, 'info', 'run started (spreadsheet)')
        final = await runSheetTask(job.task, { files, paths: this.paths, signal: job.controller.signal, inputs: job.inputs, onEvent })
      } else if (job.task.sheetImages) {
        // A sheetImages task only reads a file, so no browser is started for it either.
        this.emitLog(job.id, files, 'info', 'run started (sheetImages)')
        final = await runSheetImagesTask(job.task, { files, paths: this.paths, signal: job.controller.signal, inputs: job.inputs, onEvent })
      } else if (job.task.ozon) {
        // An ozon task opens its own persistent, extension-loaded Chromium context, not one from the shared pool.
        this.emitLog(job.id, files, 'info', 'run started (ozon)')
        final = await runOzonTask(job.task, {
          files,
          paths: this.paths,
          signal: job.controller.signal,
          inputs: job.inputs,
          onEvent,
          onPage: (p) => {
            if (p) this.pages.set(job.id, p)
            else this.pages.delete(job.id)
            this.events.emit('page', job.id)
          },
        })
      } else if (job.task.pluginCall) {
        // A pluginCall task opens the extension-loaded persistent profile and calls the plugin's own functions.
        this.emitLog(job.id, files, 'info', 'run started (pluginCall)')
        final = await runPluginCallTask(job.task, {
          files,
          paths: this.paths,
          signal: job.controller.signal,
          inputs: job.inputs,
          onEvent,
          onPage: (p) => {
            if (p) this.pages.set(job.id, p)
            else this.pages.delete(job.id)
            this.events.emit('page', job.id)
          },
        })
      } else if (job.task.ozonImage) {
        // An ozonImage task also opens its own persistent Chromium context, to upload one picture and open the result page.
        this.emitLog(job.id, files, 'info', 'run started (ozonImage)')
        final = await runOzonImageTask(job.task, {
          files,
          paths: this.paths,
          signal: job.controller.signal,
          inputs: job.inputs,
          onEvent,
          onPage: (p) => {
            if (p) this.pages.set(job.id, p)
            else this.pages.delete(job.id)
            this.events.emit('page', job.id)
          },
        })
      } else if (job.task.priceMatch) {
        // A priceMatch task also opens its own persistent Chromium context: it searches by image row by
        // row while a person annotates the candidates through the annotate API, so its page stays live too.
        this.emitLog(job.id, files, 'info', 'run started (priceMatch)')
        final = await runPriceMatchTask(job.task, {
          files,
          paths: this.paths,
          signal: job.controller.signal,
          inputs: job.inputs,
          onEvent,
          onPage: (p) => {
            if (p) this.pages.set(job.id, p)
            else this.pages.delete(job.id)
            this.events.emit('page', job.id)
          },
        })
      } else if (job.task.ali1688Image) {
        // An ali1688Image task opens its own persistent Chromium context, uploads a picture to 1688's
        // search-by-image page and leaves the result page open.
        this.emitLog(job.id, files, 'info', 'run started (ali1688Image)')
        final = await runAli1688ImageTask(job.task, {
          files,
          paths: this.paths,
          signal: job.controller.signal,
          inputs: job.inputs,
          onEvent,
          onPage: (p) => {
            if (p) this.pages.set(job.id, p)
            else this.pages.delete(job.id)
            this.events.emit('page', job.id)
          },
        })
      } else if (job.task.ali1688Detail) {
        // An ali1688Detail task also opens its own persistent Chromium context and reads one or more
        // 1688 product pages (or result pages, expanded into their offer links) one by one.
        this.emitLog(job.id, files, 'info', 'run started (ali1688Detail)')
        final = await runAli1688DetailTask(job.task, {
          files,
          paths: this.paths,
          signal: job.controller.signal,
          inputs: job.inputs,
          onEvent,
          onPage: (p) => {
            if (p) this.pages.set(job.id, p)
            else this.pages.delete(job.id)
            this.events.emit('page', job.id)
          },
        })
      } else if (job.task.ozonSeller) {
        // An ozonSeller task also opens its own persistent Chromium context: it logs into seller.ozon.ru,
        // scans the product list for rows to reprice and, in 人工确认 mode, waits on the same review.json
        // mechanism as an ozon task before writing anything back.
        this.emitLog(job.id, files, 'info', 'run started (ozonSeller)')
        final = await runOzonSellerTask(job.task, {
          files,
          paths: this.paths,
          skuDb: this.sku,
          signal: job.controller.signal,
          inputs: job.inputs,
          onEvent,
          onPage: (p) => {
            if (p) this.pages.set(job.id, p)
            else this.pages.delete(job.id)
            this.events.emit('page', job.id)
          },
        })
      } else if (job.task.pricing) {
        // A pricing task only computes from its inputs, so no browser is started for it either.
        this.emitLog(job.id, files, 'info', 'run started (pricing)')
        final = await runPricingTask(job.task, { files, paths: this.paths, signal: job.controller.signal, inputs: job.inputs, onEvent })
      } else {
        this.emitLog(job.id, files, 'info', `run started (${job.headless ? 'headless' : 'visible browser'})`)
        browser = await this.pool.acquire(job.headless)
        final = await runTask(job.task, {
          files,
          paths: this.paths,
          browser,
          signal: job.controller.signal,
          maxPages: job.maxPages,
          maxItems: job.maxItems,
          inputs: job.inputs,
          onEvent,
          onPage: (p) => {
            if (p) this.pages.set(job.id, p)
            else this.pages.delete(job.id)
            this.events.emit('page', job.id)
          },
        })
      }
    } catch (e) {
      const message = errMsg(e).split('\n')[0]
      this.emitLog(job.id, files, 'error', message)
      final = { ...final, error: message }
    } finally {
      if (browser) this.pool.release(job.headless, browser)
      this.pages.delete(job.id)
    }
    this.emitLog(job.id, files, 'info', `run ${final.status}: ${final.items} items, ${final.errors} errors`)
    if (job.skuSource) {
      try { this.sku.record(job.id, files.readItems(), this.filesOf(job.skuSource).readItems()) }
      catch (e) { this.emitLog(job.id, files, 'error', 'SKU 数据库写入失败：' + errMsg(e)); final = { ...final, status: 'failed', error: 'SKU 数据库写入失败：' + errMsg(e) } }
    }
    if (job.task.steps.some((s) => s.action === 'erpList')) {
      try {
        const source = job.skuSource ?? job.inputs.source
        const products = source && SAFE_NAME.test(source) ? this.filesOf(source).readItems() : []
        const count = exportListedProducts(files, files.readItems(), products)
        this.emitLog(job.id, files, 'info', `已导出 ${count} 个确认上架商品：已上架商品.xlsx`)
      } catch (e) {
        this.emitLog(job.id, files, 'error', '上架商品表格导出失败：' + errMsg(e))
        final = { ...final, status: 'failed', error: '上架商品表格导出失败：' + errMsg(e) }
      }
    }
    files.writeMeta({
      id: job.id,
      task: job.file,
      name: job.task.name,
      ...final,
      finishedAt: new Date().toISOString(),
    })
    this.store.finishRun(job.id, final)
    this.emitRun(job.id)
  }

  /* ------------------------------------------------------- live pages */

  /** The page a viewer can watch and drive: a running task's page or an interactive session. */
  livePage(id: string): Page | undefined {
    const s = this.sessions.get(id)
    if (s) {
      s.lastUsed = Date.now()
      // The page that was opened first may be gone (closed in the window) while another tab of the session is still open.
      if (s.page.isClosed()) {
        const open = s.context.pages().filter((p) => !p.isClosed())
        if (open.length > 0) s.page = open[open.length - 1]
      }
      return s.page
    }
    return this.pages.get(id)
  }

  /** True when a running job's own live page should accept clicks/typing from the viewer rather than
   *  being watch-only. An `ozonSeller` run needs this: it can land on seller.ozon.ru's login page or an
   *  antibot challenge and then blocks waiting for a person to clear it by hand in the same window the
   *  "实时画面" shows. Other task kinds stay watch-only (their pages are not meant to be driven live). */
  isInteractiveJob(id: string): boolean {
    const task = this.active.get(id)?.task
    return task?.ozonSeller !== undefined || task?.lotmiOrders !== undefined || task?.ali1688PriceMatch !== undefined
  }

  /* --------------------------------------------------------- sessions */

  listSessions(): Omit<Session, 'browser' | 'context' | 'page'>[] {
    return [...this.sessions.values()].map(({ id, url, profile, createdAt, lastUsed, savedAt, saveError }) => ({
      id,
      url,
      profile,
      createdAt,
      lastUsed,
      savedAt,
      saveError,
    }))
  }

  async openSession(o: { url: string; profile?: string; headless?: boolean }): Promise<Session> {
    if (this.stopping) throw new HttpError(503, 'server is shutting down')
    if (this.sessions.size >= MAX_SESSIONS) throw new HttpError(409, `at most ${MAX_SESSIONS} sessions can be open`)
    const headless = o.headless ?? true
    const profilePath = o.profile ? join(this.paths.profiles, `${o.profile}.json`) : undefined
    const browser = await this.loginPool.acquire(headless)
    let context: BrowserContext | undefined
    try {
      context = await newContext(browser, { storageState: profilePath })
      const page = await context.newPage()
      const id = `s-${Math.random().toString(36).slice(2, 8)}`
      const session: Session = {
        id,
        url: o.url,
        profile: o.profile ?? null,
        createdAt: new Date().toISOString(),
        lastUsed: Date.now(),
        savedAt: null,
        saveError: null,
        browser,
        context,
        page,
      }
      this.sessions.set(id, session)
      context.on('close', () => {
        if (this.sessions.delete(id)) this.loginPool.release(headless, browser)
      })
      await page.goto(o.url, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => undefined)
      return session
    } catch (e) {
      await context?.close().catch(() => undefined)
      this.loginPool.release(headless, browser)
      throw e
    }
  }

  async openPersistentLogin(profile: string, url: string): Promise<Session> {
    if (!SAFE_NAME.test(profile)) throw new HttpError(400, 'invalid profile name')
    if (this.sessions.size >= MAX_SESSIONS) throw new HttpError(409, '打开的登录会话过多')
    if (this.profileInUse(profile)) throw new HttpError(409, '该登录配置正在使用，请等待运行结束或关闭已有登录窗口')
    this.openingProfiles.add(profile)
    let context: BrowserContext
    try { context = await launchPersistentBrowserContext({ userDataDir: join(this.paths.extProfiles, profile), headless: false }) }
    catch (e) { this.openingProfiles.delete(profile); this.pump(); throw e }
    try {
      const page = context.pages()[0] ?? await context.newPage()
      const id = 's-' + Math.random().toString(36).slice(2, 8)
      const session: Session = { id, url, profile, createdAt: new Date().toISOString(), lastUsed: Date.now(), savedAt: null, saveError: null, browser: null, context, page }
      this.sessions.set(id, session)
      this.openingProfiles.delete(profile)
      context.on('close', () => { this.sessions.delete(id); this.pump() })
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => undefined)
      return session
    } catch (e) { this.openingProfiles.delete(profile); await context.close().catch(() => undefined); this.pump(); throw e }
  }

  async saveSession(id: string, profile: string): Promise<string> {
    const s = this.sessions.get(id)
    if (!s) throw new HttpError(404, 'session not found')
    if (!SAFE_NAME.test(profile)) throw new HttpError(400, 'invalid profile name')
    if (!s.browser && profile !== s.profile) throw new HttpError(400, '此登录使用固定的浏览器配置，不能另存为其他名称')
    if (!s.browser && profile === 'ali1688') {
      const url = s.page.url()
      const cookies = await s.context.cookies('https://www.1688.com/')
      const now = Date.now() / 1000
      const active = (name: string) => cookies.some((c) => c.name === name && c.value.trim() && (c.expires < 0 || c.expires > now))
      if (/login\.|passport|signin|sign-in|punish|_____tmd_____|challenge|captcha/i.test(url) || !active('_nk_') || !active('cookie2')) {
        s.saveError = '请先完成 1688 登录和安全验证，再保存登录态'
        throw new HttpError(409, s.saveError)
      }
    }
    const sellerReady = profile !== 'ozon-seller-16' || (!/\/registration\/signin|\/auth\//i.test(s.page.url()) && (
      await s.page.locator('[data-onboarding-target="headerCompanyName"] .n2d-p9, .n2d-m2, [data-widget="currentSellerInfo"]').first().isVisible().catch(() => false) ||
      (new URL(s.page.url()).hostname === 'seller.lotmi-market.com' && /\/app\/products\/?$/i.test(new URL(s.page.url()).pathname) && await s.page.getByText(/商品列表|Список товаров/i).first().isVisible().catch(() => false))
    ))
    if (!sellerReady) {
      s.saveError = '请先完成 Lotmi 卖家后台登录并确认店铺显示'
      throw new HttpError(409, '请先完成 Lotmi 卖家后台登录并确认店铺显示，再保存登录态')
    }
    const previous = this.sessionSaves.get(id) ?? Promise.resolve()
    const save = previous.catch(() => undefined).then(async () => {
      const file = join(this.paths.profiles, `${profile}.json`)
      const tmp = join(this.paths.profiles, `.${profile}.${id}.tmp`)
      try {
        const state = await quietStorageState(s.context, file)
        await writeFile(tmp, JSON.stringify(state))
        await rename(tmp, file)
        if (!s.browser) markPersistentLoginVerified(this.paths, profile)
        s.profile = profile
        s.savedAt = new Date().toISOString()
        s.saveError = null
      } catch (e) {
        await unlink(tmp).catch(() => undefined)
        s.saveError = errMsg(e)
        throw e
      }
    })
    this.sessionSaves.set(id, save)
    try { await save } finally { if (this.sessionSaves.get(id) === save) this.sessionSaves.delete(id) }
    return profile
  }

  async closeSession(id: string): Promise<void> {
    const s = this.sessions.get(id)
    if (!s) throw new HttpError(404, 'session not found')
    if (s.browser && s.profile) await this.saveSession(id, s.profile)
    await s.context.close()
  }

  private async sweepSessions(): Promise<void> {
    const cutoff = Date.now() - SESSION_IDLE_MS
    for (const s of [...this.sessions.values()]) {
      if (s.lastUsed < cutoff) await this.closeSession(s.id).catch(() => undefined)
      else if (s.browser && s.profile) await this.saveSession(s.id, s.profile).catch((e) => { s.saveError = errMsg(e) })
    }
  }

  /* --------------------------------------------------------- shutdown */

  async shutdown(): Promise<void> {
    this.stopping = true
    clearInterval(this.sweeper)
    for (const job of this.queue.splice(0)) {
      const row = this.store.getRun(job.id)
      if (row) this.store.finishRun(job.id, { status: 'cancelled', items: row.items, pages: row.pages, errors: row.errors })
    }
    for (const job of this.active.values()) job.controller.abort()
    for (let i = 0; i < 100 && this.active.size > 0; i++) await new Promise((r) => setTimeout(r, 100))
    await Promise.all([...this.sessions.values()].map((s) => this.closeSession(s.id).catch((e) => { console.error(`保存登录态失败 ${s.profile}: ${errMsg(e)}`) })))
    await this.pool.closeAll()
    await this.loginPool.closeAll()
  }
}
