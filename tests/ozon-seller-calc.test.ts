import { describe, expect, it } from 'vitest'
import { chooseBase, parseMoney, planPrice, round2 } from '../apps/server/src/ozon-seller-calc'

describe('parseMoney', () => {
  it('reads a plain ruble amount', () => {
    expect(parseMoney('1 990 ₽')).toEqual({ amount: 1990, currency: 'rub' })
  })

  it('treats a narrow no-break space as a thousands separator', () => {
    expect(parseMoney('1\u202f990\u00a0₽')?.amount).toBe(1990)
  })

  it('reads a thousands comma together with a decimal dot', () => {
    expect(parseMoney('1,234.50 руб.')).toEqual({ amount: 1234.5, currency: 'rub' })
  })

  it('reads a comma as the decimal separator when it is the only comma', () => {
    expect(parseMoney('105,50 ₽')?.amount).toBe(105.5)
  })

  it('keeps three trailing digits after a comma as a thousands group', () => {
    expect(parseMoney('1,990 ₽')?.amount).toBe(1990)
  })

  it('marks yuan text as CNY', () => {
    expect(parseMoney('¥199.00')).toEqual({ amount: 199, currency: 'cny' })
  })

  it('marks 元 text as CNY', () => {
    expect(parseMoney('199 元')?.currency).toBe('cny')
  })

  it('returns null when there is no number or it is not above zero', () => {
    expect(parseMoney('')).toBeNull()
    expect(parseMoney('暂无')).toBeNull()
    expect(parseMoney('0 ₽')).toBeNull()
  })

  it('accepts nullish input', () => {
    expect(parseMoney(null)).toBeNull()
    expect(parseMoney(undefined)).toBeNull()
  })
})

describe('round2', () => {
  it('rounds half up at the second decimal', () => {
    expect(round2(155.46875)).toBe(155.47)
    expect(round2(78.125)).toBe(78.13)
    expect(round2(74.2235)).toBe(74.22)
    expect(round2(49)).toBe(49)
  })

  it('does not leave binary float noise', () => {
    expect(round2(1.005)).toBe(1.01)
    expect(round2(0.1 + 0.2)).toBe(0.3)
  })
})

describe('chooseBase', () => {
  it('prefers the Ozon competitor price', () => {
    expect(chooseBase({ ozon: '1990 ₽', other: '1500 ₽' })).toEqual({ rule: 'ozon', amount: 1990, currency: 'rub' })
  })

  it('falls back to other sites when Ozon has no value', () => {
    expect(chooseBase({ ozon: '', other: '1500 ₽' })?.rule).toBe('other')
  })

  it('returns null when neither has a number', () => {
    expect(chooseBase({ ozon: '—', other: null })).toBeNull()
  })
})

describe('planPrice', () => {
  it('divides the Ozon competitor price by the rate and applies 0.95 to the rounded max', () => {
    const p = planPrice({ ozon: '1990 ₽', other: null, rate: 12.8, currentMax: 300 })
    expect(p).toMatchObject({ rule: 'ozon', base: 1990, newMax: 155.47, newPromo: 147.7 })
  })

  it('uses the other-site price when Ozon has none', () => {
    const p = planPrice({ ozon: null, other: '1000 ₽', rate: 12.8, currentMax: 300 })
    expect(p).toMatchObject({ rule: 'other', newMax: 78.13, newPromo: 74.22 })
  })

  it('takes 49% of the current max when both competitor prices are missing', () => {
    const p = planPrice({ ozon: null, other: null, rate: 12.8, currentMax: 100 })
    expect(p).toMatchObject({ rule: 'fallback', base: 100, newMax: 49, newPromo: 46.55 })
  })

  it('takes 49% of the ledger original instead of stacking the discount', () => {
    const p = planPrice({ ozon: null, other: null, rate: 12.8, currentMax: 49, ledgerOriginal: 100 })
    expect(p).toMatchObject({ rule: 'fallback', base: 100, newMax: 49, newPromo: 46.55 })
  })

  it('skips when there is no base at all', () => {
    expect(planPrice({ ozon: null, other: null, rate: 12.8, currentMax: null })).toMatchObject({ rule: 'skip' })
  })

  it('skips yuan-priced competitors instead of dividing them by the ruble rate', () => {
    expect(planPrice({ ozon: '¥199', other: null, rate: 12.8, currentMax: 300 })).toMatchObject({ rule: 'skip' })
  })

  it('skips an invalid rate', () => {
    expect(planPrice({ ozon: '1990 ₽', other: null, rate: 0, currentMax: 300 })).toMatchObject({ rule: 'skip' })
    expect(planPrice({ ozon: '1990 ₽', other: null, rate: Number.NaN, currentMax: 300 })).toMatchObject({ rule: 'skip' })
  })
})
