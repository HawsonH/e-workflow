import { describe, expect, it } from 'vitest'
import { formatTop3, priceStats, topBySales } from '../apps/server/src/price-stats'

describe('topBySales', () => {
  it('ranks by sales independently of price and retains original order for ties', () => {
    const items = [{ id: 'a', sales: 3, price: 9999 }, { id: 'b', sales: 30, price: null }, { id: 'c', sales: 30, price: 1 }, { id: 'd', sales: null, price: 99999 }, { id: 'e', sales: 5, price: 10 }]
    expect(topBySales(items).map((x) => x.id)).toEqual(['b', 'c', 'e'])
    expect(topBySales(items)[0].price).toBeNull()
  })
})

describe('priceStats', () => {
  it('handles an empty list', () => {
    const s = priceStats([], 3, 10)
    expect(s).toEqual({ count: 0, kept: [], removed: [], min: null, top3: [], mean: null, warnings: [] })
  })

  it('handles a single price: no outlier check, no ratio warning, "不足 3 个"', () => {
    const s = priceStats([100], 3, 10)
    expect(s.count).toBe(1)
    expect(s.kept).toEqual([100])
    expect(s.removed).toEqual([])
    expect(s.min).toBe(100)
    expect(s.top3).toEqual([100])
    expect(s.mean).toBe(100)
    expect(s.warnings).toEqual(['同款不足 3 个'])
  })

  it('handles two prices: still "不足 3 个", and warns on ratio when it crosses warnRatio', () => {
    const close = priceStats([100, 120], 3, 10)
    expect(close.warnings).toEqual(['同款不足 3 个'])

    const far = priceStats([10, 1000], 3, 10)
    expect(far.warnings).toContain('同款不足 3 个')
    expect(far.warnings).toContain('价格相差 2 个数量级')
  })

  it('keeps everything when 3+ prices are all close together', () => {
    const s = priceStats([100, 110, 120, 90], 3, 10)
    expect(s.count).toBe(4)
    expect(s.kept.length).toBe(4)
    expect(s.removed).toEqual([])
    expect(s.min).toBe(90)
    expect(s.top3).toEqual([120, 110, 100])
    expect(s.mean).toBe(105)
    expect(s.warnings).toEqual([])
  })

  it('removes an outlier far from the median and reports it', () => {
    const s = priceStats([100, 110, 120, 5000], 3, 10)
    expect(s.kept.sort((a, b) => a - b)).toEqual([100, 110, 120])
    expect(s.removed).toEqual([5000])
    expect(s.warnings.some((w) => w.includes('已剔除 1 个'))).toBe(true)
    expect(s.warnings.some((w) => w.includes('价格相差'))).toBe(true)
  })

  it('ignores non-positive and non-finite prices before counting', () => {
    const s = priceStats([100, 0, -5, NaN, Infinity, 110, 120], 3, 10)
    expect(s.count).toBe(3)
    expect(s.kept.sort((a, b) => a - b)).toEqual([100, 110, 120])
  })

  it('reports a magnitude warning with the correct floor(log10) even when nothing is removed', () => {
    const s = priceStats([1, 15], 3, 10)
    expect(s.warnings).toContain('价格相差 1 个数量级')
  })

  it('top3 has fewer than three entries when fewer than three prices survive', () => {
    const s = priceStats([50, 60], 3, 10)
    expect(s.top3).toEqual([60, 50])
    expect(s.top3.length).toBe(2)
  })

  it('formatTop3 joins with " / "', () => {
    expect(formatTop3([1290, 1250, 1100])).toBe('1290 / 1250 / 1100')
    expect(formatTop3([100])).toBe('100')
    expect(formatTop3([])).toBe('')
  })
})
