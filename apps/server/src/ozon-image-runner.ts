import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { BrowserContext, Page } from 'playwright'
import { focusBrowserWindowOnScreen, launchPersistentBrowserContext, recordingDir, resolveExtensionBrowser } from './browser'
import { ozonChallenge } from './ozon-challenge'
import { MAX_IMAGE_BYTES, sniffMime } from './image-sniff'
import { erpTokenFromState } from './ozon-runner'
import { prepareTask } from './inputs'
import type { RunFiles } from './output'
import { fromRoot, type Paths } from './paths'
import type { RunEvent, RunResult } from './runner'
import type { OzonImageSpec, Task } from './schema'
import { errMsg } from './util'

export interface OzonImageRunOptions {
  files: RunFiles
  paths: Paths
  signal: AbortSignal
  /** Values for the task's declared inputs. Missing ones fall back to the defaults. */
  inputs?: Record<string, string>
  onEvent?: (e: RunEvent) => void
  /** Called with the page a person can watch, and with null when it is gone. */
  onPage?: (page: Page | null) => void
}

function isHttpUrl(s: string): boolean {
  try {
    const p = new URL(s).protocol
    return p === 'http:' || p === 'https:'
  } catch {
    return false
  }
}

interface LoadedImage {
  bytes: Buffer
  mime: string
  source: 'url' | 'file'
  /** File name or URL, kept short for the log and the output item. */
  label: string
}

/** Downloads or reads the image, then rejects anything that is not a small JPEG/PNG/WebP. */
export async function loadImage(input: string, timeoutMs: number): Promise<LoadedImage> {
  let bytes: Buffer
  let source: 'url' | 'file'
  let label: string
  if (isHttpUrl(input)) {
    source = 'url'
    label = input
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), Math.min(20_000, timeoutMs))
    try {
      const res = await fetch(input, { signal: controller.signal })
      if (!res.ok) throw new Error(`下载图片失败: HTTP ${res.status}`)
      bytes = Buffer.from(await res.arrayBuffer())
    } finally {
      clearTimeout(timer)
    }
  } else {
    if (!isAbsolute(input)) throw new Error('本地图片路径必须是绝对路径')
    if (!existsSync(input) || !statSync(input).isFile()) throw new Error(`图片文件不存在: ${input}`)
    source = 'file'
    label = input.replace(/^.*[\\/]/, '')
    bytes = readFileSync(input)
  }
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error(`图片超过 10MB（实际 ${(bytes.length / 1024 / 1024).toFixed(1)}MB）`)
  const mime = sniffMime(bytes)
  if (!mime) throw new Error('不支持的图片格式，只接受 JPEG、PNG 或 WebP')
  return { bytes, mime, source, label }
}

interface UploadResult {
  imageId: string
  imageSrc: string | null
}

/**
 * Uploads the image from inside the page (so the request carries the site's own cookies and
 * origin) and returns the parsed response. The in-page function must stay free of outer-scope
 * helpers bound to a `const name = () => {}`: tsx's esbuild keepNames would wrap it in a call to
 * an injected __name() that only exists in the module scope, not inside page.evaluate's sandbox.
 */
export async function uploadImage(page: Page, base64: string, mime: string, timeoutMs: number): Promise<UploadResult> {
  return page.evaluate(
    async ({ base64, mime, timeoutMs }) => {
      const binary = atob(base64)
      const buf = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i++) buf[i] = binary.charCodeAt(i)
      const blob = new Blob([buf], { type: mime })
      const bitmap = await createImageBitmap(blob)
      const sourceMetadata = JSON.stringify({ width: bitmap.width, height: bitmap.height, type: mime })
      const form = new FormData()
      form.append('file', blob, 'blob')
      form.append('sourceMetadata', sourceMetadata)
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      let res: Response
      try {
        res = await fetch('/api/composer-api.bx/_action/searchByImageUpload', {
          method: 'POST',
          credentials: 'include',
          headers: { accept: 'application/json' },
          body: form,
          signal: controller.signal,
        })
      } finally {
        clearTimeout(timer)
      }
      const text = await res.text()
      if (!res.ok) throw new Error(`上传失败: HTTP ${res.status} ${text.slice(0, 200)}`)
      let json: { imageId?: unknown; imageSrc?: unknown }
      try {
        json = JSON.parse(text)
      } catch {
        throw new Error(`上传响应不是 JSON: ${text.slice(0, 200)}`)
      }
      if (typeof json.imageId !== 'string' || !json.imageId) throw new Error('上传响应未返回 imageId')
      return { imageId: json.imageId, imageSrc: typeof json.imageSrc === 'string' ? json.imageSrc : null }
    },
    { base64, mime, timeoutMs },
  )
}

