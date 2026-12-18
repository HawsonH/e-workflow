import { existsSync, readFileSync } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { launchBrowser, newContext, resolveBrowser } from './browser'
import { InputError, prepareTask } from './inputs'
import { RunFiles } from './output'
import { createPaths, defaultRoot, ensureDirs, SAFE_NAME } from './paths'
import { runTask, type RunEvent } from './runner'
import { createApp } from './server'
import { parseTask, type Task } from './schema'
import { runSheetTask } from './sheet-runner'
import { runSheetImagesTask } from './sheet-images-runner'
import { runOzonTask } from './ozon-runner'
import { runOzonImageTask } from './ozon-image-runner'
import { runPluginCallTask } from './plugin-runner'
import { runPriceMatchTask } from './price-match-runner'
import { runSheetMergeTask } from './sheet-merge-runner'
import { runAli1688PriceMatchTask } from './ali1688-price-match-runner'
import { SkuDatabase } from './sku-db'
import { Store } from './db'
import { runSkuCheck, runSkuRecord } from './sku-runner'
import { runAli1688ImageTask } from './ali1688-image-runner'
import { runAli1688DetailTask } from './ali1688-detail-runner'
import { runOzonSellerTask } from './ozon-seller-runner'
import { runPricingTask } from './pricing-runner'
import { runLotmiOrders, runOrderCost } from './lotmi-orders-runner'
import { errMsg, newRunId } from './util'

const HELP = `webspider - Playwright browser controller and batch scraping console

Usage:
  cli validate <task.yaml>             check a task file
  cli run <task.yaml> [options]        run a task now and write results to runs/
      --headed                         show the browser window
      --max-pages N                    stop the list after N pages
      --max-items N                    stop after N items
      --input name=value               give a value to a task input (repeatable)
      --resume <run-id>                continue an earlier run folder
  cli login <profile> <url>            open a visible browser, log in by hand, press Enter to save
  cli server [--port 8787]             start the console on 127.0.0.1
  cli doctor                           show which browser will be used
`

function resolveTaskPath(root: string, arg: string): string {
  if (isAbsolute(arg) || existsSync(resolve(arg))) return resolve(arg)
  return join(root, 'tasks', arg)
}

function loadTaskFile(path: string): Task {
  if (!existsSync(path)) throw new Error(`task file not found: ${path}`)
  const r = parseTask(readFileSync(path, 'utf8'))
  if (!r.ok) {
    console.error(`${basename(path)} is invalid:`)
    for (const e of r.errors) console.error(`  - ${e}`)
    process.exit(2)
  }
  return r.task
}

