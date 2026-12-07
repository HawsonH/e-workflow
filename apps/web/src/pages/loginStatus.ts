import { api, ApiError, fmtTime } from '../api'
import { LOGIN_HEADED_KEY, recall } from '../memory'

/** What the live view says about saving a login: waiting for it, or the result of the last save. */

/** The saved login the ERP nodes use; the server reads the same name. */
export const ERP_PROFILE = 'maozierp'
export const ERP_LOGIN_URL = 'https://ozon.maozierp.com/'

export type Check = { kind: 'none' } | { kind: 'checking' } | { kind: 'ok'; shops: number } | { kind: 'bad'; text: string }

export interface Saved {
  /** The session that was saved. */
  id: string
  name: string
  at: number
  /** Only the ERP login is checked after saving, by reading the shop list with it. */
  check: Check
}

export interface Notice {
  tone: 'info' | 'ok' | 'warn'
  text: string
}

export const WAITING: Notice = {
  tone: 'info',
  text: '登录不会自动保存。在浏览器窗口或下面的画面里完成登录后，点“保存登录态”，任务才能用上这次登录。',
}

/** `leftLogin`: the page showed a sign-in page earlier and no longer does, which usually means the login worked. */
export function noticeFor(saved: Saved | null, leftLogin: boolean): Notice {
  if (!saved) {
    return leftLogin ? { tone: 'ok', text: '页面已经离开登录页，看起来登录成功了。点“保存登录态”保存，任务才能用上这次登录。' } : WAITING
  }
  const head = `已保存为 ${saved.name}（${fmtTime(new Date(saved.at).toISOString())}）`
  const done = '不再需要时点右上角的 X 关闭会话。'
  switch (saved.check.kind) {
    case 'checking':
      return { tone: 'info', text: `${head}，正在检查毛子ERP登录是否有效…` }
    case 'ok':
      return { tone: 'ok', text: `${head}。毛子ERP登录有效，读到 ${saved.check.shops} 个店铺，任务和工作流可以用了。${done}` }
    case 'bad':
      return { tone: 'warn', text: `${head}，但没通过检查：${saved.check.text}` }
    default:
      return { tone: 'ok', text: `${head}。任务里写 profile: ${saved.name}。${done}` }
  }
}

/** Why the ERP did not accept a saved login, in words that say what to do next. */
export function checkFailure(e: unknown): string {
  // 409 is the server's "no token in the saved login, or the ERP refused it": the page was not logged in yet.
  if (e instanceof ApiError && e.status === 409) return '毛子ERP不认这份登录，页面多半还没登录成功。登录好后再保存一次。'
  return e instanceof Error ? e.message : String(e)
}

const ERP_HOST = /(^|\.)maozierp\.com$/i

/** The name to offer for a page: the ERP's own name for any 毛子ERP address, nothing otherwise. */
export function suggestedName(url: string): string {
  try {
    return ERP_HOST.test(new URL(url).hostname) ? ERP_PROFILE : ''
  } catch {
    return ''
  }
}

/** True for an address that looks like a sign-in page, where a save would store a logged-out state. */
export function looksLikeLogin(url: string): boolean {
  return /login|signin|sign-in|passport|\/\/sso\./i.test(url)
}

/**
 * Opens a session on the ERP that starts from the saved login (if any) and takes the user to its live view.
 * It always opens a new one: a listed session may have lost its page, and the list cannot tell.
 */
export async function goToLogin(profile: string, url: string): Promise<void> {
  // Same choice the login dialog remembers: a real window unless it was switched off.
  const s = await api.openSession({ url, profile, headless: recall(LOGIN_HEADED_KEY) === '0' })
  location.hash = `#/live/${encodeURIComponent(s.id)}`
}

export const goToErpLogin = () => goToLogin(ERP_PROFILE, ERP_LOGIN_URL)
