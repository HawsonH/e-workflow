const SEP = ' | '

function stringify(v: unknown): string {
  if (v == null) return ''
  if (Array.isArray(v)) return v.map((x) => stringify(x)).join(SEP)
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}

/** Quote for CSV and neutralise spreadsheet formulas in scraped text. */
export function csvCell(v: unknown): string {
  let s = stringify(v)
  if (/^(?:[=@]|[+-][^\d\s.])/.test(s)) s = `'${s}`
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function columnsOf(rows: Record<string, unknown>[]): string[] {
  const cols: string[] = []
  const seen = new Set<string>()
  for (const r of rows) {
    for (const k of Object.keys(r)) {
      if (!seen.has(k)) {
        seen.add(k)
        cols.push(k)
      }
    }
  }
  return cols
}

/** UTF-8 with BOM so Excel opens Chinese text correctly. */
export function rowsToCsv(rows: Record<string, unknown>[]): string {
  const cols = columnsOf(rows)
  const lines = [cols.map(csvCell).join(',')]
  for (const r of rows) lines.push(cols.map((c) => csvCell(r[c])).join(','))
  return '\uFEFF' + lines.join('\r\n') + '\r\n'
}