/**
 * Waits for ozon.ru's antibot page to clear. The page navigates itself to the real one once its
 * script finishes, so this only reads the title and never reloads: a reload would throw away the
 * progress of the slider captcha Ozon sometimes shows, which a person has to drag in the visible
 * browser window. After a few seconds of waiting it says so once, so the user knows to help.
 */
export async function waitForAntibot(
  page: Page,
  deadline: number,
  signal: AbortSignal,
  onStuck?: () => void,
  onSlider?: () => void | Promise<void>,
): Promise<void> {
  const started = Date.now()
  let told = false
  let focused = false
  for (;;) {
    if (signal.aborted) throw new Error('__cancelled__')
    const state = await ozonChallenge(page)
    if (!state.challenge) return
    if (state.slider && !focused) {
      focused = true
      await Promise.resolve().then(() => onSlider?.()).catch(() => undefined)
    }
    if (Date.now() > deadline) throw new Error('Ozon 反爬验证未通过')
    if (!told && Date.now() - started > 5_000) {
      told = true
      onStuck?.()
    }
    await new Promise((r) => setTimeout(r, 500))
  }
}

export function resultUrl(baseUrl: string, imageId: string, sorting: string): string {
  const u = new URL('/search-by-image', baseUrl)
  u.searchParams.set('image_id', imageId)
  u.searchParams.set('sorting', sorting)
  return u.toString()
}

export async function runOzonImageTask(task: Task, opts: OzonImageRunOptions): Promise<RunResult> {
  const { files, paths, signal } = opts
  const spec = task.ozonImage
  if (!spec) throw new Error('this task has no "ozonImage" block')
  files.init()

  const prepared = prepareTask(task, opts.inputs)
  const specResolved = prepared.task.ozonImage as OzonImageSpec

  const log = (level: 'info' | 'warn' | 'error', message: string) => opts.onEvent?.({ type: 'log', level, message })
  const progress = (items: number, errors: number) => opts.onEvent?.({ type: 'progress', items, pages: 1, errors })

  const existing = files.readItems()
  const stats = { items: existing.length, errors: 0 }

  let image: LoadedImage
  try {
    image = await loadImage(specResolved.image, specResolved.timeoutMs)
  } catch (e) {
    const message = errMsg(e).split('\n')[0]
    log('error', message)
    files.finalizeCsv()
    return { status: 'failed', items: stats.items, pages: 0, errors: 1, error: message }
  }
  log('info', `图片来源: ${image.source === 'url' ? 'URL' : '本地文件'} ${image.label}（${image.mime}, ${(image.bytes.length / 1024).toFixed(0)}KB）`)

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
    return { status: 'failed', items: stats.items, pages: 0, errors: 1, error: message }
  }
  context.setDefaultTimeout(task.limits.timeout)
  context.setDefaultNavigationTimeout(task.limits.timeout)
  const onAbort = () => void context.close().catch(() => undefined)
  signal.addEventListener('abort', onAbort, { once: true })

  if (specResolved.erpLogin) {
    const token = erpTokenFromState(join(paths.profiles, `${specResolved.erpLogin}.json`))
    if (!token) log('warn', `没有找到 "${specResolved.erpLogin}" 的毛子ERP登录态，继续在未登录状态下上传`)
  }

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
    const waitChallenge = () => waitForAntibot(page, Date.now() + specResolved.timeoutMs, signal, undefined, async () => {
      log('warn', specResolved.headless ? 'Ozon 需要人工滑块验证，请使用可见浏览器运行' : 'Ozon 需要人工滑块验证，请在浏览器窗口完成验证')
      if (!specResolved.headless) await focusBrowserWindowOnScreen(page)
    })
    await waitChallenge()
    checkAbort()

    log('info', '正在上传图片')
    const base64 = image.bytes.toString('base64')
    const upload = await uploadImage(page, base64, image.mime, specResolved.timeoutMs)
    log('info', `上传成功，imageId=${upload.imageId}`)
    checkAbort()

    const url = resultUrl(specResolved.baseUrl, upload.imageId, specResolved.sorting)
    log('info', `打开结果页 ${url}`)
    await page.goto(url, { waitUntil: 'domcontentloaded' })
    await waitChallenge()

    files.appendItem({
      url,
      imageId: upload.imageId,
      imageSrc: upload.imageSrc,
      source: image.source,
      input: specResolved.image,
      _key: upload.imageId,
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
    files.finalizeCsv()
  }

  if (cancelled) return { status: 'cancelled', items: stats.items, pages: 1, errors: stats.errors }
  if (failure) return { status: 'failed', items: stats.items, pages: 1, errors: stats.errors, error: failure }
  return { status: 'succeeded', items: stats.items, pages: 1, errors: stats.errors }
}
