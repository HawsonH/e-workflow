import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { BrowserContext, Cookie, Page, Worker } from 'playwright'
import { errMsg } from './util'

/**
 * Everything the platform needs from the 大白鹅跨境 plugin (dbe) that is not specific to one task kind:
 * logging it in, reading its state, and calling the functions its background worker answers.
 *
 * The plugin's own protocol, read from its shipped code (version 1.0.9):
 * - its login is the key `token` in chrome.storage.local (WXT's `local:token`), written by its content script
 *   dbe.js from the ERP website's localStorage key `dbe-erp-<version>-<dev|prod>-core-access`;
 * - the card widgets on ozon.ru only show when `show_card` is the string "true" and a token is present;
 * - its page bridge (dbe.js) answers window.postMessage on the ERP website, localhost and 127.0.0.1 and
 *   forwards the call to the background worker.
 */

const TOKEN_KEY = 'token'
const SHOW_CARD_KEY = 'show_card'
const LIBRARY_MODEL_KEY = 'goods_library_model'

/** The localStorage key the ERP website keeps its login under, whatever its version segment is. */
export const ERP_STORAGE_KEY = /^dbe-erp-[\d.]+-(dev|prod)-core-access$/

/** The slice of the extension API used from inside the service worker. */
interface ExtensionApi {
  runtime: { getManifest(): { name?: string; version?: string } }
  storage: { local: { get(keys: string[] | null): Promise<Record<string, unknown>>; set(items: Record<string, unknown>): Promise<void> } }
}
type Chrome = { chrome: ExtensionApi }

export interface DbeState {
  version: string | null
  hasToken: boolean
  showCard: boolean
  /** "SERVER" uploads seller cookies to the ERP; anything else keeps them local. null when the plugin has not set it yet. */
  libraryModel: string | null
}

/** The accessToken of a saved ERP login. The value is plain JSON, which is what the plugin itself falls back to. */
export function dbeTokenFromState(stateFile: string): string | null {
  if (!existsSync(stateFile)) return null
  try {
    const state = JSON.parse(readFileSync(stateFile, 'utf8')) as {
      origins?: { origin: string; localStorage?: { name: string; value: string }[] }[]
    }
    for (const o of state.origins ?? []) {
      for (const entry of o.localStorage ?? []) {
        if (!ERP_STORAGE_KEY.test(entry.name)) continue
        const first = entry.value.trim()[0]
        // An encrypted value (SecureLS) does not start with a brace; only the plugin's own script can read that.
        if (first !== '{' && first !== '[') continue
        const token = (JSON.parse(entry.value) as { accessToken?: unknown }).accessToken
        if (typeof token === 'string' && token) return token
      }
    }
  } catch {
    // an unreadable state file just means the plugin starts logged out
  }
  return null
}

/** True when the saved login holds the ERP key at all, even if it is encrypted and cannot be read here. */
export function hasDbeLoginKey(stateFile: string): boolean {
  if (!existsSync(stateFile)) return false
  try {
    const state = JSON.parse(readFileSync(stateFile, 'utf8')) as { origins?: { localStorage?: { name: string }[] }[] }
    return (state.origins ?? []).some((o) => (o.localStorage ?? []).some((i) => ERP_STORAGE_KEY.test(i.name)))
  } catch {
    return false
  }
}

type SavedStorageState = {
  cookies?: Cookie[]
  origins?: { origin?: string; localStorage?: { name: string; value: string }[] }[]
}

/**
 * A saved login can contain an encrypted access value. The plugin, rather than the server, knows how to
 * decrypt it. Copy the ERP's cookies and local storage into the task's persistent browser profile, then let
 * the plugin's ERP content script transfer the token into chrome.storage.local.
 */
