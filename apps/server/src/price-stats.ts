/**
 * Turns a list of candidate prices (from cards a person has marked as the same product) into the
 * figures the price-match output row needs: a kept/removed split, min/top3/mean of the kept prices,
 * and warnings in Chinese. Pure and dependency-free, like bindings.ts, so the web console can import
 * it to preview the same numbers while a person is still annotating.
 */

export interface PriceStats {
  count: number
  kept: number[]
  removed: number[]
  min: number | null
  /** Up to three highest kept prices, highest first. */
  top3: number[]
  mean: number | null
  warnings: string[]
}

const round2 = (n: number): number => Math.round(n * 100 + (n >= 0 ? 1e-9 : -1e-9)) / 100

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
}

/**
 * `outlierFactor` (f): with at least 3 prices, anything outside [median/f, median*f] is removed as an outlier.
 * `warnRatio`: when the pre-removal max/min ratio reaches this, a magnitude warning is added regardless of
 * whether anything was actually removed.
 */
export function priceStats(prices: number[], outlierFactor: number, warnRatio: number): PriceStats {
  const valid = prices.filter((p) => Number.isFinite(p) && p > 0)
  const warnings: string[] = []

  if (valid.length >= 2) {
    const max = Math.max(...valid)
    const min = Math.min(...valid)
    const ratio = max / min
    if (ratio >= warnRatio) warnings.push(`价格相差 ${Math.floor(Math.log10(ratio))} 个数量级`)
  }

  let kept = valid
  let removed: number[] = []
  if (valid.length >= 3) {
    const m = median(valid)
    const lo = m / outlierFactor
    const hi = m * outlierFactor
    kept = valid.filter((p) => p >= lo && p <= hi)
    removed = valid.filter((p) => p < lo || p > hi)
    if (removed.length > 0) warnings.push(`已剔除 ${removed.length} 个偏离中位数 ${outlierFactor} 倍以上的价格`)
  } else if (valid.length > 0) {
    warnings.push('同款不足 3 个')
  }

  if (kept.length === 0) return { count: valid.length, kept, removed, min: null, top3: [], mean: null, warnings }

  const sortedDesc = [...kept].sort((a, b) => b - a)
  const top3 = sortedDesc.slice(0, 3).map(round2)
  const min = round2(Math.min(...kept))
  const mean = round2(kept.reduce((s, p) => s + p, 0) / kept.length)
  return { count: valid.length, kept, removed, min, top3, mean, warnings }
}

/** "1290 / 1250 / 1100" for the CSV's single "最高前三价" column. */
export function formatTop3(top3: number[]): string {
  return top3.join(' / ')
}

/** Rank confirmed matches by known monthly sales, keeping their original order for ties. */
export function topBySales<T extends { sales: number | null }>(candidates: T[]): T[] {
  return candidates.filter((c) => c.sales != null && Number.isFinite(c.sales) && c.sales >= 0)
    .map((candidate, index) => ({ candidate, index }))
    .sort((a, b) => (b.candidate.sales as number) - (a.candidate.sales as number) || a.index - b.index)
    .slice(0, 3).map((entry) => entry.candidate)
}
