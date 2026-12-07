import { join } from 'node:path'
import type { BrowserContext, Page } from 'playwright'
import { launchPersistentBrowserContext, recordingDir, resolveExtensionBrowser } from './browser'
import { BRIDGE_CALLS, callViaBridge, describeError, loginDbe, pingPlugin } from './dbe-plugin'
import { prepareTask } from './inputs'
import type { RunFiles } from './output'
import { fromRoot, type Paths } from './paths'
import type { RunEvent, RunResult } from './runner'
import type { PluginCall, PluginCallSpec, Task } from './schema'
import { errMsg } from './util'

export interface PluginRunOptions {
  files: RunFiles
  paths: Paths
  signal: AbortSignal
  inputs?: Record<string, string>
  onEvent?: (e: RunEvent) => void
  onPage?: (page: Page | null) => void
}

/** One result row: what was called, whether it worked, and what came back as JSON text. */
export interface PluginCallRow {
  call: string
  ok: boolean
  error: string
  count: number | null
  result: string
}

/** The count a result has when it is a list, so a later node can tell "nothing found" from "failed". */
function countOf(result: unknown): number | null {
  return Array.isArray(result) ? result.length : null
}

function labelOf(call: PluginCall): string {
  switch (call.type) {
    case 'ping':
      return 'ping'
    case 'getOzonSellerList':
      return `getOzonSellerList(${call.productId})`
    case 'setOzonCurrency':
      return `setOzonCurrency(${call.currencyCode})`
  }
}

/** Run one call. The plugin's answers are returned as they are; a thrown error means the call itself failed. */
async function runCall(page: Page, call: PluginCall, timeoutMs: number): Promise<unknown> {
  switch (call.type) {
    case 'ping': {
      const r = await pingPlugin(page, timeoutMs)
      if (!r.alive) throw new Error('插件在这个页面上没有存活')
      return r
    }
    case 'getOzonSellerList':
      return callViaBridge(page, BRIDGE_CALLS.getOzonSellerList, { productId: call.productId }, timeoutMs)
    case 'setOzonCurrency':
      return callViaBridge(page, BRIDGE_CALLS.setOzonCurrency, { currencyCode: call.currencyCode }, timeoutMs)
  }
}

/**
 * Open the persistent, extension-loaded profile, log the dbe plugin in, and run a fixed list of its functions.
 * One row is written per call; a failed call is recorded and the next one still runs. The run fails when every
 * call failed, and succeeds with errors counted when only some did.
 */
export async function runPluginCallTask(task: Task, opts: PluginRunOptions): Promise<RunResult> {
  const { files, paths, signal } = opts
  if (!task.pluginCall) throw new Error('this task has no "pluginCall" block')
  files.init()

  const spec = prepareTask(task, opts.inputs).task.pluginCall as PluginCallSpec
  const extensionDir = fromRoot(paths, spec.extension)
  const log = (level: 'info' | 'warn' | 'error', message: string) => opts.onEvent?.({ type: 'log', level, message })
  const stats = { items: 0, errors: 0 }
  const progress = () => opts.onEvent?.({ type: 'progress', items: stats.items, pages: 1, errors: stats.errors })

  let context: BrowserContext
  try {
    log('info', `浏览器: ${resolveExtensionBrowser().source}`)
    context = await launchPersistentBrowserContext({
      userDataDir: join(paths.extProfiles, spec.profile),
      extensionDir,
      recordVideoDir: recordingDir(files.dir),
    })
  } catch (e) {
    const message = describeError(e)
    log('error', message)
    files.finalizeCsv()
    return { status: 'failed', items: 0, pages: 0, errors: 1, error: message }
  }
  context.setDefaultTimeout(task.limits.timeout)
  context.setDefaultNavigationTimeout(task.limits.timeout)
  const onAbort = () => void context.close().catch(() => undefined)
  signal.addEventListener('abort', onAbort, { once: true })

  let cancelled = false
  let failure: string | undefined
  try {
    const login = await loginDbe(context, extensionDir, join(paths.profiles, `${spec.erpLogin ?? 'dbe'}.json`))
    if (login.problem) log('warn', login.problem)
    else log('info', login.source === 'saved login' ? '大白鹅插件已用保存的ERP登录态登录' : '大白鹅插件沿用配置目录里已有的登录态')

    const page = context.pages()[0] ?? (await context.newPage())
    opts.onPage?.(page)
    // The plugin's script only runs once a page of a matching address has loaded, so open one before the first call.
    await page.goto(spec.pageUrl, { waitUntil: 'domcontentloaded' })

    for (const call of spec.calls) {
      if (signal.aborted) throw new Error('__cancelled__')
      const label = labelOf(call)
      const row: PluginCallRow = { call: label, ok: false, error: '', count: null, result: '' }
      try {
        const result = await runCall(page, call, spec.callTimeout)
        row.ok = true
        row.count = countOf(result)
        row.result = JSON.stringify(result ?? null)
        log('info', `${label}: 成功${row.count !== null ? `，${row.count} 条` : ''}`)
      } catch (e) {
        row.error = describeError(e)
        stats.errors++
        log('warn', `${label}: 失败（${row.error}）`)
      }
      files.appendItem({ ...row, _key: `${files.readItems().length}:${label}`, _scrapedAt: new Date().toISOString() })
      stats.items++
      progress()
    }
    if (stats.errors === spec.calls.length) failure = '所有插件调用都失败了'
  } catch (e) {
    if (errMsg(e) === '__cancelled__' || signal.aborted) cancelled = true
    else {
      stats.errors++
      failure = describeError(e)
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