async function cmdRun(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      headed: { type: 'boolean', default: false },
      'max-pages': { type: 'string' },
      'max-items': { type: 'string' },
      input: { type: 'string', multiple: true },
      resume: { type: 'string' },
    },
  })
  if (!positionals[0]) throw new Error('usage: cli run <task.yaml> [--headed] [--max-pages N] [--max-items N]')
  const paths = createPaths(defaultRoot)
  ensureDirs(paths)
  const task = loadTaskFile(resolveTaskPath(paths.root, positionals[0]))
  const num = (v: string | undefined, name: string) => {
    if (v === undefined) return undefined
    const n = Number(v)
    if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a positive integer`)
    return n
  }
  const maxPages = num(values['max-pages'], 'max-pages')
  const maxItems = num(values['max-items'], 'max-items')
  const given: Record<string, string> = {}
  for (const pair of values.input ?? []) {
    const at = pair.indexOf('=')
    if (at < 1) throw new Error(`--input needs name=value (got "${pair}")`)
    given[pair.slice(0, at)] = pair.slice(at + 1)
  }
  try {
    prepareTask(task, given)
  } catch (e) {
    if (e instanceof InputError) throw new Error(e.message)
    throw e
  }
  const id = values.resume ?? newRunId(task.name)
  if (values.resume && !SAFE_NAME.test(values.resume)) throw new Error('invalid run id')
  const files = new RunFiles(join(paths.runs, id))
  if (values.resume && !existsSync(files.dir)) throw new Error(`run folder not found: ${files.dir}`)

  const controller = new AbortController()
  process.once('SIGINT', () => {
    console.error('\nstopping, saving what was collected...')
    controller.abort()
  })

  const onEvent = (e: RunEvent) => {
    if (e.type === 'log') {
      files.appendLog(e.level, e.message)
      console.log(`[${e.level}] ${e.message}`)
    }
  }
  const headless = values.headed ? false : task.headless
  console.log(
    `run ${id} (${task.sheet ? 'spreadsheet' : task.sheetImages ? 'sheetImages' : task.ozon ? 'ozon' : task.ozonImage ? 'ozonImage' : task.pluginCall ? 'pluginCall' : task.priceMatch ? 'priceMatch' : task.ali1688Image ? 'ali1688Image' : task.ali1688Detail ? 'ali1688Detail' : task.ozonSeller ? 'ozonSeller' : task.pricing ? 'pricing' : headless ? 'headless' : 'visible'})`,
  )
  // A spreadsheet task only reads a file, and an ozon/ozonImage/pluginCall/priceMatch/ali1688Image/ali1688Detail/
  // ozonSeller task opens its own persistent context, and a pricing task opens no browser at all, so none
  // of them uses this shared browser.
  const browser =
    task.sheet ||
    task.sheetImages ||
    task.lotmiOrders ||
    task.orderCost ||
    task.skuCheck ||
    task.skuRecord ||
    task.ali1688PriceMatch ||
    task.sheetMerge ||
    task.ozon ||
    task.ozonImage ||
    task.pluginCall ||
    task.priceMatch ||
    task.ali1688Image ||
    task.ali1688Detail ||
    task.ozonSeller ||
    task.pricing
      ? undefined
      : await launchBrowser({ headless })
  try {
    const skuStore = task.skuCheck || task.skuRecord || task.ozonSeller || task.lotmiOrders ? new Store(paths.db) : null
    const result = skuStore && task.skuCheck
      ? await runSkuCheck(task, { files, paths, db: new SkuDatabase(skuStore), signal: controller.signal, inputs: given }).finally(() => skuStore.close())
      : skuStore && task.skuRecord
        ? await runSkuRecord(task, { files, paths, db: new SkuDatabase(skuStore), signal: controller.signal, inputs: given }).finally(() => skuStore.close())
      : task.lotmiOrders
        ? await runLotmiOrders(task, { files, paths, signal: controller.signal, inputs: given, onEvent, skuDb: skuStore ? new SkuDatabase(skuStore) : undefined }).finally(() => skuStore?.close())
      : task.orderCost
        ? await runOrderCost(task, { files, paths, signal: controller.signal, inputs: given, onEvent })
      : browser
      ? await runTask(task, { files, paths, browser, signal: controller.signal, maxPages, maxItems, inputs: given, onEvent })
      : task.ali1688PriceMatch
        ? await runAli1688PriceMatchTask(task, { files, paths, signal: controller.signal, inputs: given })
        : task.sheetMerge
          ? await runSheetMergeTask(task, { files, paths, signal: controller.signal, inputs: given })
      : task.ozon
        ? await runOzonTask(task, { files, paths, signal: controller.signal, inputs: given, onEvent })
        : task.ozonImage
          ? await runOzonImageTask(task, { files, paths, signal: controller.signal, inputs: given, onEvent })
          : task.pluginCall
            ? await runPluginCallTask(task, { files, paths, signal: controller.signal, inputs: given, onEvent })
            : task.sheetImages
              ? await runSheetImagesTask(task, { files, paths, signal: controller.signal, inputs: given, onEvent })
              : task.priceMatch
                ? await runPriceMatchTask(task, { files, paths, signal: controller.signal, inputs: given, onEvent })
                : task.ali1688Image
                  ? await runAli1688ImageTask(task, { files, paths, signal: controller.signal, inputs: given, onEvent })
                  : task.ali1688Detail
                    ? await runAli1688DetailTask(task, { files, paths, signal: controller.signal, inputs: given, onEvent })
                    : task.ozonSeller
                      ? await runOzonSellerTask(task, { files, paths, signal: controller.signal, inputs: given, onEvent, skuDb: skuStore ? new SkuDatabase(skuStore) : undefined }).finally(() => skuStore?.close())
                      : task.pricing
                        ? await runPricingTask(task, { files, paths, signal: controller.signal, inputs: given, onEvent })
                        : await runSheetTask(task, { files, paths, signal: controller.signal, inputs: given, onEvent })
    files.writeMeta({ id, task: basename(positionals[0]), name: task.name, ...result, finishedAt: new Date().toISOString() })
    console.log(`\n${result.status}: ${result.items} items, ${result.pages} list pages, ${result.errors} errors`)
    console.log(`results: ${files.dir}`)
    return result.status === 'succeeded' ? 0 : result.status === 'cancelled' ? 130 : 1
  } finally {
    await browser?.close().catch(() => undefined)
  }
}

async function cmdLogin(argv: string[]): Promise<number> {
  const [profile, url] = argv
  if (!profile || !url) throw new Error('usage: cli login <profile> <url>')
  if (!SAFE_NAME.test(profile)) throw new Error('profile may only contain letters, digits, dot, dash, underscore')
  try {
    const p = new URL(url).protocol
    if (p !== 'http:' && p !== 'https:') throw new Error()
  } catch {
    throw new Error('url must be an absolute http(s) URL')
  }
  const paths = createPaths(defaultRoot)
  ensureDirs(paths)
  const file = join(paths.profiles, `${profile}.json`)
  const browser = await launchBrowser({ headless: false })
  try {
    const context = await newContext(browser, { storageState: file })
    const page = await context.newPage()
    await page.goto(url).catch((e: unknown) => console.error(`could not load page: ${errMsg(e).split('\n')[0]}`))
    console.log('Log in in the browser window, then come back here and press Enter to save the session.')
    await new Promise<void>((done) => {
      process.stdin.resume()
      process.stdin.once('data', () => done())
      page.once('close', () => done())
    })
    if (page.isClosed()) {
      console.error('the window was closed before saving, nothing written')
      return 1
    }
    await context.storageState({ path: file })
    console.log(`saved ${file}`)
    await context.close()
    return 0
  } finally {
    process.stdin.pause()
    await browser.close().catch(() => undefined)
  }
}

async function cmdServer(argv: string[]): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { port: { type: 'string', default: process.env.PORT ?? '8787' } } })
  const port = Number(values.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid --port')
  const a = await createApp(defaultRoot, { logger: true })
  await a.app.listen({ host: '127.0.0.1', port })
  console.log(`console: http://127.0.0.1:${port}`)
  const stop = async () => {
    console.log('shutting down...')
    await a.close().catch(() => undefined)
    process.exit(0)
  }
  process.once('SIGINT', () => void stop())
  process.once('SIGTERM', () => void stop())
  return await new Promise<number>(() => undefined)
}

async function main(): Promise<number> {
  const [cmd, ...rest] = process.argv.slice(2)
  switch (cmd) {
    case 'validate': {
      if (!rest[0]) throw new Error('usage: cli validate <task.yaml>')
      const path = resolveTaskPath(defaultRoot, rest[0])
      const task = loadTaskFile(path)
      console.log(`ok: ${task.name} (${task.steps.length} steps${task.collect ? ', collect' : ''})`)
      return 0
    }
    case 'run':
      return cmdRun(rest)
    case 'login':
      return cmdLogin(rest)
    case 'server':
      return cmdServer(rest)
    case 'doctor': {
      const b = resolveBrowser()
      console.log(`browser source: ${b.source}`)
      console.log(`executable:     ${b.executablePath ?? '(playwright default)'}`)
      return 0
    }
    default:
      console.log(HELP)
      return cmd ? 1 : 0
  }
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(errMsg(e))
    process.exit(1)
  },
)
