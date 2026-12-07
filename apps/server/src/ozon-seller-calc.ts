/**
 * Pure math for the "首次上架商品竞价改价" workflow: reading a competitor price's text, picking which
 * one to use, and computing the new 最高价格/促销活动限制 pair. Nothing here touches a page or a file,
 * so it is covered by plain unit tests; `ozon-seller-runner.ts` is the only caller.
 */

export type Currency = 'rub' | 'cny' | 'other'

export interface Money {
  amount: number
  currency: Currency
}

// Narrow and non-breaking spaces show up in Ozon's own number formatting as thousands separators.
const SPACE_SEP = /[\s\u00a0\u202f]/g

/**
 * The first positive number in a price string, plus a best guess at its currency from the symbol or
 * word next to it. Handles "1 990 ₽" (space-grouped), "1,234.50 руб." (comma thousands, dot decimal)
 * and "105,50 ₽" (comma decimal, no thousands grouping) by treating a lone comma as a decimal point
 * only when it is not immediately followed by exactly three digits and nothing else after it.
 */
export function parseMoney(text: string | null | undefined): Money | null {
  if (!text) return null
  const cleaned = text.replace(SPACE_SEP, '')
  const m = /\d[\d,.]*\d|\d/.exec(cleaned)
  if (!m) return null
  let digits = m[0]
  const lastComma = digits.lastIndexOf(',')
  const lastDot = digits.lastIndexOf('.')
  if (lastComma === -1) {
    // no comma: dot (if any) is already a decimal point
  } else if (lastDot > lastComma) {
    // "1,234.50": comma is a thousands separator, dot is decimal
    digits = digits.replaceAll(',', '')
  } else if (/,\d{3}$/.test(digits) && digits.indexOf(',') === lastComma) {
    // "1,990": a single comma followed by exactly three digits is a thousands group
    digits = digits.replaceAll(',', '')
  } else {
    // "105,50" or "1,234,50": the last comma is the decimal point
    digits = digits.slice(0, lastComma).replaceAll(',', '') + '.' + digits.slice(lastComma + 1).replaceAll(',', '')
  }
  const amount = Number(digits)
  if (!Number.isFinite(amount) || amount <= 0) return null
  const currency: Currency = /[¥元]|cny/i.test(text) ? 'cny' : /₽|руб/i.test(text) ? 'rub' : 'other'
  return { amount, currency }
}

/** Half-up rounding to 2 decimals, without the binary-float noise `Math.round(x * 100) / 100` can leave. */
export function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100
}

export type BaseRule = 'ozon' | 'other'

export interface Base {
  rule: BaseRule
  amount: number
  currency: Currency
}

/** Ozon's own competitor price wins; "竞争对手在其他网站上的价格" is only used when Ozon has no value. */
export function chooseBase(prices: { ozon: string | null | undefined; other: string | null | undefined }): Base | null {
  const ozon = parseMoney(prices.ozon)
  if (ozon) return { rule: 'ozon', amount: ozon.amount, currency: ozon.currency }
  const other = parseMoney(prices.other)
  if (other) return { rule: 'other', amount: other.amount, currency: other.currency }
  return null
}

export type PlanRule = BaseRule | 'fallback' | 'skip'

export interface PricePlan {
  rule: PlanRule
  /** The competitor price (ozon/other) or the ledger original (fallback) the result was computed from; null when rule is "skip". */
  base: number | null
  newMax: number | null
  newPromo: number | null
  /** Why rule is "skip": no competitor price and no current max, a non-ruble competitor price, or an invalid rate. */
  reason?: 'no-base' | 'bad-currency' | 'bad-rate'
}

/**
 * The new 最高价格/促销活动限制 pair.
 *   - A competitor price in rubles: newMax = price / rate, newPromo = newMax * 0.95.
 *   - Neither competitor price has a value: newMax = base * 0.49, newPromo = newMax * 0.95, where base is
 *     `ledgerOriginal` (the max price before any earlier 0.49 cut on this SKU) when given, else `currentMax`.
 *   - A competitor price that is not in rubles (e.g. already shown in CNY) is not safe to divide by a
 *     RUB/CNY rate, so this skips with reason "bad-currency" rather than silently using the raw number.
 */
export function planPrice(o: {
  ozon: string | null | undefined
  other: string | null | undefined
  rate: number
  currentMax: number | null
  ledgerOriginal?: number | null
}): PricePlan {
  if (!Number.isFinite(o.rate) || o.rate <= 0) return { rule: 'skip', base: null, newMax: null, newPromo: null, reason: 'bad-rate' }
  const base = chooseBase({ ozon: o.ozon, other: o.other })
  if (base) {
    if (base.currency === 'cny') return { rule: 'skip', base: null, newMax: null, newPromo: null, reason: 'bad-currency' }
    const newMax = round2(base.amount / o.rate)
    return { rule: base.rule, base: base.amount, newMax, newPromo: round2(newMax * 0.95) }
  }
  const fallbackBase = o.ledgerOriginal ?? o.currentMax
  if (fallbackBase === null || fallbackBase === undefined || !Number.isFinite(fallbackBase) || fallbackBase <= 0) {
    return { rule: 'skip', base: null, newMax: null, newPromo: null, reason: 'no-base' }
  }
  const newMax = round2(fallbackBase * 0.49)
  return { rule: 'fallback', base: fallbackBase, newMax, newPromo: round2(newMax * 0.95) }
}
