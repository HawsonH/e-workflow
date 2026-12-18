import type { Page } from 'playwright'
import { abortableSleep } from './util'

/**
 * 1688 shows a slider/验证 challenge on suspicious traffic. There is no way to solve it from code, so
 * this blocks and waits for a person to clear it by hand in the visible browser window, polling the
 * page every 2 seconds and reloading so a stale challenge page does not sit there forever. Mirrors
 * `waitOutAntibot` in ozon-runner.ts.
 */
export async function waitOut1688Verify(
  page: Page,
  log: (level: 'info' | 'warn' | 'error', message: string) => void,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<void> {
  const isChallenge = async (): Promise<boolean> => {
    const url = page.url()
    if (/login\.(?:1688|taobao)\.com|punish|_____tmd_____|slider/i.test(url)) return true
    return page
      .evaluate(() => {
        const text = document.body?.innerText ?? ''
        return /请完成安全验证|验证之后即可继续访问|滑动验证|点击完成验证/.test(text)
      })
      .catch(() => false)
  }
  if (!(await isChallenge())) return
  log('warn', `遇到 1688 验证页面，请在浏览器窗口里手动完成验证，最长等待 ${Math.round(timeoutMs / 1000)} 秒`)
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (signal.aborted) throw new Error('__cancelled__')
    await abortableSleep(2_000, signal)
    if (!(await isChallenge())) {
      log('info', '验证已通过，继续执行')
      return
    }
    if (Date.now() > deadline) throw new Error('1688 验证未在限定时间内通过')
    // Do not reload: it can interrupt a person solving the challenge.
  }
}
