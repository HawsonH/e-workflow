/** Pure helpers for the `pick: rows` value: either `"all"` (every data row) or a JSON array of 1-based row
 *  numbers, the same shape `parseRowFilter` on the server accepts. Shared by the picker control and its tests. */

/** The rows an "all" or empty value stands for; a specific selection as a sorted, de-duplicated array. */
export type RowsValue = 'all' | number[]

/** Reads a stored `rows` value. Empty, `"all"`, or anything that is not a valid positive-integer array falls
 *  back to `'all'`, so a stray or unreadable value never blocks a run. */
export function parseRowsValue(text: string | undefined): RowsValue {
  if (text === undefined) return 'all'
  const t = text.trim()
  if (t === '' || t === 'all') return 'all'
  let parsed: unknown
  try {
    parsed = JSON.parse(t)
  } catch {
    return 'all'
  }
  if (!Array.isArray(parsed) || !parsed.every((n) => typeof n === 'number' && Number.isInteger(n) && n > 0)) return 'all'
  return [...new Set(parsed)].sort((a, b) => a - b)
}

/** The text to store for a `rows` value: `"all"`, or the sorted, de-duplicated rows as JSON (`[]` included,
 *  meaning "nothing picked yet"). */
export function formatRowsValue(value: RowsValue): string {
  if (value === 'all') return 'all'
  return JSON.stringify([...new Set(value)].sort((a, b) => a - b))
}
