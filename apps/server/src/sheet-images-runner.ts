import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { externalImageRefOf, fetchExternalImage, hasExternalImage } from './external-image'
import { prepareTask } from './inputs'
import type { RunFiles } from './output'
import type { Paths } from './paths'
import type { RunEvent, RunResult } from './runner'
import { isColumnLetter, type SheetImagesSpec, type Task } from './schema'
import { openWorkbook, type Workbook } from './sheet-formats'
import { findHeader, SheetError } from './sheet-runner'
import { SheetLibrary } from './sheets'
import { columnOf } from './xlsx'
import { extOf, XlsxImageIndex } from './xlsx-images'
import { errMsg } from './util'

export interface SheetImagesRunOptions {
  files: RunFiles
  paths: Paths
  signal: AbortSignal
  /** Values for the task's declared inputs. Missing ones fall back to the defaults. */
  inputs?: Record<string, string>
  onEvent?: (e: RunEvent) => void
}

interface ColumnSet {
  /** 0-based column index for name/cost/image, resolved either by header text or by a bare column letter. */
  name: number
  cost: number
  image: number
  /** First data row (0-based), right after the header; 0 when every column was given as a letter. */
  dataFrom: number
}

/**
 * Resolves nameColumn/costColumn/imageColumn for one worksheet: header text first (reusing the "sheet" task's
 * own header finder, so a merged title row above the table is skipped the same way), a bare column letter
 * (e.g. "A", "AB") as a fallback. When every one of the three is a letter, there is no header row to look for
 * and the whole sheet is the data area.
 */
export function resolveColumns(rows: string[][], nameColumn: string, costColumn: string, imageColumn: string, sheet: string): ColumnSet {
  const wanted = [nameColumn, costColumn, imageColumn]
  if (wanted.every(isColumnLetter)) {
    return { name: columnOf(nameColumn), cost: columnOf(costColumn), image: columnOf(imageColumn), dataFrom: 0 }
  }
  const byText = wanted.filter((w) => !isColumnLetter(w))
  try {
    const { at, col } = findHeader(rows, byText, sheet)
    const indexOf = (w: string) => (isColumnLetter(w) ? columnOf(w) : (col.get(w) as number))
    return { name: indexOf(nameColumn), cost: indexOf(costColumn), image: indexOf(imageColumn), dataFrom: at + 1 }
  } catch (e) {
    if (e instanceof SheetError) throw new SheetError(e.message)
    throw e
  }
}

function imageOnlyColumns(rows: string[][], imageColumn: string, sheet: string): ColumnSet {
  const data = isColumnLetter(imageColumn)
    ? { at: -1, col: columnOf(imageColumn) }
    : (() => { const found = findHeader(rows, [imageColumn], sheet); return { at: found.at, col: found.col.get(imageColumn) as number } })()
  return { name: data.col, cost: data.col, image: data.col, dataFrom: data.at + 1 }
}

interface SheetOutcome {
  rows: number
  withImage: number
  skippedNoImage: number
}

/** Parses a `rows` field value: "all" (default, same as not restricting) or a JSON array of 1-based row numbers. */
export function parseRowFilter(text: string | undefined): Set<number> | null {
  if (text === undefined || text.trim() === '' || text.trim() === 'all') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new SheetError('rows 不是合法的 JSON：应为 "all" 或行号数组，如 [2,5,9]')
  }
  if (!Array.isArray(parsed) || !parsed.every((n) => typeof n === 'number' && Number.isInteger(n) && n > 0)) {
    throw new SheetError('rows 应为 "all" 或正整数行号数组，如 [2,5,9]')
  }
  return new Set(parsed)
}

/** One data row of a worksheet, read for the row-picker control: name, cost text and whether a picture resolves. */
export interface SheetRowInfo {
  row: number
  name: string
  cost: string
  hasImage: boolean
}

export const MAX_ROWS_LISTED = 2000

