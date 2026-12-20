import type { Page } from 'playwright'

export async function ozonChallenge(page: Page): Promise<{ challenge: boolean; slider: boolean }> {
  const title = await page.title().catch(() => '')
  const body = await page.locator('body').first().innerText({ timeout: 2000 }).catch(() => '')
  const slider = /captcha/i.test(title) || /请拖动滑块|拖动滑块|передвиньте ползунок|перетащите ползунок|drag (?:the )?slider/i.test(body)
  return { slider, challenge: slider || /antibot|challenge/i.test(title) || /请确认您不是机器人|подтвердите, что вы не робот/i.test(body) }
}
