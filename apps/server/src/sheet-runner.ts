import { MAX_INPUT_LENGTH } from './bindings'
import { prepareTask } from './inputs'
import type { RunFiles } from './output'
import type { Paths } from './paths'
import type { RunEvent, RunResult } from './runner'
import type { RawSheetSpec, SheetSpec, Task } from './schema'
import { SheetLibrary } from './sheets'
import { errMsg } from './util'

/** What a spreadsheet task writes: one item, so `{{node.first.terms}}` is the ready-to-use term list. */
export type SheetOutput = {
  terms: string
  count: number
  rows: number
}

export class SheetError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SheetError'
  }
}

export interface SheetRunOptions {
  files: RunFiles
  paths: Paths
  signal: AbortSignal
  /** Values for the task's declared inputs. Missing ones fall back to the defaults. */
  inputs?: Record<string, string>
  onEvent?: (e: RunEvent) => void
}

const HEADER_SCAN_ROWS = 100
const MAX_COLUMNS_PICKED = 10
const MAX_FILTER_VALUES = 50

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// Header names are compared without any whitespace, so "优先 级" or a line break inside a header still matches.
const squash = (s: string) => s.replace(/\s+/g, '')
const firstLine = (s: string) => s.split('\n')[0]

/**
 * Turns the task's spec, after its inputs are filled in, into plain lists.
 * A `columns` entry that is a JSON array of names stands for all of them (that is what the console's column
 * picker writes). A `where` that is a text is a JSON object of header name -> values, matched whole.
 * An ordinary name or an inline filter is left as it was written.
 */
export function resolveSheetSpec(raw: RawSheetSpec): SheetSpec {
  const columns: string[] = []
  for (const entry of raw.columns) {
    const text = entry.trim()
    let names: string[] | null = null
    if (text.startsWith('[') && text.endsWith(']')) {
      try {
        const v: unknown = JSON.parse(text)
        if (Array.isArray(v) && v.every((x) => typeof x === 'string')) names = v as string[]
      } catch {
        // Not JSON: a header that really is written in brackets, so it stays a plain name.
      }
    }
    for (const n of names ?? [entry]) {
      if (n.trim() !== '' && !columns.includes(n)) columns.push(n)
    }
  }
  if (columns.length === 0) throw new SheetError('没有选择取词的列')
  if (columns.length > MAX_COLUMNS_PICKED) throw new SheetError(`取词的列最多选 ${MAX_COLUMNS_PICKED} 个，现在是 ${columns.length} 个`)

  const base = { file: raw.file, sheet: raw.sheet, columns, separator: raw.separator, dedupe: raw.dedupe, selectedTerms: raw.selectedTerms }
  if (typeof raw.where !== 'string') return { ...base, where: raw.where }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw.where)
  } catch {
    throw new SheetError(`筛选条件不是有效的 JSON：${raw.where.length > 60 ? `${raw.where.slice(0, 60)}...` : raw.where}`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SheetError('筛选条件应该是 {"列名": ["值", ...]} 这样的对象')
  }
  const where: Record<string, string[]> = {}
  for (const [name, v] of Object.entries(parsed)) {
    const values = typeof v === 'string' ? [v] : Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : null
    if (values === null) throw new SheetError(`筛选“${name}”的值应该是文本或文本列表`)
    if (values.length > MAX_FILTER_VALUES) throw new SheetError(`筛选“${name}”最多 ${MAX_FILTER_VALUES} 个值`)
    where[name] = values
  }
  return { ...base, where, exact: true }
}

/** The full width and the plain semicolon are the same separator to a person typing a list. */
function separatorPattern(sep: string, extra = ''): RegExp {
  const alts = new Set([sep])
  if (sep === '；' || sep === ';') {
    alts.add('；')
    alts.add(';')
  }
  return new RegExp([...[...alts].map(escapeRe), ...(extra ? [extra] : [])].join('|'))
}

export function findHeader(rows: string[][], need: string[], sheet: string): { at: number; col: Map<string, number> } {
  let best = { at: -1, hits: 0, col: new Map<string, number>() }
  for (let i = 0; i < Math.min(rows.length, HEADER_SCAN_ROWS); i++) {
    const cells = rows[i].map(squash)
    const col = new Map<string, number>()
    for (const name of need) {
      const at = cells.indexOf(squash(name))
      if (at >= 0) col.set(name, at)
    }
    if (col.size === need.length) return { at: i, col }
    if (col.size > best.hits) best = { at: i, hits: col.size, col }
  }
  const missing = need.filter((n) => !best.col.has(n))
  const seen = best.at >= 0 ? rows[best.at].map((c) => c.trim()).filter(Boolean) : []
  throw new SheetError(
    `分表“${sheet}”里找不到表头行：缺少列 ${missing.map((m) => `“${m}”`).join('、')}` +
      (seen.length > 0 ? `（最接近的一行有：${seen.slice(0, 12).join('、')}）` : `（前 ${HEADER_SCAN_ROWS} 行里没有任何匹配的列名）`),
  )
}

