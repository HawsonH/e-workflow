import { describe, expect, it } from 'vitest'
import { ApiError } from '../apps/web/src/api'
import { checkFailure, looksLikeLogin, noticeFor, type Saved, suggestedName, WAITING } from '../apps/web/src/pages/loginStatus'

const saved = (check: Saved['check'], name = 'maozierp'): Saved => ({ id: 's-1', name, at: new Date('2026-11-29T02:10:00').getTime(), check })

describe('noticeFor', () => {
  it('tells the user that nothing is saved by logging in', () => {
    expect(noticeFor(null, false)).toBe(WAITING)
    expect(WAITING.text).toContain('不会自动保存')
  })

  it('says to save once the page has left the sign-in page', () => {
    const n = noticeFor(null, true)
    expect(n.tone).toBe('ok')
    expect(n.text).toContain('保存登录态')
  })

  it('reports each stage of a saved ERP login', () => {
    expect(noticeFor(saved({ kind: 'checking' }), false).text).toContain('正在检查')
    const ok = noticeFor(saved({ kind: 'ok', shops: 10 }), false)
    expect(ok.tone).toBe('ok')
    expect(ok.text).toContain('读到 10 个店铺')
    const bad = noticeFor(saved({ kind: 'bad', text: '没登录' }), false)
    expect(bad.tone).toBe('warn')
    expect(bad.text).toContain('没登录')
  })

  it('names the profile for a login that is not the ERP one', () => {
    const n = noticeFor(saved({ kind: 'none' }, 'shop'), false)
    expect(n.text).toContain('已保存为 shop')
    expect(n.text).toContain('profile: shop')
  })

  it('keeps the saved result even when the page is back on a sign-in page', () => {
    expect(noticeFor(saved({ kind: 'ok', shops: 3 }), true).text).toContain('已保存为 maozierp')
  })
})

describe('suggestedName', () => {
  it('offers the ERP name for any 毛子ERP address and nothing else', () => {
    expect(suggestedName('https://ozon.maozierp.com/#/product/favorite')).toBe('maozierp')
    expect(suggestedName('https://sso.maozierp.com/#/login?app=ozon')).toBe('maozierp')
    expect(suggestedName('https://www.ozon.ru/')).toBe('')
    expect(suggestedName('https://maozierp.com.evil.test/')).toBe('')
    expect(suggestedName('not a url')).toBe('')
  })
})

describe('looksLikeLogin', () => {
  it('recognises sign-in pages and not the logged-in ones', () => {
    expect(looksLikeLogin('https://sso.maozierp.com/#/login?redirect=x&app=ozon')).toBe(true)
    expect(looksLikeLogin('https://example.com/passport/signin')).toBe(true)
    expect(looksLikeLogin('https://ozon.maozierp.com/#/dashboard')).toBe(false)
    expect(looksLikeLogin('https://ozon.maozierp.com/#/product/favorite')).toBe(false)
  })
})

describe('checkFailure', () => {
  it('turns a refused ERP login into advice', () => {
    expect(checkFailure(new ApiError(409, '毛子ERP登录已过期'))).toContain('登录好后再保存')
    expect(checkFailure(new Error('timeout'))).toBe('timeout')
  })
})
