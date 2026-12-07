/**
 * Pure pricing calculator, ported from "【内部】Ozon运费与定价核算" (sheet1 rFBS postal/direct-mail and
 * sheet2 rFBS-OGL). No imports on purpose, so the web console can share this file the same way it shares
 * `input-types.ts`.
 *
 * Formulas (kept identical to the spreadsheet):
 *   base        = cost + headFee + weight * perGram
 *   commission  = settle * commissionRate
 *   damage      = settle * damageRate
 *   profit      = settle - commission - damage - base
 *   margin      = profit / settle
 *   price       = (base + commission + damage) / (1 - targetMargin)
 *   floor       = base * (1 + targetMargin)
 */

export type Channel = 'rFBS 邮政直邮' | 'rFBS OGL'
export const CHANNELS: Channel[] = ['rFBS 邮政直邮', 'rFBS OGL']

export interface TierDef {
  name: string
  channel: Channel
  headFee: number
  perGram: number
}

/** The 10 named tiers from sheet1 (4) and sheet2 (6), in the spreadsheet's own order. */
export const TIERS: TierDef[] = [
  { name: '邮政 500克内', channel: 'rFBS 邮政直邮', headFee: 1.9, perGram: 0.0191 },
  { name: '直邮 500克内', channel: 'rFBS 邮政直邮', headFee: 3.37, perGram: 0.0281 },
  { name: '直邮 501-1000克', channel: 'rFBS 邮政直邮', headFee: 17.91, perGram: 0.0281 },
  { name: '直邮 2KG以上', channel: 'rFBS 邮政直邮', headFee: 40.44, perGram: 0.0281 },
  { name: '超小件 500G内', channel: 'rFBS OGL', headFee: 2.9, perGram: 0.0247 },
  { name: '超500G-35000G', channel: 'rFBS OGL', headFee: 22.25, perGram: 0.0164 },
  { name: '小件 2000G内', channel: 'rFBS OGL', headFee: 15.48, perGram: 0.0242 },
  { name: '大件 2000-35000G', channel: 'rFBS OGL', headFee: 34.82, perGram: 0.0164 },
  { name: '高级大件 5000内', channel: 'rFBS OGL', headFee: 21.28, perGram: 0.0242 },
  { name: '高级大件 5000-35000G', channel: 'rFBS OGL', headFee: 59.97, perGram: 0.0222 },
]

export const TIER_NAMES = TIERS.map((t) => t.name)

export function tierOf(name: string): TierDef | undefined {
  return TIERS.find((t) => t.name === name)
}

/**
 * Picks a tier by weight (and, for OGL, settle price too), mirroring the spreadsheet's own tier
 * boundaries. `自动` in the task spec maps to this function; a person can also pin a specific tier name.
 */
export function pickTier(channel: Channel, weightG: number, settle: number): TierDef {
  if (channel === 'rFBS 邮政直邮') {
    if (weightG <= 500) return tierOf('邮政 500克内')!
    if (weightG <= 1000) return tierOf('直邮 501-1000克')!
    return tierOf('直邮 2KG以上')!
  }
  // rFBS OGL: settle price picks the size class first, weight picks the sub-tier within it.
  if (settle >= 635) {
    return weightG <= 5000 ? tierOf('高级大件 5000内')! : tierOf('高级大件 5000-35000G')!
  }
  if (settle > 135) {
    return weightG <= 2000 ? tierOf('小件 2000G内')! : tierOf('大件 2000-35000G')!
  }
  return weightG <= 500 ? tierOf('超小件 500G内')! : tierOf('超500G-35000G')!
}

export interface PricingInput {
  cost: number
  weight: number
  settle: number
  channel: Channel
  /** A tier name from `TIER_NAMES`, "自动" to pick by weight/settle, or "自定义" to use headFee/perGram below. */
  tier: string
  margin: number
  commissionRate: number
  damageRate: number
  /** Only read when `tier` is "自定义". */
  headFee?: number
  perGram?: number
}

export interface PricingResult {
  tier: string
  headFee: number
  perGram: number
  base: number
  commission: number
  damage: number
  profit: number
  margin: number
  price: number
  floor: number
}

const round2 = (n: number): number => Math.round(n * 100) / 100
const round4 = (n: number): number => Math.round(n * 10_000) / 10_000

function fail(message: string): never {
  throw new Error(message)
}

export function computePricing(input: PricingInput): PricingResult {
  if (!Number.isFinite(input.cost) || input.cost < 0) fail('产品成本不能为负')
  if (!Number.isFinite(input.weight) || input.weight <= 0) fail('单品重量必须大于 0')
  if (input.weight > 35_000) fail('单品重量不能超过 35000 克')
  if (!Number.isFinite(input.settle) || input.settle <= 0) fail('结算价必须大于 0')
  if (!Number.isFinite(input.margin) || input.margin < 0 || input.margin > 0.95) fail('应得毛利率必须在 0 到 0.95 之间')
  if (!Number.isFinite(input.commissionRate) || input.commissionRate < 0) fail('佣金率不能为负')
  if (!Number.isFinite(input.damageRate) || input.damageRate < 0) fail('货损率不能为负')
  if (input.commissionRate + input.damageRate >= 1) fail('佣金率与货损率之和必须小于 1')

  let headFee: number
  let perGram: number
  let tierName: string
  if (input.tier === '自定义') {
    if (input.headFee === undefined || input.perGram === undefined) fail('自定义档位需要填写固定头程费和每克尾程价')
    if (input.headFee < 0 || input.perGram < 0) fail('固定头程费和每克尾程价不能为负')
    headFee = input.headFee
    perGram = input.perGram
    tierName = '自定义'
  } else if (input.tier === '自动' || input.tier === '') {
    const t = pickTier(input.channel, input.weight, input.settle)
    headFee = t.headFee
    perGram = t.perGram
    tierName = t.name
  } else {
    const t = tierOf(input.tier)
    if (!t) fail(`未知的档位“${input.tier}”`)
    if (t.channel !== input.channel) fail(`档位“${input.tier}”不属于渠道“${input.channel}”`)
    headFee = t.headFee
    perGram = t.perGram
    tierName = t.name
  }

  const base = input.cost + headFee + input.weight * perGram
  const commission = input.settle * input.commissionRate
  const damage = input.settle * input.damageRate
  const profit = input.settle - commission - damage - base
  const margin = profit / input.settle
  const price = (base + commission + damage) / (1 - input.margin)
  const floor = base * (1 + input.margin)

  return {
    tier: tierName,
    headFee: round2(headFee),
    perGram,
    base: round2(base),
    commission: round2(commission),
    damage: round2(damage),
    profit: round2(profit),
    margin: round4(margin),
    price: round2(price),
    floor: round2(floor),
  }
}