/**
 * Rows -> terms. The header row is the first row that holds every needed column name, so title lines above the
 * table are fine. A row is kept when each `where` column holds one of the accepted values (trimmed, upper and
 * lower case alike). The terms of the kept rows are split on the separator, trimmed, de-duplicated and joined.
 */
export function extractTerms(rows: string[][], spec: SheetSpec, sheet = spec.sheet): { terms: string[]; matched: number; headerRow: number } {
  const whereNames = Object.keys(spec.where)
  const { at, col } = findHeader(rows, [...new Set([...spec.columns, ...whereNames])], sheet)

  const splitTerms = separatorPattern(spec.separator)
  const splitValues = separatorPattern(spec.separator, '[,，、]')
  const accepted = new Map<string, Set<string>>()
  for (const name of whereNames) {
    // Values picked from a list are whole; values typed into a task file may hold several, joined by a separator.
    const given = spec.exact ? spec.where[name] : spec.where[name].flatMap((v) => v.split(splitValues))
    const values = given.map((v) => v.trim().toLowerCase()).filter(Boolean)
    if (values.length === 0) throw new SheetError(`筛选“${name}”没有可用的值`)
    accepted.set(name, new Set(values))
  }

  const seen = new Set<string>()
  const terms: string[] = []
  let matched = 0
  for (const row of rows.slice(at + 1)) {
    if (row.every((c) => c.trim() === '')) continue
    const cell = (name: string) => row[col.get(name) as number] ?? ''
    if (!whereNames.every((n) => (accepted.get(n) as Set<string>).has(cell(n).trim().toLowerCase()))) continue
    matched++
    for (const name of spec.columns) {
      for (const raw of cell(name).split(splitTerms)) {
        const term = raw.trim()
        if (term === '') continue
        const key = term.toLowerCase()
        if (spec.dedupe) {
          if (seen.has(key)) continue
          seen.add(key)
        }
        terms.push(term)
      }
    }
  }
  return { terms, matched, headerRow: at + 1 }
}

export async function runSheetTask(task: Task, opts: SheetRunOptions): Promise<RunResult> {
  const { files, signal } = opts
  files.init()
  const log = (level: 'info' | 'warn' | 'error', message: string) => opts.onEvent?.({ type: 'log', level, message })

  // Fails before any file work when a required input has no value.
  const raw = prepareTask(task, opts.inputs).task.sheet
  if (!raw) throw new Error('this task has no "sheet" block')
  if (signal.aborted) return { status: 'cancelled', items: 0, pages: 0, errors: 0 }

  try {
    const spec = resolveSheetSpec(raw)
    const rows = new SheetLibrary(opts.paths).workbook(spec.file).rows(spec.sheet)
    log('info', `读取 ${spec.file} / ${spec.sheet}：${rows.length} 行`)
    const extracted = extractTerms(rows, spec)
    const { matched, headerRow } = extracted
    let terms = extracted.terms
    if (spec.selectedTerms && spec.selectedTerms !== 'all') {
      let selected: unknown
      try { selected = JSON.parse(spec.selectedTerms) } catch { throw new SheetError('所选关键词格式不正确') }
      if (!Array.isArray(selected) || selected.length === 0 || !selected.every((s) => typeof s === 'string' && s.trim())) throw new SheetError('请至少选择一个关键词，或选择全部关键词')
      const available = new Set(terms.map((s) => s.toLowerCase()))
      if (selected.some((s: string) => !available.has(s.toLowerCase()))) throw new SheetError('所选关键词不在当前表格列中，请重新选择')
      const chosen = new Set(selected.map((s: string) => s.toLowerCase()))
      terms = terms.filter((s) => chosen.has(s.toLowerCase()))
    }
    log('info', `表头在第 ${headerRow} 行；${matched} 行符合条件，得到 ${terms.length} 个检索词`)

    if (terms.length === 0) {
      log('warn', '没有符合条件的检索词，没有写出结果；引用这个节点结果的下游节点会因此失败')
      files.finalizeCsv()
      return { status: 'succeeded', items: 0, pages: 1, errors: 0 }
    }
    const joined = terms.join(spec.separator)
    if (joined.length > MAX_INPUT_LENGTH) {
      log('warn', `检索词共 ${joined.length} 个字符，超过 ${MAX_INPUT_LENGTH}，传给下游节点时会被拒绝`)
    }
    const out: SheetOutput = { terms: joined, count: terms.length, rows: matched }
    files.appendItem(out)
    files.finalizeCsv()
    opts.onEvent?.({ type: 'progress', items: 1, pages: 1, errors: 0 })
    return { status: 'succeeded', items: 1, pages: 1, errors: 0 }
  } catch (e) {
    const message = firstLine(errMsg(e))
    log('error', message)
    files.finalizeCsv()
    return { status: 'failed', items: 0, pages: 0, errors: 1, error: message }
  }
}
