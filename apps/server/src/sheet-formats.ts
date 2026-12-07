import { read as readXlsFile, utils as XLSX_UTILS, type WorkSheet } from 'xlsx'
import { readWorkbook as readXlsxWorkbook, type Workbook as XlsxWorkbook, XlsxError } from './xlsx'

export type WorkbookKind = 'xlsx' | 'xls' | 'csv'

/** Same shape `xlsx.ts` exposes, plus which family of file it came from: the "sheetImages" node only
 *  looks for embedded pictures when it is "xlsx" (xlsm uses the same zip shape and is included). */
export interface Workbook extends XlsxWorkbook {
  kind: WorkbookKind
}

const isZip = (buf: Buffer) => buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50
const isOle2 = (buf: Buffer) => buf.length >= 8 && buf.readUInt32LE(0) === 0xe011cfd0 && buf.readUInt32LE(4) === 0xe11ab1a1

/** Legacy .xls, read through SheetJS. Password-protected files surface as a readable error instead of a crash. */
function readXls(buf: Buffer): Workbook {
  let wb: ReturnType<typeof readXlsFile>
  try {
    wb = readXlsFile(buf, { type: 'buffer', cellDates: false, cellNF: false, cellHTML: false })
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    if (/password|encrypt/i.test(message)) throw new XlsxError('文件有密码，无法读取')
    throw new XlsxError(`无法读取这个 .xls 文件：${message}`)
  }
  const sheets = wb.SheetNames
  if (sheets.length === 0) throw new XlsxError('工作簿里没有分表')
  const sheetOf = (name: string): WorkSheet => {
    const s = wb.Sheets[name]
    if (!s) throw new XlsxError(`没有名为“${name}”的分表（有：${sheets.join('、')}）`)
    return s
  }
  return {
    kind: 'xls',
    sheets,
    rows(name: string): string[][] {
      const sheet = sheetOf(name)
      // header: 1 keeps every row as an array of display strings; raw: false formats numbers/dates the way
      // Excel would show them, so a "sheet" task's text matching behaves the same as it does for .xlsx.
      const rows = XLSX_UTILS.sheet_to_json<string[]>(sheet, { header: 1, raw: false, defval: '', blankrows: true }) as unknown[][]
      return rows.map((r) => r.map((c) => (c === null || c === undefined ? '' : String(c))))
    },
    partOf(name: string): string {
      sheetOf(name)
      return name
    },
  }
}

/** Which byte the file was decoded with, going by a leading BOM or by whether strict UTF-8 decoding round-trips. */
function decodeCsvText(buf: Buffer): string {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString('utf8')
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le')
  try {
    const text = buf.toString('utf8')
    // toString('utf8') silently replaces bad bytes with U+FFFD instead of throwing; catch that case so a
    // GBK/GB18030 file (common from older Excel/WPS exports on Windows) is retried instead of garbled.
    if (!text.includes('\ufffd')) return text
  } catch {
    /* fall through to gb18030 */
  }
  return new TextDecoder('gb18030').decode(buf)
}

/** First comma, semicolon or tab seen in the first non-empty line; defaults to comma. */
function sniffDelimiter(text: string): string {
  const firstLine = text.split(/\r\n|\r|\n/).find((l) => l.trim() !== '') ?? ''
  let best = ','
  let bestCount = -1
  for (const d of [',', ';', '\t']) {
    const count = firstLine.split(d).length - 1
    if (count > bestCount) {
      best = d
      bestCount = count
    }
  }
  return best
}

/** RFC4180-ish parse: quoted fields may contain the delimiter, newlines and escaped quotes ("" -> "). */
function parseCsv(text: string, delimiter: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false
  let i = 0
  const pushField = () => {
    row.push(field)
    field = ''
  }
  const pushRow = () => {
    pushField()
    rows.push(row)
    row = []
  }
  while (i < text.length) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i += 2
          continue
        }
        inQuotes = false
        i++
        continue
      }
      field += ch
      i++
      continue
    }
    if (ch === '"') {
      inQuotes = true
      i++
      continue
    }
    if (ch === delimiter) {
      pushField()
      i++
      continue
    }
    if (ch === '\r') {
      i++
      continue
    }
    if (ch === '\n') {
      pushRow()
      i++
      continue
    }
    field += ch
    i++
  }
  if (field !== '' || row.length > 0) pushRow()
  return rows
}

const MAX_CSV_ROWS = 200_000
const MAX_CSV_COLUMNS = 1000

function readCsv(buf: Buffer, sheetName: string): Workbook {
  const text = decodeCsvText(buf)
  const delimiter = sniffDelimiter(text)
  const rows = parseCsv(text, delimiter)
  if (rows.length > MAX_CSV_ROWS) throw new XlsxError(`行数超过上限 ${MAX_CSV_ROWS}`)
  for (const r of rows) if (r.length > MAX_CSV_COLUMNS) throw new XlsxError(`列数超过上限 ${MAX_CSV_COLUMNS}`)
  return {
    kind: 'csv',
    sheets: [sheetName],
    rows(name: string): string[][] {
      if (name !== sheetName) throw new XlsxError(`没有名为“${name}”的分表（有：${sheetName}）`)
      return rows
    },
    partOf(name: string): string {
      if (name !== sheetName) throw new XlsxError(`没有名为“${name}”的分表（有：${sheetName}）`)
      return sheetName
    },
  }
}

/** `"file.csv"` -> `"file"`, used as a csv's one and only "sheet" name since csv has no concept of tabs. */
export function baseNameOf(file: string): string {
  return file.replace(/\.[^.]+$/, '')
}

/**
 * Opens a spreadsheet of any supported kind by sniffing its bytes, not its extension: a zip signature is
 * xlsx/xlsm (read with the existing zip-aware reader), an OLE2 signature is legacy .xls (read with SheetJS),
 * anything else is treated as csv. `file` is only used to name a csv's single sheet.
 *
 * The extension still guards against a flat-out wrong upload: a ".xlsx"/".xlsm" that is not really a zip,
 * or a ".xls" that is not really an OLE2 file, is rejected instead of being silently read as csv text.
 */
export function openWorkbook(file: string, buf: Buffer): Workbook {
  const ext = /\.([A-Za-z0-9]+)$/.exec(file)?.[1]?.toLowerCase()
  if (isZip(buf)) return { ...readXlsxWorkbook(buf), kind: 'xlsx' }
  if (isOle2(buf)) return readXls(buf)
  if (ext === 'xlsx' || ext === 'xlsm') throw new XlsxError('不是 .xlsx 文件（旧版 .xls 请在 Excel 里另存为 .xlsx）')
  if (ext === 'xls') throw new XlsxError('不是有效的 .xls 文件')
  return readCsv(buf, baseNameOf(file))
}
