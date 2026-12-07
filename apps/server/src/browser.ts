import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium, type Browser, type BrowserContext, type LaunchOptions, type Page } from 'playwright'
import { raiseWindowsOfProfile } from './window-raise'

export interface BrowserChoice {
  /** Absolute path of the executable, or undefined to let Playwright pick its own download. */
  executablePath?: string
  channel?: 'chrome' | 'msedge'
  source: string
}

function playwrightCacheDir(): string {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH && process.env.PLAYWRIGHT_BROWSERS_PATH !== '0') {
    return process.env.PLAYWRIGHT_BROWSERS_PATH
  }
  if (process.platform === 'win32') return join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'ms-playwright')
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Caches', 'ms-playwright')
  return join(homedir(), '.cache', 'ms-playwright')
}

function exeNames(): string[] {
  if (process.platform === 'win32') return [join('chrome-win64', 'chrome.exe'), join('chrome-win', 'chrome.exe')]
  if (process.platform === 'darwin') {
    return [join('chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium')]
  }
  return [join('chrome-linux', 'chrome'), join('chrome-linux64', 'chrome')]
}

/** Newest `chromium-<rev>` folder in the Playwright cache that contains a runnable binary. */
export function findCachedChromium(cacheDir = playwrightCacheDir()): string | undefined {
  if (!existsSync(cacheDir)) return undefined
  const revs = readdirSync(cacheDir)
    .map((n) => /^chromium-(\d+)$/.exec(n))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ name: m[0], rev: Number(m[1]) }))
    .sort((a, b) => b.rev - a.rev)
  for (const r of revs) {
    for (const rel of exeNames()) {
      const p = join(cacheDir, r.name, rel)
      if (existsSync(p)) return p
    }
  }
  return undefined
}

