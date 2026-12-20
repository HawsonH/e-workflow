import { describe, expect, it } from 'vitest'
import { evaluateOzonFilters, parseOzonFilters } from '../apps/server/src/ozon-filters'

describe('Ozon filter groups', () => {
  const card = { newBadge: true, listedDays: 50, sellerCount: 3, price: 500, reviews: null, sales: 15 }
  it('combines OR within a group with AND between groups and reports missing values', () => {
    const filters = parseOzonFilters(JSON.stringify({ mode: 'and', groups: [
      { mode: 'or', conditions: [{ field: 'newBadge' }, { field: 'reviews', min: 10 }] },
      { mode: 'and', conditions: [{ field: 'listedDays', max: 60 }, { field: 'sellerCount', max: 5 }, { field: 'price', min: 100, max: 600 }] },
    ] }))
    expect(evaluateOzonFilters(filters, card)).toMatchObject({ matched: true, missing: ['评论数量'] })
    expect(evaluateOzonFilters(filters, { ...card, sellerCount: 6 }).matched).toBe(false)
    expect(evaluateOzonFilters(filters, { ...card, newBadge: false }).matched).toBe(false)
  })
  it('supports OR between groups and rejects invalid ranges', () => {
    const filters = parseOzonFilters(JSON.stringify({ mode: 'or', groups: [{ mode: 'and', conditions: [{ field: 'reviews', min: 1 }] }, { mode: 'and', conditions: [{ field: 'sales', min: 10 }] }] }))
    expect(evaluateOzonFilters(filters, card)).toMatchObject({ matched: true, missing: ['评论数量'] })
    expect(() => parseOzonFilters(JSON.stringify({ mode: 'and', groups: [{ mode: 'and', conditions: [{ field: 'price', min: 20, max: 10 }] }] }))).toThrow()
  })
})
