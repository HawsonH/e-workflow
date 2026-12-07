import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { BrowserContext } from 'playwright'
import { launchPersistentBrowserContext } from './browser'
import { fromRoot, SAFE_NAME, type Paths } from './paths'
import type { TaskLibrary } from './tasks'
import type { Workflow } from './workflow'
import { errMsg } from './util'

export interface PreflightProblem { node: string; site: string; reason: string }

/** Check the same persistent profile the 1688 task will use, not an unrelated storage-state file. */
export async function check1688Profile(paths: Paths, spec: { profile: string; baseUrl: string; proxy?: string; extension?: string }): Promise<string | null> {
  if (!SAFE_NAME.test(spec.profile)) return '浏览器配置名称无效'
  const profilePath = join(paths.extProfiles, spec.profile)
  if (!existsSync(profilePath)) return '没有已登录的 1688 浏览器配置'
  let context: BrowserContext | undefined
  try {
    context = await launchPersistentBrowserContext({ userDataDir: profilePath, extensionDir: spec.extension ? fromRoot(paths, spec.extension) : undefined, proxy: spec.proxy, headless: true })
    const page = context.pages()[0] ?? await context.newPage()
    const response = await page.goto(spec.baseUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
    const url = page.url()
    if (/login\.|passport|signin|sign-in/i.test(url)) return '1688 未登录或登录已失效'
    if (/punish|_____tmd_____|challenge|captcha|slider/i.test(url)) return '1688 需要人工完成安全验证'
    if (!response || response.status() >= 400) return '1688 页面访问失败' + (response ? '（HTTP ' + response.status() + '）' : '')
    const text = await page.locator('body').innerText({ timeout: 10000 }).catch(() => '')
    if (/请完成安全验证|验证之后即可继续访问|滑动验证|点击完成验证/.test(text)) return '1688 需要人工完成安全验证'
    const cookies = await context.cookies(spec.baseUrl)
    const now = Date.now() / 1000
    const active = (name: string) => cookies.some((c) => c.name === name && c.value.trim() && (c.expires < 0 || c.expires > now))
    if (!active('_nk_') || !active('cookie2')) return '无法确认 1688 已登录，请先登录后重新检查'
    return null
  } catch (e) {
    const message = errMsg(e)
    if (/profile|user data directory|singleton|already.*running|processsingleton/i.test(message)) return '1688 浏览器配置正在使用或无法打开，请关闭占用该配置的窗口后重试'
    return '无法检查 1688 登录状态：' + message.split('\n')[0]
  } finally {
    await context?.close().catch(() => undefined)
  }
}

export async function workflowPreflight(def: Workflow, tasks: TaskLibrary, paths: Paths, check = check1688Profile): Promise<PreflightProblem[]> {
  const problems: PreflightProblem[] = []
  const checks = new Map<string, string | null>()
  for (const node of def.nodes) {
    if (!tasks.exists(node.task)) continue
    let task
    try { task = tasks.load(node.task) } catch { continue }
    const spec = task.ali1688PriceMatch
    if (!spec) continue
    const key = JSON.stringify([spec.profile, spec.baseUrl, spec.proxy, spec.extension])
    if (!checks.has(key)) checks.set(key, await check(paths, spec))
    const reason = checks.get(key)
    if (reason) problems.push({ node: node.id, site: '1688', reason })
  }
  return problems
}
