import { existsSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, extname, isAbsolute, resolve, sep, join } from 'node:path'
import type { BrowserContext, Page } from 'playwright'
import { focusBrowserWindowOnScreen, launchPersistentBrowserContext, recordingDir, resolveExtensionBrowser } from './browser'
import { loginDbe } from './dbe-plugin'
import { prepareTask } from './inputs'
import { loadImage, resultUrl, uploadImage, waitForAntibot } from './ozon-image-runner'
import { erpTokenFromState, scanCards, scanDbeCards, waitForDbeWidgets, waitForWidgets, type CardScan, type ReviewBrief } from './ozon-runner'
import type { RunFiles } from './output'
import { fromRoot, type Paths } from './paths'
import { priceStats, topBySales } from './price-stats'
import type { RunEvent, RunResult } from './runner'
import type { PriceMatchSpec, Task } from './schema'
import { abortableSleep, errMsg } from './util'

export interface PriceMatchRunOptions {
  files: RunFiles
  paths: Paths
  signal: AbortSignal
  inputs?: Record<string, string>
  onEvent?: (e: RunEvent) => void
  onPage?: (page: Page | null) => void
}

export interface AnnotateCandidate {
  id: string
  title: string | null
  url: string | null
  price: number | null
  sales: number | null
  sellerCount?: number | null
  listedAt?: string | null
  thumb: string | null
  imageUrl: string | null
}

export type AnnotateRowStatus = 'searching' | 'ready' | 'done' | 'no-candidates' | 'skipped' | 'failed'

export interface AnnotateRow {
  key: string
  sheet: string
  row: number
  name: string
  cost: string
  image: string
  rotation: number
  status: AnnotateRowStatus
  candidates: AnnotateCandidate[]
  error: string | null
  /** The Ozon search-by-image results page this row's candidates came from, for tracing back to the source. Null for rows that failed before an upload produced one. */
  searchUrl: string | null
}

export interface AnnotateParams {
  salesAbove: number
  rubToCny: number
  outlierFactor: number
  warnRatio: number
}

export interface AnnotateState {
  platform?: 'ozon' | '1688'
  runId: string
  stage: 'running' | 'finished'
  params: AnnotateParams
  rows: AnnotateRow[]
  /** How many products this run covers in all, searched or not yet. Absent in files written before it existed. */
  totalRows?: number
  updatedAt: string
}

function annotatePath(files: RunFiles): string {
  return join(files.dir, 'annotate.json')
}

export function readAnnotate(files: RunFiles): AnnotateState | null {
  const p = annotatePath(files)
  if (!existsSync(p)) return null
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as AnnotateState
  } catch {
    return null
  }
}

export function writeAnnotate(files: RunFiles, state: AnnotateState): void {
  writeFileSync(annotatePath(files), JSON.stringify(state, null, 2))
}

export function annotationBrief(files: RunFiles): ReviewBrief | null {
  const state = readAnnotate(files)
  if (!state || state.stage !== 'running') return null
  const pending = state.rows.filter((r) => r.status === 'ready' || (state.platform === '1688' && r.status === 'searching' && !!r.error)).length
  if (pending === 0) return null
  return { pending, total: state.totalRows ?? state.rows.length, deadline: null, kind: 'annotate' }
}

export type Verdict = 'same' | 'none' | 'skip'

export interface Decision {
  verdict: Verdict
  cardIds: string[]
  decidedAt: string
  quotes?: Record<string, Quote>
}
export interface Quote { price: string; shipping: string; selected?: boolean }

export interface DecisionsFile {
  decisions: Record<string, Decision>
  finish: boolean
  drafts?: Record<string, Record<string, Quote>>
}

function decisionsPath(files: RunFiles): string {
  return join(files.dir, 'annotate-decisions.json')
}

export function readDecisions(files: RunFiles): DecisionsFile {
  const p = decisionsPath(files)
  if (!existsSync(p)) return { decisions: {}, finish: false }
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8')) as Partial<DecisionsFile>
    return { decisions: parsed.decisions ?? {}, finish: parsed.finish === true, drafts: parsed.drafts ?? {} }
  } catch {
    return { decisions: {}, finish: false }
  }
}