/** Lists a worksheet's data rows (name not empty) for the "which rows to test" picker, without reading image bytes. */
export function listSheetRows(
  wb: Workbook,
  index: XlsxImageIndex,
  sheetName: string,
  nameColumn: string,
  costColumn: string,
  imageColumn: string,
  imageOnly = false,
): { rows: SheetRowInfo[]; truncated: boolean } {
  const rows = wb.rows(sheetName)
  const cols = imageOnly ? imageOnlyColumns(rows, imageColumn, sheetName) : resolveColumns(rows, nameColumn, costColumn, imageColumn, sheetName)
  const out: SheetRowInfo[] = []
  let truncated = false
  const end = imageOnly ? Math.max(rows.length, index.lastRow(sheetName, cols.image) + 1) : rows.length
  for (let r = cols.dataFrom; r < end; r++) {
    const row = rows[r] ?? (imageOnly ? [] : undefined)
    if (!row) continue
    const name = imageOnly ? `第 ${r + 1} 行` : (row[cols.name] ?? '').trim()
    if (!imageOnly && name === '') continue
    if (out.length >= MAX_ROWS_LISTED) {
      truncated = true
      break
    }
    const cellText = row[cols.image] ?? ''
    const dispimgId = XlsxImageIndex.dispimgId(cellText)
    const hit = dispimgId ? index.byId(dispimgId) : index.atRow(sheetName, r, cols.image, imageOnly)
    const hasImage = hit !== null || hasExternalImage(cellText)
    if (imageOnly && !hasImage && row.every((c) => c.trim() === '')) continue
    out.push({ row: r + 1, name, cost: imageOnly ? '' : (row[cols.cost] ?? '').trim(), hasImage })
  }
  return { rows: out, truncated }
}

/** Reads one worksheet's data rows, extracts each row's picture, and writes an item for every named row that has one. */
async function processSheet(
  wb: Workbook,
  index: XlsxImageIndex,
  sheetName: string,
  spec: SheetImagesSpec,
  files: RunFiles,
  remaining: { n: number },
  rowFilter: Set<number> | null,
  counts: { picked: number; images: number },
  selected: { sheet: string; row: number; hasImage: boolean }[],
  warn: (message: string) => void,
): Promise<SheetOutcome> {
  const rows = wb.rows(sheetName)
  const cols = spec.imageOnly ? imageOnlyColumns(rows, spec.imageColumn, sheetName) : resolveColumns(rows, spec.nameColumn, spec.costColumn, spec.imageColumn, sheetName)
  const outcome: SheetOutcome = { rows: 0, withImage: 0, skippedNoImage: 0 }

  const end = spec.imageOnly ? Math.max(rows.length, index.lastRow(sheetName, cols.image) + 1) : rows.length
  for (let r = cols.dataFrom; r < end && remaining.n > 0; r++) {
    const row = rows[r] ?? (spec.imageOnly ? [] : undefined)
    if (!row || (!spec.imageOnly && row.every((c) => c.trim() === ''))) continue
    const name = spec.imageOnly ? `第 ${r + 1} 行` : (row[cols.name] ?? '').trim()
    if (!spec.imageOnly && name === '') continue
    if (rowFilter && !rowFilter.has(r + 1)) continue
    counts.picked++
    outcome.rows++
    const entry = { sheet: sheetName, row: r + 1, hasImage: false }
    selected.push(entry)

    const cellText = row[cols.image] ?? ''
    const dispimgId = XlsxImageIndex.dispimgId(cellText)
    const hit = dispimgId ? index.byId(dispimgId) : index.atRow(sheetName, r, cols.image, spec.imageOnly)
    let bytes: Buffer
    let ext: string
    if (hit) {
      try { bytes = index.bytesOf(hit.part) } catch { outcome.skippedNoImage++; warn(`分表“${sheetName}”第 ${r + 1} 行图片读取失败`); continue }
      ext = extOf(hit.part)
    } else {
      const ref = externalImageRefOf(cellText)
      const fetched = ref ? await fetchExternalImage(ref).catch(() => null) : null
      if (!fetched) {
        outcome.skippedNoImage++
        if (!spec.imageOnly || row.some((c) => c.trim() !== '') || rowFilter?.has(r + 1)) warn(`分表“${sheetName}”第 ${r + 1} 行没有可读取的图片`)
        continue
      }
      bytes = fetched.bytes
      ext = fetched.ext
    }
    counts.images++
    entry.hasImage = true
    const dest = files.artifactPath('downloads', `img-${String(counts.images).padStart(4, '0')}.${ext}`)
    writeFileSync(dest, bytes)

    files.appendItem({
      sheet: sheetName,
      row: r + 1,
      name,
      cost: spec.imageOnly ? '' : (row[cols.cost] ?? '').trim(),
      image: dest,
      rotation: hit?.rotation ?? 0,
      rowsFile: files.itemsPath,
      _key: `${sheetName}!${r + 1}`,
      _scrapedAt: new Date().toISOString(),
    })
    outcome.withImage++
    remaining.n--
  }
  return outcome
}

