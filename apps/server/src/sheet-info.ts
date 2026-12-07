import { MAX_INPUT_LENGTH } from './bindings'
import { extractTerms } from './sheet-runner'

/**
 * What the console needs to let a person choose from a worksheet instead of typing: its columns, the values
 * each column holds, and how many terms a choice would give.
 */

const HEADER_SCAN_ROWS = 100
const MAX_COLUMNS_LISTED = 200
/** A column with more different values than this is free text, not something to filter by. */
export const MAX_FILTER_VALUES_LISTED = 30
const JOINED = /[,，、；;]/
const nonEmpty = (row: string[]) => row.filter((c) => c.trim() !== '').length
const squash = (s: string) => s.replace(/\s+/g, '')

export interface ColumnInfo {
  name: string
  /** Rows below the header that have something in this column. */
  filled: number
  /** Different values (upper and lower case count as one). */
  distinct: number
  /** Every value with its row count, or null when the column is free text or holds lists of words. */
  values: { value: string; count: number }[] | null
}

/**
 * The header is the first row among the top ones that is nearly as wide as the widest row, so title and note
 * lines above the table are skipped. Returns -1 for a sheet with nothing in it.
 */
export function detectHeader(rows: string[][]): number {
  const top = rows.slice(0, HEADER_SCAN_ROWS)
  const widest = Math.max(0, ...top.map(nonEmpty))
  if (widest === 0) return -1
  const need = Math.max(Math.min(2, widest), widest * 0.6)
  return top.findIndex((r) => nonEmpty(r) >= need)
}

export function describeColumns(rows: string[][]): { headerRow: number | null; columns: ColumnInfo[] } {
  const at = detectHeader(rows)
  if (at < 0) return { headerRow: null, columns: [] }

  // A name that repeats is listed once: the extraction reads the first column with that name.
  const seen = new Set<string>()
  const heads: { name: string; index: number }[] = []
  rows[at].forEach((cell, index) => {
    const name = cell.trim()
    if (name === '' || seen.has(squash(name)) || heads.length >= MAX_COLUMNS_LISTED) return
    seen.add(squash(name))
    heads.push({ name, index })
  })

  const tallies = heads.map(() => new Map<string, { value: string; count: number }>())
  const filled = heads.map(() => 0)
  for (const row of rows.slice(at + 1)) {
    if (nonEmpty(row) === 0) continue
    heads.forEach((h, i) => {
      const v = (row[h.index] ?? '').trim()
      if (v === '') return
      filled[i]++
      const key = v.toLowerCase()
      const t = tallies[i].get(key)
      if (t) t.count++
      else tallies[i].set(key, { value: v, count: 1 })
    })
  }

  const columns = heads.map((h, i): ColumnInfo => {
    const all = [...tallies[i].values()]
    const listable = all.length <= MAX_FILTER_VALUES_LISTED && !all.some((t) => JOINED.test(t.value))
    // Most frequent first; the sort is stable, so equal counts keep the order they appear in the sheet.
    const values = listable ? [...all].sort((a, b) => b.count - a.count) : null
    return { name: h.name, filled: filled[i], distinct: all.length, values }
  })
  return { headerRow: at + 1, columns }
}

export interface TermsPreview {
  /** Rows that pass the filter. */
  rows: number
  /** Terms found, repeats removed. */
  terms: number
  /** Length of the term list as the next node receives it, to compare with `limit`. */
  chars: number
  limit: number
  sample: string[]
}

/** The same extraction a run does, with the values compared whole, as the picked filters are. */
export function previewTerms(rows: string[][], sheet: string, columns: string[], where: Record<string, string[]>, separator = '；'): TermsPreview {
  const { terms, matched } = extractTerms(rows, { file: '', sheet, columns, where, separator, dedupe: true, exact: true }, sheet)
  return { rows: matched, terms: terms.length, chars: terms.join(separator).length, limit: MAX_INPUT_LENGTH, sample: terms.slice(0, 8) }
}