function writeDecisionsAtomic(files: RunFiles, data: DecisionsFile): void {
  const p = decisionsPath(files)
  const tmp = `${p}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2))
  renameSync(tmp, p)
}

export function saveQuotes(files: RunFiles, rowKey: string, quotes: Record<string, Quote>): string | null {
  const state = readAnnotate(files)
  const row = state?.rows.find((r) => r.key === rowKey)
  if (state?.platform !== '1688' || state.stage !== 'running' || !row || row.status !== 'ready') return '这一行不能录价'
  const data = readDecisions(files)
  if (data.finish || data.decisions[rowKey]) return '这一行已结束，不能修改'
  const known = new Set(row.candidates.map((c) => c.id))
  for (const [id, q] of Object.entries(quotes)) {
    if (!known.has(id) || !q || typeof q.price !== 'string' || typeof q.shipping !== 'string' || q.price.length > 30 || q.shipping.length > 30 || (q.selected !== undefined && typeof q.selected !== 'boolean')) return '报价数据无效'
  }
  data.drafts ??= {}
  data.drafts[rowKey] = quotes
  writeDecisionsAtomic(files, data)
  return null
}

export function submitDecision(files: RunFiles, rowKey: string, verdict: Verdict, cardIds: string[]): string | null {
  const state = readAnnotate(files)
  if (!state) return '这个运行没有待标注的数据'
  const row = state.rows.find((r) => r.key === rowKey)
  if (!row) return `没有这一行: ${rowKey}`
  if (row.status !== 'ready') return `这一行当前状态是"${row.status}"，不能标注`
  const existing = readDecisions(files)
  if (existing.finish || state.stage !== 'running') return '运行已经结束'
  if (Object.hasOwn(existing.decisions, rowKey)) return '这一行已经提交过标注，不能修改'
  if (verdict === 'same') {
    if (cardIds.length === 0) return '选"同款"时必须至少勾选 1 张候选商品'
    const known = new Set(row.candidates.map((c) => c.id))
    const bad = cardIds.find((id) => !known.has(id))
    if (bad) return `候选商品 id 不属于这一行: ${bad}`
  }
  let quotes: Record<string, Quote> | undefined
  if (state.platform === '1688' && verdict === 'same') {
    quotes = {}
    for (const id of new Set(cardIds)) {
      const q = existing.drafts?.[rowKey]?.[id]
      if (!q || q.selected === false || !q.price.trim()) continue
      const price = Number(q.price), shipping = Number(q.shipping)
      if (!Number.isFinite(price) || price <= 0 || !q.shipping.trim() || !Number.isFinite(shipping) || shipping < 0) return '请填写有效商品价和分摊运费'
      quotes[id] = q
    }
    cardIds = Object.keys(quotes)
    if (!cardIds.length) return '至少填写一份有效报价'
  }
  existing.decisions[rowKey] = { verdict, cardIds: verdict === 'same' ? cardIds : [], decidedAt: new Date().toISOString(), ...(quotes ? { quotes } : {}) }
  writeDecisionsAtomic(files, existing)
  return null
}

export function requestFinish(files: RunFiles): void {
  const existing = readDecisions(files)
  if (existing.finish) return
  writeDecisionsAtomic(files, { ...existing, finish: true })
}

function isInside(base: string, target: string): boolean {
  const b = resolve(base)
  const t = resolve(target)
  return t === b || t.startsWith(b + sep)
}

/** Deletes a single row's downloaded thumbnails and nulls their `thumb` field, so the page falls back
 *  to the remote `imageUrl`. Safe to call more than once; a missing file is not an error. */
export function dropRowThumbs(files: RunFiles, row: AnnotateRow): void {
  for (const c of row.candidates) {
    if (!c.thumb) continue
    try {
      unlinkSync(files.artifactPath('downloads', c.thumb))
    } catch {
      /* already gone, or never existed */
    }
    c.thumb = null
  }
}

/** Deletes every remaining `card-*` thumbnail in this run's downloads/, and nulls any `thumb` still
 *  referencing one in annotate.json. Leaves `src-*` (the row's own source image) and other artifacts
 *  alone. Only safe to call when no runner is actively writing annotate.json for this run. */
export function discardThumbnails(files: RunFiles): void {
  const dir = join(files.dir, 'downloads')
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith('card-')) continue
      try {
        unlinkSync(join(dir, name))
      } catch {
        /* best effort */
      }
    }
  }
  const state = readAnnotate(files)
  if (!state) return
  let changed = false
  for (const row of state.rows) {
    for (const c of row.candidates) {
      if (c.thumb) {
        c.thumb = null
        changed = true
      }
    }
  }
  if (changed) writeAnnotate(files, state)
}

export interface SheetImagesRow {
  sheet: string
  row: number
  name: string
  cost: string
  image: string
  rotation: number
}

export function loadRows(rowsFile: string, paths: Paths, allowMissingImages = false): SheetImagesRow[] {
  if (!isAbsolute(rowsFile)) throw new Error('rows 必须是绝对路径')
  if (!isInside(paths.runs, rowsFile)) throw new Error('rows 必须位于 runs 目录之内')
  if (!existsSync(rowsFile)) throw new Error(`rows 文件不存在: ${rowsFile}`)
  const rows: SheetImagesRow[] = []
  for (const line of readFileSync(rowsFile, 'utf8').split('\n')) {
    if (!line.trim()) continue
    const item = JSON.parse(line) as Record<string, unknown>
    const image = String(item.image ?? '')
    if (!isAbsolute(image) || !isInside(paths.runs, image)) {
      throw new Error(`行里的图片路径越界: ${image}`)
    }
    if (!allowMissingImages && !existsSync(image)) throw new Error(`行里的图片文件不存在: ${image}`)
    rows.push({
      sheet: String(item.sheet ?? ''),
      row: Number(item.row ?? 0),
      name: String(item.name ?? ''),
      cost: String(item.cost ?? ''),
      image,
      rotation: Number(item.rotation ?? 0),
    })
  }
  return rows
}

const MIME_OF_EXT: Record<string, string> = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' }

function mimeOfPath(p: string): string {
  return MIME_OF_EXT[extname(p).toLowerCase()] ?? 'image/jpeg'
}

export async function rotateImage(page: Page, base64: string, mime: string, rotation: number): Promise<{ base64: string; mime: string }> {
  return page.evaluate(
    async ({ base64, mime, rotation }) => {
      const binary = atob(base64)
      const buf = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i++) buf[i] = binary.charCodeAt(i)
      const blob = new Blob([buf], { type: mime })
      const bitmap = await createImageBitmap(blob)
      const swapped = rotation === 90 || rotation === 270
      const canvas = document.createElement('canvas')
      canvas.width = swapped ? bitmap.height : bitmap.width
      canvas.height = swapped ? bitmap.width : bitmap.height
      const ctx = canvas.getContext('2d') as CanvasRenderingContext2D
      ctx.translate(canvas.width / 2, canvas.height / 2)
      ctx.rotate((rotation * Math.PI) / 180)
      ctx.drawImage(bitmap, -bitmap.width / 2, -bitmap.height / 2)
      const outBlob: Blob = await new Promise((done) => canvas.toBlob((b) => done(b as Blob), 'image/jpeg', 0.92))
      const outBuf = new Uint8Array(await outBlob.arrayBuffer())
      let outBinary = ''
      for (let i = 0; i < outBuf.length; i++) outBinary += String.fromCharCode(outBuf[i])
      return { base64: btoa(outBinary), mime: 'image/jpeg' }
    },
    { base64, mime, rotation },
  )
}

const MAX_CONSECUTIVE_FAILURES = 3

interface RowOutcome {
  row: SheetImagesRow
  key: string
  status: AnnotateRowStatus
  candidates: AnnotateCandidate[]
  error: string | null
  searchUrl: string | null
}

export async function runPriceMatchTask(task: Task, opts: PriceMatchRunOptions): Promise<RunResult> {
  const { files, paths, signal } = opts
  files.init()

  const prepared = prepareTask(task, opts.inputs)
  const spec = prepared.task.priceMatch as PriceMatchSpec | undefined
  if (!spec) throw new Error('this task has no "priceMatch" block')

  // `cards` is the one plain node-face field for "how many candidates to collect". It overrides both the
  // scroll-in floor and the final cap so a run shows exactly that many products. Values arrive as text when
  // bound to a workflow input (`${input.cards}`), so parse it here, after substitution.
  const limits = { ...spec.limits }
  if (spec.cards !== undefined) {
    const n = typeof spec.cards === 'number' ? spec.cards : Number(String(spec.cards).trim())
    if (!Number.isInteger(n) || n < 1 || n > 500) throw new Error(`卡片数量必须是 1 到 500 之间的整数，收到“${String(spec.cards).slice(0, 20)}”`)
    limits.minCards = n
    limits.maxCards = n
  }

  const log = (level: 'info' | 'warn' | 'error', message: string) => opts.onEvent?.({ type: 'log', level, message })
  const progress = (items: number, errors: number) => opts.onEvent?.({ type: 'progress', items, pages: 1, errors })

  const existing = files.readItems()
  const existingKeys = new Set(existing.map((it) => it._key))
  const stats = { items: existing.length, errors: 0 }
  const checkAbort = () => {
    if (signal.aborted) throw new Error('__cancelled__')
  }

  let rows: SheetImagesRow[]
  try {
    rows = loadRows(spec.rows, paths)
  } catch (e) {
    const message = errMsg(e).split('\n')[0]
    log('error', message)
    files.finalizeCsv()
    return { status: 'failed', items: stats.items, pages: 0, errors: 1, error: message }
  }
  if (spec.maxRows !== undefined) rows = rows.slice(0, spec.maxRows)
  rows = rows.filter((r) => !existingKeys.has(`${r.sheet}!${r.row}`))
  if (rows.length === 0) {
    log('info', '没有需要处理的行')
    files.finalizeCsv()
    return { status: 'succeeded', items: stats.items, pages: 0, errors: 0 }
  }

  const srcCopies = new Map<string, string>()
  rows.forEach((r, i) => {
    const dest = files.artifactPath('downloads', `src-${i + 1}${extname(r.image) || '.jpg'}`)
    writeFileSync(dest, readFileSync(r.image))
    srcCopies.set(`${r.sheet}!${r.row}`, dest)
  })

  const userDataDir = join(paths.extProfiles, spec.profile)
  const extensionDir = spec.extension ? fromRoot(paths, spec.extension) : undefined
  let context: BrowserContext
  try {
    log('info', `浏览器: ${resolveExtensionBrowser().source}`)
    if (spec.proxy) log('info', `代理: ${spec.proxy}`)
    context = await launchPersistentBrowserContext({
      userDataDir,
      extensionDir,
      recordVideoDir: recordingDir(files.dir),
      headless: spec.headless,
      proxy: spec.proxy,
    })
  } catch (e) {
    const message = errMsg(e).split('\n')[0]
    log('error', message)
    files.finalizeCsv()
    return { status: 'failed', items: stats.items, pages: 0, errors: 1, error: message }
  }
  context.setDefaultTimeout(task.limits.timeout)
  context.setDefaultNavigationTimeout(task.limits.timeout)
  const onAbort = () => void context.close().catch(() => undefined)
  signal.addEventListener('abort', onAbort, { once: true })

  const isDbe = spec.plugin === 'dbe'
  if (extensionDir) {
    if (isDbe) {
      const stateFile = join(paths.profiles, `${spec.erpLogin ?? 'dbe'}.json`)
      const login = await loginDbe(context, extensionDir, stateFile)
      if (login.problem) log('warn', login.problem)
      else log('info', login.source === 'saved login' ? '大白鹅插件已用保存的ERP登录态登录' : '大白鹅插件沿用配置目录里已有的登录态')
    } else if (spec.erpLogin) {
      const token = erpTokenFromState(join(paths.profiles, `${spec.erpLogin}.json`))
      if (!token) log('warn', `没有找到 "${spec.erpLogin}" 的毛子ERP登录态，插件将保持未登录`)
    }
  }

  const page = context.pages()[0] ?? (await context.newPage())
  opts.onPage?.(page)

  const cardSelector = '.tile-root'
  // Loose scanning: a tile the plugin has not reached yet still carries a photo, a price and a product
  // link, which is enough for a person to judge "same product" — so keep it instead of dropping it.
  const scanFn = (p: Page, selector: string) => (isDbe ? scanDbeCards(p, selector, true) : scanCards(p, selector))
  const waitFn = isDbe ? waitForDbeWidgets : waitForWidgets

  const annotateState: AnnotateState = {
    runId: basename(files.dir),
    stage: 'running',
    params: { salesAbove: spec.salesAbove, rubToCny: spec.rubToCny, outlierFactor: spec.outlierFactor, warnRatio: spec.warnRatio },
    rows: [],
    totalRows: rows.length,
    updatedAt: new Date().toISOString(),
  }
  writeAnnotate(files, annotateState)

  let cancelled = false
  let failure: string | undefined
  let consecutiveFailures = 0
  let firstRowCaptured = false

  const waitChallenge = () => waitForAntibot(page, Date.now() + spec.timeoutMs, signal,
    () => log('warn', '正在等待 Ozon 验证通过'),
    async () => {
      log('warn', spec.headless ? 'Ozon 需要人工滑块验证，请使用可见浏览器运行' : 'Ozon 需要人工滑块验证，请在浏览器窗口完成验证')
      if (!spec.headless) await focusBrowserWindowOnScreen(page)
    },
  )
  const searchOneRow = async (row: SheetImagesRow, onUrl: (url: string) => void): Promise<(CardScan & { _firstRound: boolean })[]> => {
    const loaded = await loadImage(row.image, spec.timeoutMs)
    let base64 = loaded.bytes.toString('base64')
    let mime = loaded.mime || mimeOfPath(row.image)
    if (row.rotation !== 0) {
      const rotated = await rotateImage(page, base64, mime, row.rotation)
      base64 = rotated.base64
      mime = rotated.mime
    }
    const upload = await uploadImage(page, base64, mime, spec.timeoutMs)
    const url = resultUrl(spec.baseUrl, upload.imageId, spec.sorting)
    onUrl(url)
    await page.goto(url, { waitUntil: 'domcontentloaded' })
    await waitChallenge()
    // Ozon's result page is an infinite virtual-scroll list, not discrete ?page=N URLs: each round of
    // scrolling to the bottom loads another batch of cards. Round 1 is whatever the page shows before
    // any scrolling happens at all (Ozon's own top ranking for the uploaded image) and is kept in full
    // regardless of sales; rounds 2+ (deeper scrolling) only keep cards that already clear salesAbove,
    // so paging further down the list cannot flood the candidate set with unverified long-tail matches.
    // countTiles() counts .tile-root cards with a resolvable product link, matching what scanFn
    // ultimately returns (not just ones already marked by the plugin), so growth can be detected
    // without waiting on the plugin's own fill speed.
    const countTiles = (): Promise<number> =>
      page.evaluate((selector) => Array.from(document.querySelectorAll(selector)).filter((c) => c.querySelector('a[href*="/product/"]')).length, cardSelector)

    // The list is virtualized: tiles scrolled far enough out of view are removed from the DOM, so a
    // single scan at the end would only see the last screenful. Instead, scan once per round and merge
    // by sku, keeping the richest data seen for each product. Without this, a page can show 40+ tiles
    // but hand back a dozen candidates.
    const collected = new Map<string, CardScan & { _firstRound: boolean }>()
    const mergeScan = async (isFirstRound: boolean) => {
      for (const c of await scanFn(page, cardSelector)) {
        const prev = collected.get(c.sku)
        const merged: CardScan = { ...c }
        if (prev) {
          // A later sighting may arrive before the plugin has filled that card, so never let a null
          // overwrite a value an earlier round already read.
          merged.title ??= prev.title
          merged.url ??= prev.url
          merged.sales ??= prev.sales
          merged.salesText ??= prev.salesText
          merged.sellerCount ??= prev.sellerCount
          merged.listedAt ??= prev.listedAt
          merged.turnover ??= prev.turnover
          merged.price ??= prev.price
          merged.imageUrl ??= prev.imageUrl
          merged.maskText ??= prev.maskText
          merged.turnoverPositive = merged.turnoverPositive || prev.turnoverPositive
        }
        collected.set(c.sku, { ...merged, _firstRound: isFirstRound || (prev?._firstRound ?? false) })
      }
    }

    // Let the first batch finish rendering (it may still be streaming in just after domcontentloaded)
    // before freezing round 1, by waiting for the tile count to go two polls without growing.
    let firstCount = await countTiles()
    for (let steady = 0; steady < 2; ) {
      checkAbort()
      await abortableSleep(limits.scrollDelay, signal)
      const now = await countTiles()
      steady = now === firstCount ? steady + 1 : 0
      firstCount = now
    }
    await mergeScan(true)

    let round = 0
    let lastCount = firstCount
    let steady = 0
    const baseRounds = Math.max(1, limits.scrollTimes)
    // Below minCards, Ozon's own scrollTimes budget is a starting point, not a hard stop: a batch can be slow
    // enough that it has not landed in the DOM yet by the time scrollTimes rounds are spent. Give it up to
    // twice that many rounds before accepting a short result, so a slow-loading batch is not mistaken for
    // "no more results."
    const maxRounds = baseRounds * 2
    // A scroll-triggered batch can land anywhere from a few milliseconds to noticeably longer than scrollDelay
    // after the scroll itself (dispatch happens on the browser's own schedule, not synchronously with
    // page.evaluate() returning). Below minCards, re-poll the tile count a few extra times inside the same
    // round at a short fixed interval, instead of taking one single reading right at scrollDelay, so a batch
    // that lands a beat late within the round is not missed and mistaken for "nothing new."
    const extraPolls = 4
    const extraPollGap = 150
    // A card count that looks flat for a couple of polls does not always mean the list is actually
    // exhausted: Ozon's virtual-scroll batches are fetched over the network and can have a quiet gap
    // before the next one lands. Below minCards, this treats a flat read as "still loading" and keeps
    // nudging the scroll instead of giving up, so a row is not starved down to a handful of candidates
    // just because growth briefly paused; three flat polls in a row is still accepted as truly done,
    // so a result page with fewer matches than minCards does not spin for every remaining round.
    while (round < maxRounds && (collected.size < limits.minCards ? steady < 3 : steady < 2)) {
      checkAbort()
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
      await abortableSleep(limits.scrollDelay, signal)
      round++
      let now = await countTiles()
      // Below minCards, keep re-checking a little past the normal scrollDelay: a late-arriving batch should
      // still count as growth for this round rather than being written off as a steady (no-change) poll.
      if (collected.size < limits.minCards) {
        for (let i = 0; i < extraPolls && now === lastCount; i++) {
          checkAbort()
          await abortableSleep(extraPollGap, signal)
          now = await countTiles()
        }
      }
      steady = now === lastCount ? steady + 1 : 0
      lastCount = now
      await mergeScan(false)
    }
    const ready = await waitFn(page, cardSelector, limits.widgetTimeout, signal)
    if (!ready.settled) log('warn', `插件数据没有在 ${Math.round(limits.widgetTimeout / 1000)} 秒内填完：${ready.cards} 张卡片，${ready.widgets} 个数据块`)
    if (!firstRowCaptured) {
      firstRowCaptured = true
      try {
        await page.screenshot({ path: files.artifactPath('screenshots', 'first-row.png'), fullPage: true })
        writeFileSync(files.artifactPath('html', 'first-row.html'), await page.content())
      } catch {
        /* purely a calibration aid; a failure here must not fail the row */
      }
    }
    // One last scan after the plugin has settled, so the final numbers win over the partial reads
    // taken mid-scroll.
    await mergeScan(false)
    return [...collected.values()]
  }

  const downloadThumb = async (rowIdx: number, cardIdx: number, url: string): Promise<string | null> => {
    try {
      const res = await context.request.get(url, { timeout: 10_000 })
      if (!res.ok()) return null
      const extMatch = /\.(jpe?g|png|webp)(?:$|\?)/i.exec(url)?.[1]?.toLowerCase() ?? 'jpg'
      const ext = extMatch === 'jpeg' ? 'jpg' : extMatch
      const dest = files.artifactPath('downloads', `card-${rowIdx}-${cardIdx}.${ext}`)
      writeFileSync(dest, await res.body())
      return basename(dest)
    } catch {
      return null
    }
  }

  const processRow = async (row: SheetImagesRow, rowIdx: number, onUrl: (url: string) => void): Promise<RowOutcome> => {
    const key = `${row.sheet}!${row.row}`
    const cards = await searchOneRow(row, onUrl)
    // The image search's first round of results is kept as-is: it is the strongest visual match Ozon
    // found, so a low or unread sales figure there should not drop it. From round 2 on (deeper
    // scrolling), a card only survives if it already clears salesAbove, so paging further down the
    // list cannot flood the candidate set with unverified long-tail matches.
    //
    // But the floor wins over that filter: a row must still hand a person at least minCards products
    // to compare, otherwise a couple of low-sales matches leaves too little to judge a price from.
    // When the filtered set is short, backfill from the rounds-2+ cards the filter dropped, in the
    // order Ozon ranked them, until the floor is met (or the page simply did not have that many).
    const keepIf = (c: CardScan & { _firstRound: boolean }) => c._firstRound || (c.sales !== null && c.sales > spec.salesAbove)
    const chosen = cards.filter(keepIf)
    if (chosen.length < limits.minCards) {
      const backfill = cards.filter((c) => !keepIf(c)).slice(0, limits.minCards - chosen.length)
      if (backfill.length > 0) {
        log('info', `候选不足 ${limits.minCards} 个，从后面的轮次补 ${backfill.length} 个未达销量门槛的商品凑数`)
        const chosenSkus = new Set(chosen.map((c) => c.sku))
        for (const c of backfill) chosenSkus.add(c.sku)
        // Re-filter the original order so the final grid matches Ozon's own ranking.
        chosen.length = 0
        for (const c of cards) if (chosenSkus.has(c.sku)) chosen.push(c)
      } else {
        log('warn', `这一行只找到 ${chosen.length} 个候选商品，不足 ${limits.minCards} 个`)
      }
    }
    const seen = new Set<string>()
    const deduped = chosen.filter((c) => (seen.has(c.sku) ? false : (seen.add(c.sku), true))).slice(0, limits.maxCards)
    // An empty result is still a human decision, not a search error. Keep the row in the annotation
    // queue with an empty grid so the person can explicitly choose “无同款” or “跳过”.
    if (deduped.length === 0) return { row, key, status: 'ready', candidates: [], error: null, searchUrl: null }
    const candidates: AnnotateCandidate[] = []
    for (const c of deduped) {
      checkAbort()
      const thumb = c.imageUrl ? await downloadThumb(rowIdx, candidates.length + 1, c.imageUrl) : null
      candidates.push({ id: c.sku, title: c.title, url: c.url, price: c.price, sales: c.sales, sellerCount: c.sellerCount ?? null, listedAt: c.listedAt ?? null, thumb, imageUrl: c.imageUrl })
    }
    return { row, key, status: 'ready', candidates, error: null, searchUrl: null }
  }

  const emptyPriceCols = {
    '同款数': 0,
    '最低价₽': '',
    '销量前三价₽': '',
    '平均价₽': '',
    '最低价¥': '',
    '销量前三价¥': '',
    '销量前三月销量': '',
    '销量前三链接': '',
    '同款商品明细': '',
    '平均价¥': '',
    '同款价格₽': '',
    '同款链接': '',
  }

  const buildOutputRow = (ar: AnnotateRow, decision: Decision | undefined): Record<string, unknown> => {
    const base = {
      '名称': ar.name,
      '进货价': ar.cost,
      '分表': ar.sheet,
      '行号': ar.row,
      '搜索链接': ar.searchUrl ?? '',
      _key: ar.key,
      _scrapedAt: new Date().toISOString(),
    }
    if (ar.status === 'no-candidates') return { ...base, ...emptyPriceCols, '提示': '', '状态': '无同款' }
    if (ar.status === 'failed') return { ...base, ...emptyPriceCols, '提示': ar.error ?? '搜索失败', '状态': '搜索失败' }
    if (!decision || decision.verdict === 'skip') return { ...base, ...emptyPriceCols, '提示': '', '状态': '已跳过' }
    if (decision.verdict === 'none') return { ...base, ...emptyPriceCols, '提示': '', '状态': '无同款' }

    const picked = ar.candidates.filter((c) => decision.cardIds.includes(c.id))
    const ranked = topBySales(picked)
    const prices = picked.map((c) => c.price).filter((p): p is number => p !== null)
    const st = priceStats(prices, annotateState.params.outlierFactor, annotateState.params.warnRatio)
    const missingSales = picked.filter((c) => c.sales === null || !Number.isFinite(c.sales)).length
    const warnings = [...st.warnings, ...(missingSales ? [`${missingSales} 个同款缺少月销量，无法完整排序销量前三`] : [])]
    const toCny = (n: number | null) => (n === null ? null : Math.round(n * annotateState.params.rubToCny * 100) / 100)
    const links = picked.map((c) => c.url).filter((u): u is string => !!u)
    return {
      ...base,
      '同款数': st.count,
      '最低价₽': st.min ?? '',
      '销量前三价₽': ranked.map((c) => c.price ?? '').join(' / '),
      '平均价₽': st.mean ?? '',
      '最低价¥': toCny(st.min) ?? '',
      '销量前三价¥': ranked.map((c) => toCny(c.price) ?? '').join(' / '),
      '销量前三月销量': ranked.map((c) => c.sales).join(' / '),
      '销量前三链接': ranked.map((c) => c.url ?? '').join(' / '),
      '同款商品明细': JSON.stringify(picked.map((c) => ({ SKU: c.id, '价格₽': c.price, 月销量: c.sales, 跟卖人数: c.sellerCount ?? null, 上架时间: c.listedAt ?? null, 链接: c.url }))),
      '平均价¥': toCny(st.mean) ?? '',
      '同款价格₽': prices.join(' / '),
      '提示': warnings.join('；'),
      '状态': missingSales ? '数据不完整' : '已核算',
      '同款链接': links.join(' / '),
    }
  }

  try {
    log('info', `\u6253\u5f00 ${spec.baseUrl}`)
    await page.goto(spec.baseUrl, { waitUntil: 'domcontentloaded' })
    await waitChallenge()
    checkAbort()

    let nextToSearch = 0
    const resolvedKeys = new Set<string>()
    // Resets on any forward progress (a new decision or a newly searched row), so a long table does not
    // get cut off just because a person is still working through earlier rows.
    let idleDeadline = Date.now() + limits.annotateTimeout

    for (;;) {
      checkAbort()

      const decisions = readDecisions(files)
      for (const ar of annotateState.rows) {
        if (ar.status !== 'ready' || resolvedKeys.has(ar.key)) continue
        const d = decisions.decisions[ar.key]
        if (!d) continue
        files.appendItem(buildOutputRow(ar, d))
        stats.items++
        progress(stats.items, stats.errors)
        ar.status = d.verdict === 'skip' ? 'skipped' : 'done'
        resolvedKeys.add(ar.key)
        dropRowThumbs(files, ar)
        annotateState.updatedAt = new Date().toISOString()
        writeAnnotate(files, annotateState)
        idleDeadline = Date.now() + limits.annotateTimeout
      }

      const pendingReady = annotateState.rows.filter((r) => r.status === 'ready').length
      const doneSearching = nextToSearch >= rows.length

      if (decisions.finish) {
        log('info', '用户点击了"结束并导出"，停止搜索剩余行')
        break
      }
      if (Date.now() > idleDeadline) {
        log('warn', `超过 ${Math.round(limits.annotateTimeout / 1000)} 秒没有新进展，结束并导出已处理的行`)
        break
      }
      if (doneSearching && pendingReady === 0) {
        if (annotateState.rows.length > 0 && annotateState.rows.every((row) => row.status === 'failed')) throw new Error('所有图片搜索失败')
        break
      }

      if (!doneSearching && (spec.prefetch === 0 || pendingReady < spec.prefetch)) {
        const row = rows[nextToSearch]
        const rowIdx = nextToSearch + 1
        nextToSearch++
        const key = `${row.sheet}!${row.row}`
        const copied = srcCopies.get(key) as string
        // Captured as soon as the upload succeeds, so a row that fails later (e.g. while reading cards)
        // still carries its results-page link for later tracing.
        let rowSearchUrl: string | null = null
        try {
          const outcome = await processRow(row, rowIdx, (url) => (rowSearchUrl = url))
          consecutiveFailures = 0
          idleDeadline = Date.now() + limits.annotateTimeout
          annotateState.rows.push({
            key,
            sheet: row.sheet,
            row: row.row,
            name: row.name,
            cost: row.cost,
            image: basename(copied),
            rotation: row.rotation,
            status: outcome.status,
            candidates: outcome.candidates,
            error: outcome.error,
            searchUrl: rowSearchUrl,
          })
          log('info', outcome.candidates.length
            ? `"${row.name}": ${outcome.candidates.length} 个候选商品，等待标注`
            : `"${row.name}": 未找到候选商品，等待人工标注“无同款”或“跳过”`)
          annotateState.updatedAt = new Date().toISOString()
          writeAnnotate(files, annotateState)
        } catch (e) {
          if (errMsg(e) === '__cancelled__' || signal.aborted) throw e
          consecutiveFailures++
          stats.errors++
          const message = errMsg(e).split('\n')[0]
          log('error', `"${row.name}": 搜索失败（${message}）`)
          annotateState.rows.push({
            key,
            sheet: row.sheet,
            row: row.row,
            name: row.name,
            cost: row.cost,
            image: basename(copied),
            rotation: row.rotation,
            status: 'failed',
            candidates: [],
            error: message,
            searchUrl: rowSearchUrl,
          })
          files.appendItem(buildOutputRow(annotateState.rows[annotateState.rows.length - 1], undefined))
          stats.items++
          resolvedKeys.add(key)
          progress(stats.items, stats.errors)
          annotateState.updatedAt = new Date().toISOString()
          writeAnnotate(files, annotateState)
          idleDeadline = Date.now() + limits.annotateTimeout
          if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
            throw new Error(`连续 ${MAX_CONSECUTIVE_FAILURES} 行搜索失败，停止运行`)
          }
        }
        continue
      }

      await abortableSleep(1000, signal)
    }
  } catch (e) {
    if (errMsg(e) === '__cancelled__' || signal.aborted) {
      cancelled = true
    } else {
      stats.errors++
      failure = errMsg(e).split('\n')[0]
      log('error', failure)
    }
  } finally {
    annotateState.stage = 'finished'
    annotateState.updatedAt = new Date().toISOString()
    for (const ar of annotateState.rows) dropRowThumbs(files, ar)
    try {
      discardThumbnails(files)
    } catch {
      /* best effort: any leftover card-* files, e.g. from a row cut short mid-download */
    }
    try {
      writeAnnotate(files, annotateState)
    } catch {
      /* best effort */
    }
    signal.removeEventListener('abort', onAbort)
    opts.onPage?.(null)
    await context.close().catch(() => undefined)
    files.finalizeCsv()
  }

  if (cancelled) return { status: 'cancelled', items: stats.items, pages: rows.length, errors: stats.errors }
  if (failure) return { status: 'failed', items: stats.items, pages: rows.length, errors: stats.errors, error: failure }
  return { status: 'succeeded', items: stats.items, pages: rows.length, errors: stats.errors }
}