async function hydrateDbeSavedLogin(context: BrowserContext, stateFile: string, worker: Worker): Promise<DbeState | null> {
  let saved: SavedStorageState
  try {
    saved = JSON.parse(readFileSync(stateFile, 'utf8')) as SavedStorageState
  } catch {
    return null
  }
  const origin = (saved.origins ?? []).find((entry) => entry.origin === 'https://erp.dbekuajing.com')
  if (!origin?.localStorage?.some((entry) => ERP_STORAGE_KEY.test(entry.name))) return null
  if (saved.cookies?.length) await context.addCookies(saved.cookies).catch(() => undefined)
  await context.addInitScript(({ expectedOrigin, entries }) => {
    if (location.origin !== expectedOrigin) return
    for (const entry of entries) localStorage.setItem(entry.name, entry.value)
  }, { expectedOrigin: origin.origin!, entries: origin.localStorage })
  const page = await context.newPage()
  try {
    await page.goto(origin.origin!, { waitUntil: 'domcontentloaded', timeout: 30_000 })
    if (new URL(page.url()).origin !== origin.origin) return null
    await page.evaluate((entries) => {
      for (const entry of entries) localStorage.setItem(entry.name, entry.value)
    }, origin.localStorage)
    // dbe.js polls the ERP page's local storage every two seconds. Reload so it also sees the values at startup.
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => undefined)
    return await waitForDbeState(worker)
  } finally {
    await page.close().catch(() => undefined)
  }
}

async function waitForDbeState(worker: Worker, timeoutMs = 10_000): Promise<DbeState> {
  const deadline = Date.now() + timeoutMs
  let state = await readDbeState(worker)
  while (!state.hasToken && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500))
    state = await readDbeState(worker)
  }
  return state
}

function manifestName(extensionDir: string): string | null {
  try {
    return (JSON.parse(readFileSync(join(resolve(extensionDir), 'manifest.json'), 'utf8')) as { name?: string }).name ?? null
  } catch {
    return null
  }
}

/** The extension's background worker, found by manifest name so a changed extension id does not matter. */
export async function findPluginWorker(context: BrowserContext, extensionDir: string, timeoutMs = 15_000): Promise<Worker | null> {
  const name = manifestName(extensionDir)
  if (!name) return null
  const isOurs = async (w: Worker) => {
    if (!w.url().startsWith('chrome-extension://')) return false
    const n = await w.evaluate(() => (globalThis as unknown as Chrome).chrome.runtime.getManifest().name).catch(() => null)
    return n === name
  }
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    for (const w of context.serviceWorkers()) if (await isOurs(w)) return w
    await new Promise((r) => setTimeout(r, 300))
  }
  return null
}

/** Read the plugin's own state out of its storage. Never returns the token itself. */
export async function readDbeState(worker: Worker): Promise<DbeState> {
  return worker.evaluate(
    ([tokenKey, showKey, modelKey]) => {
      const c = (globalThis as unknown as Chrome).chrome
      return c.storage.local.get([tokenKey, showKey, modelKey]).then((all) => ({
        version: c.runtime.getManifest().version ?? null,
        hasToken: typeof all[tokenKey] === 'string' && (all[tokenKey] as string).length > 0,
        showCard: all[showKey] === 'true',
        libraryModel: typeof all[modelKey] === 'string' ? (all[modelKey] as string) : null,
      }))
    },
    [TOKEN_KEY, SHOW_CARD_KEY, LIBRARY_MODEL_KEY] as const,
  )
}

/**
 * Log the plugin in with a saved ERP login and switch its card widgets on. The token goes straight into the
 * extension's storage and is read back to confirm; it never reaches a log line. Returns what the plugin ended
 * up with, so the caller can say plainly which part is missing.
 */
