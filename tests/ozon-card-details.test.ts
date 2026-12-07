import { describe, expect, it } from 'vitest'
import { launchBrowser } from '../apps/server/src/browser'
import { scanDbeCards } from '../apps/server/src/ozon-runner'

describe('Ozon card details', () => {
  it('reads seller count and listing date without treating missing data as zero', async () => {
    const browser = await launchBrowser({ headless: true })
    try {
      const page = await browser.newPage()
      await page.setContent('<div class="card" dbe-id="1"><a href="https://www.ozon.ru/product/a-1/">a</a><dbe-card-host></dbe-card-host></div><div class="card" dbe-id="2"><a href="https://www.ozon.ru/product/b-2/">b</a><dbe-card-host></dbe-card-host></div><div class="card" dbe-id="3"><a href="https://www.ozon.ru/product/c-3/">c</a><dbe-card-host></dbe-card-host></div>')
      await page.evaluate(() => {
        const hosts = document.querySelectorAll('dbe-card-host')
        hosts[0].attachShadow({ mode: 'open' }).innerHTML = '<div class="field-row"><span class="field-label">跟卖列表</span><span class="field-value">商家...等12个卖家</span></div><div class="field-row"><span class="field-label">上架时间</span><span class="field-value">2025-01-02</span></div>'
        hosts[1].attachShadow({ mode: 'open' }).innerHTML = '<div class="field-row"><span class="field-label">跟卖列表</span><span class="field-value">暂无数据</span></div>'
        hosts[2].attachShadow({ mode: 'open' }).innerHTML = '<div class="field-row"><span class="field-label">跟卖人数</span><span class="field-value">0</span></div>'
      })
      const rows = await scanDbeCards(page, '.card')
      expect(rows[0]).toMatchObject({ sellerCount: 12, listedAt: '2025-01-02' })
      expect(rows[1]).toMatchObject({ sellerCount: null, listedAt: null })
      expect(rows[2].sellerCount).toBe(0)
    } finally {
      await browser.close()
    }
  })
})
