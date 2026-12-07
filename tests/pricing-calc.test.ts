import { describe, expect, it } from 'vitest'
import { computePricing, pickTier } from '../apps/server/src/pricing-calc'

describe('pricing-calc', () => {
  it('matches the postal-500g tier from the spreadsheet', () => {
    const r = computePricing({
      cost: 30,
      weight: 300,
      settle: 51,
      channel: 'rFBS 邮政直邮',
      tier: '自动',
      margin: 0.3,
      commissionRate: 0.15,
      damageRate: 0.07,
    })
    expect(r.tier).toBe('邮政 500克内')
    expect(r.base).toBeCloseTo(37.63, 2)
    expect(r.commission).toBeCloseTo(7.65, 2)
    expect(r.damage).toBeCloseTo(3.57, 2)
    expect(r.profit).toBeCloseTo(2.15, 2)
    expect(r.margin).toBeCloseTo(0.0422, 4)
    expect(r.price).toBeCloseTo(69.79, 2)
    expect(r.floor).toBeCloseTo(48.92, 2)
  })

  it('matches the OGL super-small tier (manual pick, margin 0.2)', () => {
    const r = computePricing({
      cost: 33,
      weight: 800,
      settle: 105,
      channel: 'rFBS OGL',
      tier: '超小件 500G内',
      margin: 0.2,
      commissionRate: 0.15,
      damageRate: 0.1,
    })
    expect(r.base).toBeCloseTo(55.66, 1)
    expect(r.profit).toBeCloseTo(23.09, 1)
    expect(r.margin).toBeCloseTo(0.2199, 3)
    expect(r.price).toBeCloseTo(102.39, 1)
    expect(r.floor).toBeCloseTo(66.79, 1)
  })

  it('matches the OGL 500g-35000g tier (margin 0.3)', () => {
    const r = computePricing({
      cost: 33,
      weight: 800,
      settle: 105,
      channel: 'rFBS OGL',
      tier: '超500G-35000G',
      margin: 0.3,
      commissionRate: 0.15,
      damageRate: 0.1,
    })
    expect(r.base).toBeCloseTo(68.37, 1)
    expect(r.profit).toBeCloseTo(10.38, 1)
    expect(r.price).toBeCloseTo(135.17, 1)
    expect(r.floor).toBeCloseTo(88.88, 1)
  })

  it('matches the OGL 2000-35000g tier (negative profit case)', () => {
    const r = computePricing({
      cost: 33,
      weight: 800,
      settle: 105,
      channel: 'rFBS OGL',
      tier: '大件 2000-35000G',
      margin: 0.3,
      commissionRate: 0.15,
      damageRate: 0.1,
    })
    expect(r.base).toBeCloseTo(80.94, 1)
    expect(r.profit).toBeCloseTo(-2.19, 1)
  })

  describe('auto tier boundaries', () => {
    it('postal/direct-mail switches at 500g and 1000g', () => {
      expect(pickTier('rFBS 邮政直邮', 500, 51).name).toBe('邮政 500克内')
      expect(pickTier('rFBS 邮政直邮', 501, 51).name).toBe('直邮 501-1000克')
      expect(pickTier('rFBS 邮政直邮', 1000, 51).name).toBe('直邮 501-1000克')
      expect(pickTier('rFBS 邮政直邮', 1001, 51).name).toBe('直邮 2KG以上')
    })

    it('OGL switches by settle price first, then weight', () => {
      expect(pickTier('rFBS OGL', 500, 100).name).toBe('超小件 500G内')
      expect(pickTier('rFBS OGL', 501, 100).name).toBe('超500G-35000G')
      expect(pickTier('rFBS OGL', 2000, 136).name).toBe('小件 2000G内')
      expect(pickTier('rFBS OGL', 2001, 136).name).toBe('大件 2000-35000G')
      expect(pickTier('rFBS OGL', 5000, 635).name).toBe('高级大件 5000内')
      expect(pickTier('rFBS OGL', 5001, 635).name).toBe('高级大件 5000-35000G')
      // settle just below 635 still falls into the 135-635 band
      expect(pickTier('rFBS OGL', 2000, 634).name).toBe('小件 2000G内')
    })
  })

  describe('validation errors', () => {
    const base = {
      cost: 30,
      weight: 300,
      settle: 51,
      channel: 'rFBS 邮政直邮' as const,
      tier: '自动',
      margin: 0.3,
      commissionRate: 0.15,
      damageRate: 0.07,
    }
    it('rejects a negative cost', () => {
      expect(() => computePricing({ ...base, cost: -1 })).toThrow('产品成本不能为负')
    })
    it('rejects zero weight', () => {
      expect(() => computePricing({ ...base, weight: 0 })).toThrow('单品重量必须大于 0')
    })
    it('rejects weight over 35000g', () => {
      expect(() => computePricing({ ...base, weight: 35_001 })).toThrow('单品重量不能超过 35000 克')
    })
    it('rejects an out-of-range margin', () => {
      expect(() => computePricing({ ...base, margin: 1 })).toThrow('应得毛利率必须在 0 到 0.95 之间')
    })
    it('rejects a tier that does not belong to the channel', () => {
      expect(() => computePricing({ ...base, tier: '超小件 500G内' })).toThrow('不属于渠道')
    })
    it('rejects "自定义" without headFee/perGram', () => {
      expect(() => computePricing({ ...base, tier: '自定义' })).toThrow('自定义档位需要填写')
    })
    it('accepts "自定义" with headFee/perGram', () => {
      const r = computePricing({ ...base, tier: '自定义', headFee: 5, perGram: 0.02 })
      expect(r.tier).toBe('自定义')
      expect(r.headFee).toBe(5)
      expect(r.perGram).toBe(0.02)
    })
  })
})
