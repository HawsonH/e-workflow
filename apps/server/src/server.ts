import { createReadStream, existsSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { extname, join } from 'node:path'
import { spawn } from 'node:child_process'
import fastifyStatic from '@fastify/static'
import fastifyWebsocket from '@fastify/websocket'
import Fastify, { type FastifyInstance } from 'fastify'
import { focusBrowserWindowOnScreen } from './browser'
import { rowsToCsv } from './csv'
import { Store } from './db'
import { describeInputs, givenValues, InputError } from './inputs'
import { fetchErpShops } from './erp'
import { attachLive, isHttp } from './live'
import { listLogins, persistentLoginVerifiedAt } from './logins'
import { Manager } from './manager'
import { ARTIFACT_KINDS, type ArtifactKind, contentDisposition, safeArtifactName } from './output'
import { readReview, submitReview } from './ozon-runner'
import { readSellerShops } from './ozon-seller-store'
import { discardThumbnails, readAnnotate, readDecisions, submitDecision, requestFinish, saveQuotes, type Quote } from './price-match-runner'
import { createPaths, ensureDirs, type Paths, SAFE_NAME, safeFile } from './paths'
import { Scheduler } from './scheduler'
import { parseTask } from './schema'
import { extractTerms, SheetError } from './sheet-runner'
import { describeColumns, previewTerms } from './sheet-info'
import { listSheetRows } from './sheet-images-runner'
import { ImageLibrary } from './images'
import { MAX_IMAGE_BYTES } from './image-sniff'
import { SheetLibrary } from './sheets'
import { kindOf, TaskLibrary } from './tasks'
import { HttpError } from './util'
import { parseWorkflow, WorkflowLibrary } from './workflow'
import { toView, WorkflowEngine } from './workflow-runner'
import { check1688Profile, workflowPreflight } from './workflow-preflight'
import { MAX_XLSX_BYTES } from './xlsx'
import { XlsxImageIndex } from './xlsx-images'

export interface App {
  app: FastifyInstance
  paths: Paths
  store: Store
  manager: Manager
  scheduler: Scheduler
  workflows: WorkflowEngine
  close(): Promise<void>
}

/**
 * Opens a file or folder in the OS file manager. Fire-and-forget: the child is
 * detached so it outlives the request and its failure cannot break the server.
 */
function openInFileManager(args: string[]): void {
  const cmd = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open'
  try {
    // Opening a window is meaningless inside the test runner and would pop Explorer on the developer's desktop.
    if (process.env.VITEST) return
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' })
    child.on('error', () => undefined)
    child.unref()
  } catch {
    /* opening the file manager is best effort */
  }
}

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

function hostnameOf(hostHeader: string | undefined): string | null {
  if (!hostHeader) return null
  try {
    return new URL(`http://${hostHeader}`).hostname
  } catch {
    return null
  }
}

function originAllowed(origin: string | undefined): boolean {
  if (!origin) return true // non-browser clients (curl, the CLI) send none
  try {
    return LOCAL_HOSTS.has(new URL(origin).hostname)
  } catch {
    return false
  }
}

const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.html': 'text/plain; charset=utf-8', // saved pages are shown as text, never executed
  '.json': 'application/json',
  '.csv': 'text/csv; charset=utf-8',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
}

function int(v: unknown, def: number, min: number, max: number): number {
  const n = Number(v)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : def
}

/** Input values from a request body; a malformed object is a client error. */
function inputsOf(raw: unknown): Record<string, string> | undefined {
  try {
    return givenValues(raw)
  } catch (e) {
    if (e instanceof InputError) throw new HttpError(400, e.message)
    throw e
  }
}

/** A list of texts from a request body, or a 400 that names the field. */
function textList(raw: unknown, what: string, max: number): string[] {
  if (!Array.isArray(raw) || raw.length > max || raw.some((x) => typeof x !== 'string')) {
    throw new HttpError(400, `${what} 应该是不超过 ${max} 项的文本列表`)
  }
  return raw as string[]
}

