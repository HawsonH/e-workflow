import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserContext, Page } from 'playwright'
import { waitOut1688Verify } from './ali1688-common'
import { launchPersistentBrowserContext, recordingDir, resolveExtensionBrowser } from './browser'
import { prepareTask } from './inputs'
import { loadImage } from './ozon-image-runner'
import type { RunFiles } from './output'
import { fromRoot, type Paths } from './paths'
import type { RunEvent, RunResult } from './runner'
import type { Ali1688ImageSpec, Task } from './schema'
import { errMsg } from './util'

export interface Ali1688ImageRunOptions {
  files: RunFiles
  paths: Paths
  signal: AbortSignal
  /** Values for the task's declared inputs. Missing ones fall back to the defaults. */
  inputs?: Record<string, string>
  onEvent?: (e: RunEvent) => void
  /** Called with the page a person can watch, and with null when it is gone. */
  onPage?: (page: Page | null) => void
}

const EXT_OF: Record<string, string> = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' }

/**
 * Opens 1688's search-by-image page, uploads the picture through the page's own file chooser (so the
 * request carries the site's real cookies, headers and anti-bot fingerprint instead of a hand-built
 * API call), and leaves the result page open. This node never reads the result cards: that is what
 * ali1688Detail is for, given the result page's URL.
 */
export async function runAli1688ImageTask(task: Task, opts: Ali1688ImageRunOptions): Promise<RunResult> {
  const { files, paths, signal } = opts
  const spec = task.ali1688Image
  if (!spec) throw new Error('this task has no "ali1688Image" block')
  files.init()

  const prepared = prepareTask(task, opts.inputs)
  const specResolved = prepared.task.ali1688Image as Ali1688ImageSpec

  const log = (level: 'info' | 'warn' | 'error', message: string) => opts.onEvent?.({ type: 'log', level, message })
  const progress = (items: number, errors: number) => opts.onEvent?.({ type: 'progress', items, pages: 1, errors })
  const stats = { items: 0, errors: 0 }

  let image: Awaited<ReturnType<typeof loadImage>>
  try {
    image = await loadImage(specResolved.image, specResolved.timeoutMs)
  } catch (e) {
    const message = errMsg(e).split('\n')[0]
    log('error', message)
    files.finalizeCsv()
    return { status: 'failed', items: 0, pages: 0, errors: 1, error: message }
  }
  log('info', `图片来源: ${image.source === 'url' ? 'URL' : '本地文件'} ${image.label}（${image.mime}, ${(image.bytes.length / 1024).toFixed(0)}KB）`)

  // setInputFiles needs a real path on disk, so the downloaded/loaded bytes are written to a scratch file.
  const scratchDir = mkdtempSync(join(tmpdir(), 'ali1688-img-'))
  const scratchFile = join(scratchDir, `upload${EXT_OF[image.mime] ?? '.jpg'}`)
  writeFileSync(scratchFile, image.bytes)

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
    rmSync(scratchDir, { recursive: true, force: true })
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
    log('info', `打开 ${specResolved.baseUrl}`)
    await page.goto(specResolved.baseUrl, { waitUntil: 'domcontentloaded' })
    await waitOut1688Verify(page, log, specResolved.limits.antibotTimeout, signal)
    checkAbort()

    log('info', '正在上传图片')
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser', { timeout: specResolved.timeoutMs }),
      page.locator('[class*="search-by-pic" i], [class*="img-search" i], input[type="file"]').first().click({ trial: false }).catch(() => undefined),
    ])
    await chooser.setFiles(scratchFile)
      const searchButton = page.getByText('搜索图片', { exact: true }).first()
      await searchButton.waitFor({ state: 'visible', timeout: Math.min(specResolved.timeoutMs, 5000) }).then(() => searchButton.click()).catch(() => undefined)
    await waitOut1688Verify(page, log, specResolved.limits.antibotTimeout, signal)
    checkAbort()

    // 1688 navigates to the result page itself once the upload is processed; wait for the URL to settle there.
    await page.waitForURL(/\/(youyuan|image_search)/i, { timeout: specResolved.timeoutMs }).catch(() => undefined)
    const url = page.url()
    const imageId = new URL(url).searchParams.get('imageId') ?? new URL(url).searchParams.get('image_id') ?? ''

    files.appendItem({
      url,
      imageId,
      source: image.source,
      input: specResolved.image,
      _key: url,
      _scrapedAt: new Date().toISOString(),
    })
    stats.items++
    progress(stats.items, stats.errors)
  } catch (e) {
    if (errMsg(e) === '__cancelled__' || signal.aborted) {
      cancelled = true
    } else {
      stats.errors++
      failure = errMsg(e).split('\n')[0]
      log('error', failure)
    }
  } finally {
    signal.removeEventListener('abort', onAbort)
    opts.onPage?.(null)
    await context.close().catch(() => undefined)
    rmSync(scratchDir, { recursive: true, force: true })
    files.finalizeCsv()
  }

  if (cancelled) return { status: 'cancelled', items: stats.items, pages: 1, errors: stats.errors }
  if (failure) return { status: 'failed', items: stats.items, pages: 1, errors: stats.errors, error: failure }
  return { status: 'succeeded', items: stats.items, pages: 1, errors: stats.errors }
}