export async function loginDbe(
  context: BrowserContext,
  extensionDir: string,
  stateFile: string,
): Promise<{ state: DbeState | null; source: 'saved login' | 'plugin' | 'none'; problem?: string }> {
  let worker = await findPluginWorker(context, extensionDir, 3_000)
  // Chromium can defer MV3 service-worker startup until a matching content script has run. Waking the ERP
  // page here is silent and does not bring the browser window forward.
  if (!worker) {
    const wakePage = context.pages()[0] ?? await context.newPage()
    await wakePage.goto('https://erp.dbekuajing.com', { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => undefined)
    worker = await findPluginWorker(context, extensionDir, 12_000)
  }
  if (!worker) return { state: null, source: 'none', problem: '没有等到大白鹅插件的后台页' }

  const token = dbeTokenFromState(stateFile)
  if (token) {
    await worker.evaluate(
      ([tokenKey, showKey, t]) => (globalThis as unknown as Chrome).chrome.storage.local.set({ [tokenKey]: t, [showKey]: 'true' }),
      [TOKEN_KEY, SHOW_CARD_KEY, token] as const,
    )
    const state = await readDbeState(worker)
    return state.hasToken
      ? { state, source: 'saved login' }
      : { state, source: 'none', problem: '写入插件登录态后读回为空，插件的存储键可能已变化' }
  }

  // No readable token. The plugin may still hold one from an earlier run in this profile.
  const state = await readDbeState(worker)
  if (state.hasToken) {
    if (!state.showCard) {
      await worker.evaluate(([showKey]) => (globalThis as unknown as Chrome).chrome.storage.local.set({ [showKey]: 'true' }), [SHOW_CARD_KEY] as const)
      return { state: { ...state, showCard: true }, source: 'plugin' }
    }
    return { state, source: 'plugin' }
  }
  const encrypted = hasDbeLoginKey(stateFile)
  const hydrated = encrypted ? await hydrateDbeSavedLogin(context, stateFile, worker) : null
  if (hydrated?.hasToken) {
    if (!hydrated.showCard) {
      await worker.evaluate(([showKey]) => (globalThis as unknown as Chrome).chrome.storage.local.set({ [showKey]: 'true' }), [SHOW_CARD_KEY] as const)
      hydrated.showCard = true
    }
    return { state: hydrated, source: 'saved login' }
  }
  if (encrypted && hydrated) {
    return { state: hydrated, source: 'none', problem: '已载入保存的大白鹅登录态，但插件没有读到令牌；请重新登录后保存登录态' }
  }
  return {
    state,
    source: 'none',
    problem: encrypted
      ? '保存的ERP登录态是加密格式，平台读不了；请在插件窗口里打开 erp.dbekuajing.com 让插件自己登录'
      : '没有找到可用的大白鹅ERP登录态，插件将保持未登录',
  }
}

const BRIDGE_TIMEOUT_MESSAGE = '插件没有应答'

/**
 * Call a function of the plugin through its page bridge: dbe.js listens for window.postMessage on pages such as
 * the ERP website, localhost and 127.0.0.1 and forwards the call to the background worker. `bridgeType` is the
 * bridge message name without its "dbe:" prefix, e.g. "get-ozon-seller-list".
 */
export async function callViaBridge(page: Page, bridgeType: string, payload: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
  const reply = await page.evaluate(
    ([type, data, timeout]) =>
      new Promise<{ result?: unknown; error?: string }>((done) => {
        const reqId = `ws-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
        const timer = setTimeout(() => {
          window.removeEventListener('message', onMessage)
          done({ error: 'timeout' })
        }, timeout as number)
        // Function syntax on purpose: a named arrow would get a __name() wrapper from tsx that does not exist in the page.
        function onMessage(e: MessageEvent) {
          const m = e.data as { type?: string; reqId?: string; result?: unknown; error?: string } | null
          if (e.source !== window || !m || m.reqId !== reqId || m.type !== `${type}-result`) return
          clearTimeout(timer)
          window.removeEventListener('message', onMessage)
          done({ result: m.result, error: m.error })
        }
        window.addEventListener('message', onMessage)
        window.postMessage({ type, reqId, ...(data as Record<string, unknown>) }, window.location.origin)
      }),
    [`dbe:${bridgeType}`, payload, timeoutMs] as const,
  )
  if (reply.error === 'timeout') throw new Error(BRIDGE_TIMEOUT_MESSAGE)
  if (reply.error) throw new Error(reply.error)
  return reply.result
}

/** Ask the page bridge whether the plugin is alive on this page, and which version it is. */
export async function pingPlugin(page: Page, timeoutMs: number): Promise<{ version: string; alive: boolean }> {
  const r = (await callViaBridge(page, 'plugin-ping', {}, timeoutMs)) as { version?: string; alive?: boolean } | undefined
  return { version: r?.version ?? '', alive: r?.alive === true }
}

/** The bridge message each callable function maps to. */
export const BRIDGE_CALLS = {
  getOzonSellerList: 'get-ozon-seller-list',
  setOzonCurrency: 'set-ozon-currency',
} as const

export function describeError(e: unknown): string {
  return errMsg(e).split('\n')[0]
}
