/** The first number in a text such as "¥124.77" or "1,234.50 руб."; null when there is none or it is not above zero. */
export function parseAmount(text: string): number | null {
  const m = /\d[\d,]*(?:\.\d+)?/.exec(text)
  if (!m) return null
  const n = Number(m[0].replaceAll(',', ''))
  return Number.isFinite(n) && n > 0 ? n : null
}

/** amount x factor, rounded to `decimals` places and written without trailing zeros (343.11, 515). */
export function scaleAmount(amount: number, factor: number, decimals: number): string {
  const unit = 10 ** decimals
  return String(Math.round(amount * factor * unit + 1e-9) / unit)
}