function systemChrome(): string | undefined {
  const c =
    process.platform === 'win32'
      ? [
          join(process.env.PROGRAMFILES ?? 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
          join(process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
          join(process.env.PROGRAMFILES ?? 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        ]
      : process.platform === 'darwin'
        ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
        : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  return c.find((p) => existsSync(p))
}

export function resolveBrowser(): BrowserChoice {
  const fromEnv = process.env.WEBSPIDER_BROWSER
  if (fromEnv) {
    if (!existsSync(fromEnv)) throw new Error(`WEBSPIDER_BROWSER points to a missing file: ${fromEnv}`)
    return { executablePath: fromEnv, source: 'WEBSPIDER_BROWSER' }
  }
  const own = chromium.executablePath()
  if (own && existsSync(own)) return { source: 'playwright default' }
  const cached = findCachedChromium()
  if (cached) return { executablePath: cached, source: 'playwright cache' }
  const sys = systemChrome()
  if (sys) return { executablePath: sys, source: 'system browser' }
  throw new Error(
    'No Chromium found. Run "node node_modules/playwright/cli.js install chromium" or set WEBSPIDER_BROWSER to a chrome executable.',
  )
}

/** Google Chrome 137 and later ignore --load-extension, so an unpacked extension never starts in it. */
export function isBrandedChrome(exe: string): boolean {
  return /[\\/]google[\\/]chrome[\\/]application[\\/]/i.test(exe) || /google-chrome/i.test(exe)
}

function systemEdge(): string | undefined {
  if (process.platform !== 'win32') return undefined
  return [
    join(process.env.PROGRAMFILES ?? 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join(process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ].find((p) => existsSync(p))
}

/**
 * The browser for tasks that load the unpacked extension. WEBSPIDER_BROWSER wins when set, then Microsoft
 * Edge (it still loads unpacked extensions from the command line), then Playwright's own Chromium.
 * Branded Chrome is refused with an explanation instead of opening a window where the extension is missing.
 */
export function resolveExtensionBrowser(): BrowserChoice {
  const fromEnv = process.env.WEBSPIDER_BROWSER
  if (fromEnv) {
    const choice = resolveBrowser()
    if (isBrandedChrome(fromEnv)) {
      throw new Error(
        `WEBSPIDER_BROWSER points to Google Chrome (${fromEnv}), which ignores --load-extension, so the extension would not load. Use Microsoft Edge or Playwright's Chromium instead.`,
      )
    }
    return choice
  }
  const edge = systemEdge()
  if (edge) return { executablePath: edge, source: 'Microsoft Edge' }
  return resolveBrowser()
}

const BASE_ARGS = ['--disable-blink-features=AutomationControlled', '--no-default-browser-check']

export async function launchBrowser(opts: { headless: boolean; slowMo?: number; edge?: boolean }): Promise<Browser> {
  const edge = opts.edge ? systemEdge() : undefined
  if (opts.edge && !edge) throw new Error('未找到 Microsoft Edge，无法打开登录会话')
  const choice = edge ? { executablePath: edge, source: 'Microsoft Edge' } : resolveBrowser()
  const options: LaunchOptions = {
    headless: opts.headless,
    slowMo: opts.slowMo,
    args: BASE_ARGS,
    executablePath: choice.executablePath,
  }
  return chromium.launch(options)
}

export const DEFAULT_VIEWPORT = { width: 1280, height: 800 }

/** Where automation windows open: inside the primary monitor, clear of the taskbar and the screen edge. */
const WINDOW_ON_SCREEN = { left: 80, top: 80 }
/** Tab strip, address bar and borders that sit around the page viewport in a headed window. */
const WINDOW_CHROME_HEIGHT = 90

/** Which user-data-dir each persistent context was launched with; Playwright does not expose it afterwards. */
const contextProfileDirs = new WeakMap<BrowserContext, string>()

/**
 * Where a run's screen recordings go, or undefined when recording is off. Set WEBSPIDER_RECORD=1
 * before starting the server to turn it on; each page then gets a .webm in <run folder>/videos,
 * written when its browser context closes.
 */
export function recordingDir(runDir: string): string | undefined {
  return process.env.WEBSPIDER_RECORD === '1' ? join(runDir, 'videos') : undefined
}

export interface ContextOptions {
  storageState?: string
  viewport?: { width: number; height: number }
  recordVideoDir?: string
}

export async function newContext(browser: Browser, o: ContextOptions = {}): Promise<BrowserContext> {
  const viewport = o.viewport ?? DEFAULT_VIEWPORT
  return browser.newContext({
    viewport,
    storageState: o.storageState && existsSync(o.storageState) ? o.storageState : undefined,
    locale: 'zh-CN',
    acceptDownloads: true,
    recordVideo: o.recordVideoDir ? { dir: o.recordVideoDir, size: viewport } : undefined,
  })
}

/**
 * A Chromium window that keeps a real user-data-dir and loads an unpacked extension, used by
 * the "ozon" task kind so the real 毛子ERP plugin can inject its widgets into the page. MV3
 * extensions are unreliable in headless Chromium, so this defaults to a visible window; a
 * caller that does not load an extension (e.g. the "ozonImage" upload flow) may ask for `headless:
 * true` instead, though a visible window is still the safer default against ozon.ru's antibot page.
 * `extensionDir` is optional: a task that only needs the persistent profile (cookies, local
 * storage) and not the plugin's own widgets, such as the "ozonImage" upload flow, can omit it.
 *
 * The window always opens on the primary screen, at a fixed position and size. It is never parked off-screen:
 * a person must be able to see it and click into it at any time (login walls, captchas, a password
 * manager), and Chromium remembers the last window rectangle in the profile, so a window that was once
 * placed off-screen would otherwise keep reopening there. The position flags override that stored value,
 * and `ensureWindowOnScreen` corrects it after launch if Chromium still ends up outside every monitor.
 * Launching does not call `bringToFront`, so the window does not take focus from the person's own work;
 * `focusBrowserWindowOnScreen` is the explicit "put it in front of me" action.
 */
export async function launchPersistentBrowserContext(o: {
  userDataDir: string
  extensionDir?: string
  viewport?: { width: number; height: number }
  recordVideoDir?: string
  /** false opens a visible window (the default, needed for the antibot page and the extension); true keeps it hidden. */
  headless?: boolean
  /** e.g. "http://127.0.0.1:7897". Passed straight to Chromium's own --proxy-server handling. */
  proxy?: string
}): Promise<BrowserContext> {
  const choice = resolveExtensionBrowser()
  const args = [...BASE_ARGS]
  if (o.extensionDir) {
    const ext = resolve(o.extensionDir)
    if (!existsSync(join(ext, 'manifest.json'))) {
      throw new Error(`extension directory has no manifest.json: ${ext}`)
    }
    args.push(`--disable-extensions-except=${ext}`, `--load-extension=${ext}`)
  }
  const viewport = o.viewport ?? DEFAULT_VIEWPORT
  const headless = o.headless ?? false
  if (!headless) {
    args.push(
      `--window-position=${WINDOW_ON_SCREEN.left},${WINDOW_ON_SCREEN.top}`,
      `--window-size=${viewport.width},${viewport.height + WINDOW_CHROME_HEIGHT}`,
      // Windows treats a window that another application covers as "occluded" and throttles its rendering
      // and timers. These runs are often left behind other windows, and that would slow the page's own JS
      // and make the console's live view stutter, so turn the occlusion heuristic off.
      '--disable-features=CalculateNativeWinOcclusion',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling',
    )
  }
  const context = await chromium.launchPersistentContext(o.userDataDir, {
    headless,
    viewport,
    locale: 'zh-CN',
    acceptDownloads: true,
    executablePath: choice.executablePath,
    args,
    proxy: o.proxy ? { server: o.proxy } : undefined,
    recordVideo: o.recordVideoDir ? { dir: o.recordVideoDir, size: viewport } : undefined,
  })
  contextProfileDirs.set(context, resolve(o.userDataDir))
  if (!headless) {
    const first = context.pages()[0]
    if (first) await ensureWindowOnScreen(first)
  }
  return context
}

/**
 * Moves the window that hosts `page` back to the primary monitor when its rectangle lies outside the screen
 * (or it is minimized). It does not raise the window or take focus. `Browser.setWindowBounds` is a CDP
 * method Playwright does not wrap, but a `BrowserContext.newCDPSession` connection can still send it; the
 * `windowId` comes from the matching `Browser.getWindowForTarget` call. Best effort: never throws.
 */
export async function ensureWindowOnScreen(page: Page): Promise<void> {
  let cdp: Awaited<ReturnType<BrowserContext['newCDPSession']>> | undefined
  try {
    cdp = await page.context().newCDPSession(page)
    const { windowId } = (await cdp.send('Browser.getWindowForTarget' as never, undefined)) as { windowId: number }
    const { bounds } = (await cdp.send('Browser.getWindowBounds' as never, { windowId } as never)) as {
      bounds: { left?: number; top?: number; windowState?: string }
    }
    const outside = (bounds.left ?? 0) < -100 || (bounds.top ?? 0) < -100
    if (!outside && bounds.windowState !== 'minimized') return
    await cdp.send('Browser.setWindowBounds' as never, {
      windowId,
      bounds: { ...WINDOW_ON_SCREEN, width: DEFAULT_VIEWPORT.width, height: DEFAULT_VIEWPORT.height + WINDOW_CHROME_HEIGHT, windowState: 'normal' },
    } as never)
  } catch {
    // The window is still usable where it is; the 切到真实窗口 button can retry.
  } finally {
    await cdp?.detach().catch(() => undefined)
  }
}

/**
 * The explicit "put this browser in front of me" action behind the console's 切到真实窗口 button: makes
 * sure the window is on the primary monitor, then lifts it. CDP can move a window but not raise it above
 * other applications, and Windows often refuses `Page.bringToFront`, so a window can be on-screen yet hidden
 * behind whatever the person is using. On Windows the window is therefore also raised through Win32, found
 * by its profile dir. Idempotent and safe to call on a window that is already in front.
 */
export async function focusBrowserWindowOnScreen(page: Page): Promise<void> {
  const context = page.context()
  await ensureWindowOnScreen(page)
  await page.bringToFront().catch(() => undefined)
  const profileDir = contextProfileDirs.get(context)
  if (profileDir) await raiseWindowsOfProfile(profileDir)
}