export async function runSheetImagesTask(task: Task, opts: SheetImagesRunOptions): Promise<RunResult> {
  const { files, signal } = opts
  files.init()
  const log = (level: 'info' | 'warn' | 'error', message: string) => opts.onEvent?.({ type: 'log', level, message })

  const raw = prepareTask(task, opts.inputs).task.sheetImages
  if (!raw) throw new Error('this task has no "sheetImages" block')
  if (signal.aborted) return { status: 'cancelled', items: 0, pages: 0, errors: 0 }

  try {
    let rowFilter: Set<number> | null
    try {
      rowFilter = parseRowFilter(raw.rows)
    } catch (e) {
      const message = errMsg(e)
      log('error', message)
      files.finalizeCsv()
      return { status: 'failed', items: 0, pages: 0, errors: 1, error: message }
    }

    const library = new SheetLibrary(opts.paths)
    const buf = library.read(raw.file)
    const wb = openWorkbook(raw.file, buf)
    writeFileSync(join(files.dir, 'source-workbook'), buf)
    const selected: { sheet: string; row: number; hasImage: boolean }[] = []
    const headers: Record<string, number | null> = {}
    const index = new XlsxImageIndex(buf, wb)

    const sheetNames = raw.sheet === '*' ? wb.sheets : [raw.sheet]
    const remaining = { n: raw.maxRows ?? Number.MAX_SAFE_INTEGER }
    const counts = { picked: 0, images: 0 }
    let totalRows = 0
    let totalWithImage = 0
    let totalSkipped = 0
    let processedAny = false

    for (const sheetName of sheetNames) {
      if (signal.aborted) break
      try {
        const columns = raw.imageOnly ? imageOnlyColumns(wb.rows(sheetName), raw.imageColumn, sheetName) : resolveColumns(wb.rows(sheetName), raw.nameColumn, raw.costColumn, raw.imageColumn, sheetName)
        headers[sheetName] = columns.dataFrom === 0 ? null : columns.dataFrom
        const outcome = await processSheet(wb, index, sheetName, raw, files, remaining, rowFilter, counts, selected, (message) => log('warn', message))
        totalRows += outcome.rows
        totalWithImage += outcome.withImage
        totalSkipped += outcome.skippedNoImage
        processedAny = true
        log('info', `分表“${sheetName}”：${outcome.rows} 行数据，${outcome.withImage} 行有图片，${outcome.skippedNoImage} 行跳过（没有图片）`)
      } catch (e) {
        if (e instanceof SheetError && raw.sheet === '*') {
          log('warn', `分表“${sheetName}”：${e.message}，已跳过`)
          continue
        }
        throw e
      }
    }

    if (!processedAny) {
      const message = `没有任何分表能找到列 ${raw.nameColumn}、${raw.costColumn}、${raw.imageColumn}`
      log('error', message)
      files.finalizeCsv()
      return { status: 'failed', items: 0, pages: 0, errors: 1, error: message }
    }

    if (rowFilter && counts.picked === 0) {
      const message = '没有选中任何商品行'
      log('error', message)
      files.finalizeCsv()
      return { status: 'failed', items: 0, pages: 0, errors: 1, error: message }
    }
    if (raw.imageOnly && totalWithImage === 0) {
      const message = '所选图片列没有可读取的图片'
      log('error', message)
      files.finalizeCsv()
      return { status: 'failed', items: 0, pages: sheetNames.length, errors: 1, error: message }
    }

    writeFileSync(join(files.dir, 'source-manifest.json'), JSON.stringify({ file: raw.file, kind: wb.kind, headers, selected }))
    files.finalizeCsv()
    log('info', `共 ${totalRows} 行数据，${totalWithImage} 行写出，${totalSkipped} 行因没有图片跳过`)
    opts.onEvent?.({ type: 'progress', items: totalWithImage, pages: sheetNames.length, errors: 0 })
    return { status: signal.aborted ? 'cancelled' : 'succeeded', items: totalWithImage, pages: sheetNames.length, errors: 0 }
  } catch (e) {
    const message = errMsg(e).split('\n')[0]
    log('error', message)
    files.finalizeCsv()
    return { status: 'failed', items: 0, pages: 0, errors: 1, error: message }
  }
}