export async function createApp(root: string, o: { concurrency?: number; logger?: boolean } = {}): Promise<App> {
  const startingWorkflows = new Set<string>()
  const paths = createPaths(root)
  ensureDirs(paths)
  const store = new Store(paths.db)
  const interrupted = store.failInterrupted()
  const interruptedWorkflows = store.failInterruptedWorkflows()
  const tasks = new TaskLibrary(paths)
  const sheets = new SheetLibrary(paths)
  const images = new ImageLibrary(paths)
  const manager = new Manager(paths, store, tasks, o.concurrency ?? 2)
  const scheduler = new Scheduler(store, manager, (m) => app.log.warn(m))
  const library = new WorkflowLibrary(paths)
  const workflows = new WorkflowEngine(store, manager, tasks, library, paths)

  const app = Fastify({ logger: o.logger ?? false, bodyLimit: 1_000_000 })
  if (interrupted > 0) app.log.warn(`${interrupted} unfinished run(s) from the last session were marked failed`)
  if (interruptedWorkflows > 0) app.log.warn(`${interruptedWorkflows} unfinished workflow run(s) from the last session were marked failed`)
  // Sweep thumbnails left behind by a priceMatch run that never reached its own finally block, e.g. a
  // hard process kill. Only touches runs that are no longer active, so it never races a live runner.
  for (const run of store.listRuns(1000)) {
    if (run.status === 'queued' || run.status === 'running') continue
    try {
      discardThumbnails(manager.filesOf(run.id))
    } catch {
      /* best effort; a run with no annotate.json is a silent no-op anyway */
    }
  }
  await app.register(fastifyWebsocket, { options: { maxPayload: 64 * 1024 } })

  // Treat an empty JSON body (POST/DELETE with only a content-type) as {} instead of a 400.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = typeof body === 'string' ? body : body.toString('utf8')
    if (text.trim() === '') return done(null, {})
    try {
      done(null, JSON.parse(text))
    } catch {
      done(new HttpError(400, 'request body is not valid JSON'), undefined)
    }
  })

  // A spreadsheet is uploaded as the raw file body. The route sets its own, larger size limit.
  app.addContentTypeParser(['application/octet-stream', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'], { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body)
  })

  /* ---- local-only guard: Host must be loopback, browsers may only come from loopback pages ---- */
  app.addHook('onRequest', async (req, reply) => {
    const host = hostnameOf(req.headers.host)
    if (!host || !LOCAL_HOSTS.has(host)) return reply.code(403).send({ error: 'forbidden host' })
    if (!originAllowed(req.headers.origin)) return reply.code(403).send({ error: 'forbidden origin' })
  })

  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.message, details: err.details })
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500
    if (status === 413 && req.method === 'PUT' && req.url.startsWith('/api/sheets/')) return reply.code(status).send({ error: '上传文件超过允许大小；表格上限为 1 GB。' })
    if (status >= 500) app.log.error(err)
    return reply.code(status).send({ error: status >= 500 ? 'internal error' : err.message })
  })

  const runOr404 = (id: string) => {
    const row = store.getRun(id)
    if (!row) throw new HttpError(404, 'run not found')
    return row
  }

  /* ---- health ---- */
  app.get('/api/health', async () => ({ ok: true, concurrency: manager.concurrency }))

  /* ---- tasks ---- */
  app.get('/api/tasks', async () => tasks.list())
  app.get<{ Params: { file: string } }>('/api/tasks/:file', async (req) => ({
    file: req.params.file,
    content: tasks.read(req.params.file),
  }))
  app.put<{ Params: { file: string }; Body: { content?: unknown } }>('/api/tasks/:file', async (req) => {
    const content = req.body?.content
    if (typeof content !== 'string' || content.length > 200_000) throw new HttpError(400, 'content must be a string under 200 KB')
    const r = parseTask(content)
    if (!r.ok) throw new HttpError(422, 'task is invalid, not saved', r.errors)
    tasks.write(req.params.file, content)
    return { file: req.params.file, saved: true }
  })
  app.delete<{ Params: { file: string } }>('/api/tasks/:file', async (req, reply) => {
    tasks.remove(req.params.file)
    return reply.code(204).send()
  })
  app.post<{ Body: { content?: unknown } }>('/api/validate', async (req) => {
    if (typeof req.body?.content !== 'string') throw new HttpError(400, 'content must be a string')
    const r = parseTask(req.body.content)
    return r.ok
      ? {
          valid: true,
          errors: [],
          name: r.task.name,
          kind: kindOf(r.task),
          inputs: describeInputs(r.task.inputs),
        }
      : { valid: false, errors: r.errors }
  })

  /* ---- spreadsheets: .xlsx files in the sheets folder, read by "sheet" tasks ---- */
  app.get('/api/sheets', async () => sheets.list())
  app.get<{ Params: { file: string } }>('/api/sheets/:file/worksheets', async (req) => ({
    file: req.params.file,
    worksheets: sheets.workbook(req.params.file).sheets,
  }))
  // The columns of one worksheet and the values each holds, for the pickers in the console.
  app.get<{ Params: { file: string }; Querystring: { sheet?: string } }>('/api/sheets/:file/columns', async (req) => {
    if (typeof req.query.sheet !== 'string' || req.query.sheet === '') throw new HttpError(400, '缺少 sheet 参数（分表名）')
    const info = describeColumns(sheets.rows(req.params.file, req.query.sheet))
    return { file: req.params.file, sheet: req.query.sheet, ...info }
  })
  // How many rows and terms a choice of columns and filters gives, using the same extraction a run does.
  app.post<{ Body: { file?: unknown; sheet?: unknown; columns?: unknown; where?: unknown } }>('/api/sheets/preview', async (req) => {
    const b = req.body ?? {}
    if (typeof b.file !== 'string' || typeof b.sheet !== 'string' || b.sheet === '') throw new HttpError(400, 'file 和 sheet 是必填的')
    const columns = textList(b.columns, 'columns', 10)
    if (columns.length === 0) throw new HttpError(400, '还没有选择取词的列')
    const rawWhere = b.where ?? {}
    if (rawWhere === null || typeof rawWhere !== 'object' || Array.isArray(rawWhere)) throw new HttpError(400, 'where 应该是 {"列名": ["值"]} 这样的对象')
    const where: Record<string, string[]> = {}
    for (const [name, v] of Object.entries(rawWhere)) where[name] = textList(v, `where.${name}`, 50)
    try {
      return previewTerms(sheets.rows(b.file, b.sheet), b.sheet, columns, where)
    } catch (e) {
      if (e instanceof SheetError) throw new HttpError(422, e.message)
      throw e
    }
  })
  app.post<{ Body: { file?: unknown; sheet?: unknown; columns?: unknown } }>('/api/sheets/terms', async (req) => {
    const b = req.body ?? {}
    if (typeof b.file !== 'string' || typeof b.sheet !== 'string' || b.sheet === '') throw new HttpError(400, 'file 和 sheet 是必填的')
    const columns = textList(b.columns, 'columns', 10)
    if (!columns.length) throw new HttpError(400, '还没有选择取词的列')
    try {
      const { terms } = extractTerms(sheets.rows(b.file, b.sheet), { file: b.file, sheet: b.sheet, columns, where: {}, separator: '；', dedupe: true })
      return { terms }
    } catch (e) {
      if (e instanceof SheetError) throw new HttpError(422, e.message)
      throw e
    }
  })
  // The data rows of one worksheet (name, cost text, whether a picture resolves), for the "which rows to test" picker.
  app.get<{ Params: { file: string }; Querystring: { sheet?: string; name?: string; cost?: string; image?: string; imageOnly?: string } }>(
    '/api/sheets/:file/rows',
    async (req) => {
      const { sheet } = req.query
      if (typeof sheet !== 'string' || sheet === '') throw new HttpError(400, '缺少 sheet 参数（分表名）')
      const buf = sheets.read(req.params.file)
      const wb = sheets.workbook(req.params.file)
      const rows = wb.rows(sheet)
      const { columns } = describeColumns(rows)
      const guess = (candidates: string[]) => candidates.find((c) => columns.some((col) => col.name === c))
      const nameColumn = req.query.name || guess(['产品名称', '名称', '商品名称'])
      const costColumn = req.query.cost || guess(['售价', '价格', '进货价', '成本价'])
      const imageColumn = req.query.image || guess(['产品图片', '图片', '商品图片'])
      const imageOnly = req.query.imageOnly === '1'
      if (!imageColumn || (!imageOnly && (!nameColumn || !costColumn))) {
        throw new HttpError(422, `分表“${sheet}”猜不出名称/价格/图片列，请在输入里指定 nameColumn/costColumn/imageColumn`)
      }
      const index = new XlsxImageIndex(buf, wb)
      try {
        const { rows: listed, truncated } = listSheetRows(wb, index, sheet, nameColumn ?? imageColumn, costColumn ?? imageColumn, imageColumn, imageOnly)
        return { file: req.params.file, sheet, nameColumn, costColumn, imageColumn, rows: listed, truncated }
      } catch (e) {
        if (e instanceof SheetError) throw new HttpError(422, e.message)
        throw e
      }
    },
  )
  app.put<{ Params: { file: string }; Body: Buffer }>('/api/sheets/:file', { bodyLimit: MAX_XLSX_BYTES }, async (req, reply) => {
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      throw new HttpError(415, '请直接上传 .xlsx 文件内容（Content-Type: application/octet-stream）')
    }
    sheets.save(req.params.file, req.body)
    return reply.code(201).send({ file: req.params.file, worksheets: sheets.workbook(req.params.file).sheets })
  })
  app.delete<{ Params: { file: string } }>('/api/sheets/:file', async (req, reply) => {
    sheets.remove(req.params.file)
    return reply.code(204).send()
  })

  /* ---- images: dropped or picked on an `image` input, read back by the task as a local absolute path ---- */
  app.get('/api/images', async () => images.list())
  app.post<{ Body: Buffer; Querystring: { name?: string } }>(
    '/api/images',
    { bodyLimit: MAX_IMAGE_BYTES },
    async (req, reply) => {
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        throw new HttpError(415, '请直接上传图片内容（Content-Type: application/octet-stream）')
      }
      const info = images.save(req.query.name ?? 'image', req.body)
      return reply.code(201).send({ file: info.file, path: images.pathOf(info.file) })
    },
  )
  app.get<{ Params: { file: string } }>('/api/images/:file', async (req, reply) => {
    const p = images.pathOf(req.params.file)
    if (!existsSync(p)) throw new HttpError(404, `找不到图片文件：${req.params.file}`)
    return reply.header('content-type', MIME[extname(p).toLowerCase()] ?? 'application/octet-stream').send(createReadStream(p))
  })
  app.delete<{ Params: { file: string } }>('/api/images/:file', async (req, reply) => {
    images.remove(req.params.file)
    return reply.code(204).send()
  })

  /* ---- 毛子ERP: the shops (and their warehouses) of the account saved as the "maozierp" login ---- */
  app.get('/api/erp/shops', async () => ({ shops: await fetchErpShops(paths) }))

  /* ---- login status: every known ERP site plus any other saved login, for the "登录状态" page ---- */
  app.get('/api/logins', async () => ({ sites: listLogins(paths), ali1688VerifiedAt: persistentLoginVerifiedAt(paths, 'ali1688') }))
  app.get('/api/logins/ali1688', async () => {
    const reason = await check1688Profile(paths, { profile: 'ali1688', baseUrl: 'https://www.1688.com/' })
    return { authenticated: reason === null, reason }
  })

  app.get<{ Querystring: { q?: string; shop?: string } }>('/api/skus', async (req) => manager.sku.list(String(req.query.q ?? '').slice(0, 200), String(req.query.shop ?? '').slice(0, 200)))
  app.get<{ Params: { sku: string }; Querystring: { shop?: string } }>('/api/skus/:sku/history', async (req) => manager.sku.history(req.params.sku, String(req.query.shop ?? '')))
  app.put<{ Params: { sku: string }; Body: { shop?: unknown; newShop?: unknown; title?: unknown; url?: unknown; price?: unknown; strikePrice?: unknown } }>('/api/skus/:sku', async (req) => {
    const b = req.body ?? {}
    if (!/^\d+$/.test(req.params.sku) || [b.shop, b.newShop, b.title, b.url, b.price, b.strikePrice].some((v) => typeof v !== 'string' || v.length > 1000) || !(b.newShop as string).trim()) throw new HttpError(400, '商品信息格式不正确')
    if (b.url && !isHttp(b.url as string)) throw new HttpError(400, '商品链接必须是 http 或 https 地址')
    if (!manager.sku.update(req.params.sku, b.shop as string, { newShop: (b.newShop as string).trim(), title: b.title as string, url: b.url as string, price: b.price as string, strikePrice: b.strikePrice as string })) throw new HttpError(404, '记录不存在')
    return { ok: true }
  })
  app.delete<{ Params: { sku: string }; Querystring: { shop?: string } }>('/api/skus/:sku', async (req) => {
    if (!manager.sku.remove(req.params.sku, String(req.query.shop ?? ''))) throw new HttpError(404, '记录不存在')
    return { ok: true }
  })
  app.post('/api/skus/clear', async () => ({ ok: true, cleared: manager.sku.clear() }))

  /* ---- seller.ozon.ru: the shops read off the seller backend's own switcher, cached by the last ozonSeller run ---- */
  const SELLER_SHOPS_TASK = 'ozon-seller-shops.yaml'
  app.get('/api/ozon-seller/shops', async () => readSellerShops(paths))
  app.post('/api/ozon-seller/shops/refresh', async () => {
    if (manager.hasPending(SELLER_SHOPS_TASK)) throw new HttpError(409, '已经有一次店铺刷新在运行')
    const row = manager.enqueue({ file: SELLER_SHOPS_TASK, trigger: 'manual' })
    return { runId: row.id }
  })

  /* ---- runs ---- */
  app.get<{ Querystring: { limit?: string; task?: string } }>('/api/runs', async (req) =>
    store.listRuns(int(req.query.limit, 100, 1, 500), req.query.task),
  )
  app.post<{ Body: { file?: unknown; headless?: unknown; maxPages?: unknown; maxItems?: unknown; inputs?: unknown } }>(
    '/api/runs',
    async (req, reply) => {
      const b = req.body ?? {}
      if (typeof b.file !== 'string') throw new HttpError(400, 'file is required')
      const row = manager.enqueue({
        file: b.file,
        trigger: 'manual',
        headless: typeof b.headless === 'boolean' ? b.headless : undefined,
        maxPages: b.maxPages === undefined ? undefined : int(b.maxPages, 1, 1, 1000),
        maxItems: b.maxItems === undefined ? undefined : int(b.maxItems, 1, 1, 1_000_000),
        inputs: inputsOf(b.inputs),
      })
      return reply.code(202).send(row)
    },
  )
  app.get<{ Params: { id: string } }>('/api/runs/:id', async (req) => runOr404(req.params.id))
  app.post<{ Params: { id: string } }>('/api/runs/:id/cancel', async (req) => manager.cancel(req.params.id))
  app.post<{ Params: { id: string } }>('/api/runs/:id/resume', async (req, reply) =>
    reply.code(202).send(manager.resume(req.params.id)),
  )
  app.delete<{ Params: { id: string } }>('/api/runs/:id', async (req, reply) => {
    manager.remove(req.params.id)
    return reply.code(204).send()
  })
  app.get<{ Params: { id: string }; Querystring: { offset?: string; limit?: string } }>(
    '/api/runs/:id/items',
    async (req) => {
      runOr404(req.params.id)
      const all = manager.filesOf(req.params.id).readItems()
      const offset = int(req.query.offset, 0, 0, Number.MAX_SAFE_INTEGER)
      const limit = int(req.query.limit, 200, 1, 1000)
      return { total: all.length, offset, items: all.slice(offset, offset + limit) }
    },
  )
  app.get<{ Params: { id: string } }>('/api/runs/:id/logs', async (req) => {
    runOr404(req.params.id)
    return manager.filesOf(req.params.id).readLog(1000)
  })
  app.get<{ Params: { id: string }; Querystring: { format?: string } }>('/api/runs/:id/download', async (req, reply) => {
    runOr404(req.params.id)
    const files = manager.filesOf(req.params.id)
    const format = req.query.format === 'jsonl' ? 'jsonl' : 'csv'
    const items = files.readItems()
    const body = format === 'csv' ? rowsToCsv(items) : items.map((i) => JSON.stringify(i)).join('\n') + (items.length ? '\n' : '')
    return reply
      .header('content-type', format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8')
      .header('content-disposition', contentDisposition(`${safeArtifactName(req.params.id)}.${format}`))
      .send(body)
  })
  app.get<{ Params: { id: string } }>('/api/runs/:id/artifacts', async (req) => {
    runOr404(req.params.id)
    return manager.filesOf(req.params.id).listArtifacts()
  })
  /* Opens the run's own folder in the OS file manager so the CSV is easy to find after a download. */
  app.post<{ Params: { id: string }; Body: { file?: unknown } }>('/api/runs/:id/open-folder', async (req) => {
    runOr404(req.params.id)
    const files = manager.filesOf(req.params.id)
    const dir = files.dir
    const wanted = typeof req.body?.file === 'string' ? req.body.file : 'items.csv'
    // A result workbook lives in downloads/. Only allow a listed artifact name here, so this remains
    // contained in the run directory while Explorer can select the actual user-facing Excel file.
    const artifactName = wanted.startsWith('downloads/') ? wanted.slice('downloads/'.length) : null
    const artifact = artifactName && files.listArtifacts().find((item) => item.kind === 'downloads' && item.name === artifactName)
    // `select` only makes sense for a file that exists; otherwise just open the folder.
    const target = artifact ? join(dir, 'downloads', artifact.name) : join(dir, safeArtifactName(wanted))
    const exists = existsSync(target)
    const args =
      process.platform === 'win32'
        ? exists
          ? ['/select,', target]
          : [dir]
        : exists
          ? [target]
          : [dir]
    openInFileManager(args)
    return { ok: true, dir, selected: exists ? target : null }
  })

  /* ---- ozon review: a run's candidates await a person's approve/skip before it favorites anything ---- */
  app.get<{ Params: { id: string } }>('/api/runs/:id/review', async (req) => {
    runOr404(req.params.id)
    return readReview(manager.filesOf(req.params.id))
  })
  app.post<{ Params: { id: string }; Body: { decisions?: unknown } }>('/api/runs/:id/review', async (req) => {
    runOr404(req.params.id)
    const raw = req.body?.decisions
    if (raw === undefined || raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new HttpError(400, 'decisions must be an object of key -> "approved" | "skipped"')
    }
    const decisions: Record<string, 'approved' | 'skipped'> = {}
    for (const [k, v] of Object.entries(raw)) {
      if (v !== 'approved' && v !== 'skipped') throw new HttpError(400, `decisions.${k} must be "approved" or "skipped"`)
      decisions[k] = v
    }
    let state
    try { state = submitReview(manager.filesOf(req.params.id), decisions) }
    catch (e) { throw new HttpError(400, e instanceof Error ? e.message : String(e)) }
    if (!state) throw new HttpError(404, 'this run has no pending review')
    return state
  })
  app.get<{ Params: { id: string; kind: string; name: string } }>('/api/runs/:id/artifacts/:kind/:name', async (req, reply) => {
    runOr404(req.params.id)
    const files = manager.filesOf(req.params.id)
    const kind = req.params.kind as ArtifactKind
    const listed = files.listArtifacts().find((a) => a.kind === kind && a.name === req.params.name)
    if (!ARTIFACT_KINDS.includes(kind) || !listed) throw new HttpError(404, 'artifact not found')
    const full = join(files.dir, kind, listed.name)
    return reply
      .header('content-type', MIME[extname(full).toLowerCase()] ?? 'application/octet-stream')
      .header('x-content-type-options', 'nosniff')
      .header('content-disposition', kind === 'downloads' ? contentDisposition(listed.name) : 'inline')
      .send(createReadStream(full))
  })

  /* ---- 识图标注: a priceMatch run's rows wait on a person to pick which candidates are the same product ---- */
  app.get('/api/annotate', async () => {
    const runs = store.listRuns(500)
    const withAnnotate = runs
      .map((r) => ({ run: r, state: readAnnotate(manager.filesOf(r.id)) }))
      .filter((x): x is { run: typeof runs[number]; state: NonNullable<ReturnType<typeof readAnnotate>> } => x.state !== null)
    return withAnnotate.map(({ run, state }) => ({
      id: run.id,
      task_file: run.task_file,
      task_name: run.task_name,
      status: run.status,
      created_at: run.created_at,
      stage: state.stage,
      total: state.totalRows ?? state.rows.length,
      searched: state.rows.length,
      ready: state.rows.filter((row) => row.status === 'ready').length,
      done: state.rows.filter((row) => row.status === 'done' || row.status === 'no-candidates' || row.status === 'skipped').length,
    }))
  })
  app.get<{ Params: { id: string } }>('/api/annotate/:id', async (req) => {
    runOr404(req.params.id)
    const files = manager.filesOf(req.params.id)
    const state = readAnnotate(files)
    if (!state) throw new HttpError(404, 'this run has no annotation data')
    const decisions = readDecisions(files)
    return { ...state, decisions: decisions.decisions, drafts: decisions.drafts ?? {}, finish: decisions.finish }
  })
  app.post<{ Params: { id: string }; Body: { row?: unknown; quotes?: unknown } }>('/api/annotate/:id/draft', async (req) => {
    runOr404(req.params.id)
    const { row, quotes } = req.body ?? {}
    if (typeof row !== 'string' || !quotes || typeof quotes !== 'object' || Array.isArray(quotes)) throw new HttpError(400, '报价草稿无效')
    const err = saveQuotes(manager.filesOf(req.params.id), row, quotes as Record<string, Quote>)
    if (err) throw new HttpError(400, err)
    return { ok: true }
  })
  app.post<{ Params: { id: string }; Body: { row?: unknown; verdict?: unknown; cardIds?: unknown } }>(
    '/api/annotate/:id/decide',
    async (req) => {
      runOr404(req.params.id)
      const b = req.body ?? {}
      if (typeof b.row !== 'string' || b.row === '') throw new HttpError(400, 'row is required')
      if (b.verdict !== 'same' && b.verdict !== 'none' && b.verdict !== 'skip') throw new HttpError(400, 'verdict must be "same" | "none" | "skip"')
      const cardIds = b.cardIds === undefined ? [] : textList(b.cardIds, 'cardIds', 500)
      const err = submitDecision(manager.filesOf(req.params.id), b.row, b.verdict, cardIds)
      if (err) throw new HttpError(400, err)
      return { ok: true }
    },
  )
  app.post<{ Params: { id: string } }>('/api/annotate/:id/finish', async (req) => {
    runOr404(req.params.id)
    requestFinish(manager.filesOf(req.params.id))
    return { ok: true }
  })

  /* ---- schedules ---- */
  app.get('/api/schedules', async () => scheduler.list())
  app.post<{ Body: { file?: unknown; cron?: unknown; enabled?: unknown } }>('/api/schedules', async (req, reply) => {
    const b = req.body ?? {}
    if (typeof b.file !== 'string' || typeof b.cron !== 'string') throw new HttpError(400, 'file and cron are required')
    return reply.code(201).send(scheduler.create(b.file, b.cron, b.enabled !== false))
  })
  app.patch<{ Params: { id: string }; Body: { cron?: unknown; enabled?: unknown } }>('/api/schedules/:id', async (req) => {
    const b = req.body ?? {}
    return scheduler.update(int(req.params.id, -1, -1, Number.MAX_SAFE_INTEGER), {
      cron: typeof b.cron === 'string' ? b.cron : undefined,
      enabled: typeof b.enabled === 'boolean' ? b.enabled : undefined,
    })
  })
  app.delete<{ Params: { id: string } }>('/api/schedules/:id', async (req, reply) => {
    scheduler.remove(int(req.params.id, -1, -1, Number.MAX_SAFE_INTEGER))
    return reply.code(204).send()
  })

  /* ---- workflows: a graph of tasks, each node runs as an ordinary task run ---- */
  const wfRunOr404 = (id: string) => {
    const row = store.getWorkflowRun(id)
    if (!row) throw new HttpError(404, 'workflow run not found')
    return row
  }
  app.get('/api/workflows', async () => library.list())
  app.get<{ Params: { file: string } }>('/api/workflows/:file', async (req) => ({
    file: req.params.file,
    workflow: library.load(req.params.file),
  }))
  app.put<{ Params: { file: string }; Body: { workflow?: unknown } }>('/api/workflows/:file', async (req) => {
    const r = parseWorkflow(req.body?.workflow)
    if (!r.ok) throw new HttpError(422, 'workflow is invalid, not saved', r.errors)
    library.write(req.params.file, r.workflow)
    return { file: req.params.file, saved: true }
  })
  app.delete<{ Params: { file: string } }>('/api/workflows/:file', async (req, reply) => {
    library.remove(req.params.file)
    return reply.code(204).send()
  })
  app.post<{ Body: { workflow?: unknown } }>('/api/workflows/validate', async (req) => {
    const r = parseWorkflow(req.body?.workflow)
    return r.ok ? { valid: true, errors: [] } : { valid: false, errors: r.errors }
  })

  app.get<{ Querystring: { limit?: string; workflow?: string } }>('/api/workflow-runs', async (req) =>
    store.listWorkflowRuns(int(req.query.limit, 50, 1, 200), req.query.workflow).map(toView),
  )
  app.post<{ Body: { file?: unknown; headless?: unknown; maxPages?: unknown; maxItems?: unknown; inputs?: unknown } }>(
    '/api/workflow-runs',
    async (req, reply) => {
      const b = req.body ?? {}
      if (typeof b.file !== 'string') throw new HttpError(400, 'file is required')
      if (startingWorkflows.has(b.file)) throw new HttpError(409, '该工作流正在启动，请稍候')
      startingWorkflows.add(b.file)
      try {
      const problems = await workflowPreflight(library.load(b.file), tasks, paths, (p, spec) => manager.checkProfile(spec.profile, () => check1688Profile(p, spec)))
      if (problems.length) throw new HttpError(409, '启动前登录自检未通过：' + problems.map((p) => p.site + '：' + p.reason).join('；') + '。请在“登录状态”中登录后关闭登录窗口，再重新运行。')
      const run = workflows.start(b.file, {
        trigger: 'manual',
        headless: typeof b.headless === 'boolean' ? b.headless : undefined,
        maxPages: b.maxPages === undefined ? undefined : int(b.maxPages, 1, 1, 1000),
        maxItems: b.maxItems === undefined ? undefined : int(b.maxItems, 1, 1, 1_000_000),
        inputs: inputsOf(b.inputs),
      })
      return reply.code(202).send(run)
      } finally {
        startingWorkflows.delete(b.file)
      }
    },
  )
  app.get<{ Params: { id: string } }>('/api/workflow-runs/:id', async (req) => toView(wfRunOr404(req.params.id)))
  app.post<{ Params: { id: string } }>('/api/workflow-runs/:id/cancel', async (req) => workflows.cancel(req.params.id))
  app.post<{ Params: { id: string; node: string }; Body: { downstream?: unknown } }>('/api/workflow-runs/:id/nodes/:node/rerun', async (req, reply) => {
    const downstream = req.body?.downstream
    if (downstream !== undefined && typeof downstream !== 'boolean') throw new HttpError(400, 'downstream must be true or false')
    return reply.code(202).send(workflows.rerunNode(req.params.id, req.params.node, { downstream }))
  })
  app.delete<{ Params: { id: string } }>('/api/workflow-runs/:id', async (req, reply) => {
    workflows.remove(req.params.id)
    return reply.code(204).send()
  })

  /* ---- login profiles + interactive sessions ---- */
  app.get('/api/profiles', async () =>
    existsSync(paths.profiles)
      ? readdirSync(paths.profiles)
          .filter((f) => f.endsWith('.json'))
          .map((f) => ({ name: f.slice(0, -5), savedAt: statSync(join(paths.profiles, f)).mtime.toISOString() }))
      : [],
  )
  app.delete<{ Params: { name: string } }>('/api/profiles/:name', async (req, reply) => {
    const file = safeFile(paths.profiles, `${req.params.name}.json`, /^[\w\u4e00-\u9fa5][\w.\u4e00-\u9fa5-]{0,79}\.json$/)
    if (!existsSync(file)) throw new HttpError(404, 'profile not found')
    unlinkSync(file)
    return reply.code(204).send()
  })
  app.get('/api/sessions', async () => manager.listSessions())
  app.post('/api/sessions/ali1688', async (_req, reply) => {
    const s = await manager.openPersistentLogin('ali1688', 'https://s.1688.com')
    return reply.code(201).send({ id: s.id, url: s.url, profile: s.profile })
  })
  app.post('/api/sessions/lotmi-seller', async (_req, reply) => {
    const s = await manager.openPersistentLogin('ozon-seller-16', 'https://seller.lotmi-market.com/app/products')
    return reply.code(201).send({ id: s.id, url: s.url, profile: s.profile })
  })
  app.post<{ Body: { url?: unknown; profile?: unknown; headless?: unknown } }>('/api/sessions', async (req, reply) => {
    const b = req.body ?? {}
    if (typeof b.url !== 'string' || !isHttp(b.url)) throw new HttpError(400, 'url must be an absolute http(s) URL')
    if (b.profile !== undefined && (typeof b.profile !== 'string' || !SAFE_NAME.test(b.profile))) throw new HttpError(400, 'invalid profile name')
    const s = await manager.openSession({
      url: b.url,
      profile: b.profile as string | undefined,
      headless: typeof b.headless === 'boolean' ? b.headless : true,
    })
    return reply.code(201).send({ id: s.id, url: s.url, profile: s.profile })
  })
  app.post<{ Params: { id: string }; Body: { profile?: unknown } }>('/api/sessions/:id/save', async (req) => {
    if (typeof req.body?.profile !== 'string') throw new HttpError(400, 'profile is required')
    return { profile: await manager.saveSession(req.params.id, req.body.profile) }
  })
  app.delete<{ Params: { id: string } }>('/api/sessions/:id', async (req, reply) => {
    await manager.closeSession(req.params.id)
    return reply.code(204).send()
  })

  /* ---- live view (runs and sessions share one socket protocol) ---- */
  app.get<{ Params: { id: string } }>('/api/live/:id', { websocket: true }, async (socket, req) => {
    const id = req.params.id
    const page = manager.livePage(id)
    if (!page || page.isClosed()) {
      socket.close(1008, 'nothing to watch for this id')
      return
    }
    const isSession = manager.listSessions().some((s) => s.id === id)
    // A running task is watch-only unless it was started in a visible window; sessions are fully interactive.
    // An ozonSeller run is the one task kind that can block on a login wall or antibot challenge and needs
    // a person to clear it by hand in this same window, so it stays interactive too.
    const interactive = isSession || manager.isInteractiveJob(id)
    await attachLive(socket, page, { readOnly: !interactive })
  })

  /** Brings this run/session's real browser window to the front (restoring it onto the primary monitor first
   *  if it was moved off-screen or minimized), for when a person wants the real window instead of (or in
   *  addition to) the console's own live view -- e.g. a password manager or a QR code scanned by another app. */
  app.post<{ Params: { id: string } }>('/api/live/:id/focus', async (req, reply) => {
    const page = manager.livePage(req.params.id)
    if (!page || page.isClosed()) throw new HttpError(404, 'nothing to focus for this id')
    await focusBrowserWindowOnScreen(page)
    return reply.code(204).send()
  })

  /* ---- server-sent events: the console refetches on "run" and appends "log" lines ---- */
  app.get('/api/events', (req, reply) => {
    reply.hijack()
    const res = reply.raw
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    const write = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    const onRun = (id: string) => write('run', { id })
    const onLog = (id: string, entry: unknown) => write('log', { id, entry })
    const onPage = (id: string) => write('page', { id })
    const onWorkflow = (id: string) => write('workflow', { id })
    manager.events.on('run', onRun)
    manager.events.on('log', onLog)
    manager.events.on('page', onPage)
    manager.events.on('workflow', onWorkflow)
    const ping = setInterval(() => res.write(': ping\n\n'), 20_000)
    write('hello', {})
    req.raw.on('close', () => {
      clearInterval(ping)
      manager.events.off('run', onRun)
      manager.events.off('log', onLog)
      manager.events.off('page', onPage)
      manager.events.off('workflow', onWorkflow)
    })
  })

  /* ---- the built console, when it exists ---- */
  if (existsSync(paths.web)) {
    // Files are looked up per request, so a rebuild does not need a server restart.
    await app.register(fastifyStatic, { root: paths.web })
    app.setNotFoundHandler((req, reply) => {
      if (req.method !== 'GET' || req.url.startsWith('/api/')) {
        return reply.code(404).send({ error: 'not found' })
      }
      return reply.sendFile('index.html')
    })
  }

  scheduler.start()

  return {
    app,
    paths,
    store,
    manager,
    scheduler,
    workflows,
    async close() {
      workflows.shutdown()
      await scheduler.stop()
      await manager.shutdown()
      workflows.dispose()
      await app.close()
      store.close()
    },
  }
}
