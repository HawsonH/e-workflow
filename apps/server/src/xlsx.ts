import { inflateRawSync } from 'node:zlib'
import { posix } from 'node:path'

/**
 * A small .xlsx reader. It only needs the cell text of each sheet, so it reads the zip directory and the
 * few XML parts involved instead of pulling in a spreadsheet library. A formula cell gives its saved result,
 * a number keeps the text Excel stored (dates stay serial numbers), and merged cells are not expanded.
 */

export class XlsxError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'XlsxError'
  }
}

/** Maximum accepted workbook upload size: 1 GiB. */
export const MAX_XLSX_BYTES = 1024 * 1024 * 1024
// Keep a decompression boundary as protection against zip bombs, while allowing a valid large XML or media part.
const MAX_PART_BYTES = MAX_XLSX_BYTES
const MAX_PARTS = 5000
const MAX_ROWS = 200_000
const MAX_COLUMNS = 1000

export interface ZipPart {
  method: number
  csize: number
  offset: number
}

/** Shared size guard so callers and tests do not need to allocate a huge buffer. */
export function assertWorkbookSize(size: number): void {
  if (size > MAX_XLSX_BYTES) throw new XlsxError(`文件太大（上限 ${MAX_XLSX_BYTES / 1024 / 1024} MB）`)
}

/** Zip directory: part name -> where its bytes are. Zip64 and encryption are not supported. */
export function readZipDirectory(buf: Buffer): Map<string, ZipPart> {
  if (buf.length < 22 || buf.readUInt32LE(0) !== 0x04034b50) throw new XlsxError('不是 .xlsx 文件（旧版 .xls 请在 Excel 里另存为 .xlsx）')
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new XlsxError('文件已损坏：找不到 zip 目录')
  const count = buf.readUInt16LE(eocd + 10)
  let at = buf.readUInt32LE(eocd + 16)
  if (count === 0xffff || at === 0xffffffff) throw new XlsxError('不支持 zip64 格式的文件')
  if (count > MAX_PARTS) throw new XlsxError('文件内部结构过多')
  const parts = new Map<string, ZipPart>()
  for (let i = 0; i < count; i++) {
    if (at + 46 > buf.length || buf.readUInt32LE(at) !== 0x02014b50) throw new XlsxError('文件已损坏：zip 目录出错')
    const flags = buf.readUInt16LE(at + 8)
    const nameLen = buf.readUInt16LE(at + 28)
    const extraLen = buf.readUInt16LE(at + 30)
    const commentLen = buf.readUInt16LE(at + 32)
    if (flags & 1) throw new XlsxError('文件有密码，无法读取')
    const name = buf.toString('utf8', at + 46, at + 46 + nameLen)
    parts.set(name, { method: buf.readUInt16LE(at + 10), csize: buf.readUInt32LE(at + 20), offset: buf.readUInt32LE(at + 42) })
    at += 46 + nameLen + extraLen + commentLen
  }
  return parts
}

/** Raw (decompressed) bytes of one zip part, or null when it is not in the archive. */
export function partBytes(buf: Buffer, parts: Map<string, ZipPart>, name: string): Buffer | null {
  const p = parts.get(name)
  if (!p) return null
  if (p.offset + 30 > buf.length || buf.readUInt32LE(p.offset) !== 0x04034b50) throw new XlsxError('文件已损坏：zip 条目出错')
  const start = p.offset + 30 + buf.readUInt16LE(p.offset + 26) + buf.readUInt16LE(p.offset + 28)
  const raw = buf.subarray(start, start + p.csize)
  if (p.method === 0) return raw
  if (p.method !== 8) throw new XlsxError(`不支持的压缩方式 ${p.method}`)
  try {
    // maxOutputLength stops a small file that inflates to gigabytes.
    return inflateRawSync(raw, { maxOutputLength: MAX_PART_BYTES })
  } catch {
    throw new XlsxError('文件已损坏或内容过大，无法解压')
  }
}

function partText(buf: Buffer, parts: Map<string, ZipPart>, name: string): string | null {
  const bytes = partBytes(buf, parts, name)
  return bytes === null ? null : bytes.toString('utf8')
}

/* ---------- xml helpers ---------- */

// One pass, so a decoded "&amp;lt;" stays "&lt;". Excel also writes control characters as _x000D_.
const ENTITY = /&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);|_x([0-9a-fA-F]{4})_/g

function decode(s: string): string {
  if (!s.includes('&') && !s.includes('_x')) return s
  return s.replace(ENTITY, (_w: string, ent: string | undefined, hex: string | undefined) => {
    if (hex !== undefined) return String.fromCharCode(parseInt(hex, 16))
    switch (ent) {
      case 'lt':
        return '<'
      case 'gt':
        return '>'
      case 'amp':
        return '&'
      case 'quot':
        return '"'
      case 'apos':
        return "'"
    }
    const e = ent as string
    const code = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
  })
}

export function attrsOf(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const m of text.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out[m[1]] = decode(m[2] ?? m[3])
  return out
}

/** Text of a shared string or inline string: every <t>, without the phonetic guide (<rPh>). */
function textOf(xml: string): string {
  let out = ''
  for (const m of xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '').matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) out += m[1]
  return decode(out)
}

/** "AB12" -> 27 (zero based column). */
export function columnOf(ref: string): number {
  let n = 0
  for (const ch of ref) {
    const c = ch.charCodeAt(0)
    if (c < 65 || c > 90) break
    n = n * 26 + (c - 64)
  }
  return n - 1
}

/* ---------- workbook ---------- */

function stripPrefixes(xml: string): string {
  return xml.replace(/<(\/?)(?:[\w.-]+:)([\w.-]+)/g, '<$1$2')
}

export interface Workbook {
  sheets: string[]
  /** The cell text of one sheet, row by row. Short rows are not padded. */
  rows(sheet: string): string[][]
  /** The zip part a sheet's XML lives at, e.g. "xl/worksheets/sheet2.xml". Used to find its drawing relationship. */
  partOf(sheet: string): string
}

export function readWorkbook(buf: Buffer): Workbook {
  assertWorkbookSize(buf.length)
  const parts = readZipDirectory(buf)
  const rawBook = partText(buf, parts, 'xl/workbook.xml')
  const book = rawBook === null ? null : stripPrefixes(rawBook)
  if (book === null) throw new XlsxError('不是 Excel 工作簿（缺少 xl/workbook.xml）')

  const targets = new Map<string, string>()
  for (const m of stripPrefixes(partText(buf, parts, 'xl/_rels/workbook.xml.rels') ?? '').matchAll(/<Relationship\b([^>]*)>/g)) {
    const a = attrsOf(m[1])
    if (a.Id && a.Target) targets.set(a.Id, a.Target.startsWith('/') ? posix.normalize(a.Target).slice(1) : posix.normalize(posix.join('xl', a.Target)))
  }
  const sheets: { name: string; part: string }[] = []
  for (const m of book.matchAll(/<sheet\b([^>]*)>/g)) {
    const a = attrsOf(m[1])
    const part = targets.get(a['r:id'] ?? '')
    if (a.name && part) sheets.push({ name: a.name, part })
  }
  if (sheets.length === 0) throw new XlsxError('工作簿里没有分表')

  let shared: string[] | null = null
  const sharedStrings = () => {
    if (shared) return shared
    const xml = stripPrefixes(partText(buf, parts, 'xl/sharedStrings.xml') ?? '')
    shared = [...xml.matchAll(/<si\b[^>]*?(?:\/>|>([\s\S]*?)<\/si>)/g)].map((m) => (m[1] === undefined ? '' : textOf(m[1])))
    return shared
  }

  return {
    sheets: sheets.map((s) => s.name),
    rows(name: string): string[][] {
      const sheet = sheets.find((s) => s.name === name)
      if (!sheet) throw new XlsxError(`没有名为“${name}”的分表（有：${sheets.map((s) => s.name).join('、')}）`)
      const xml = partText(buf, parts, sheet.part)
      if (xml === null) throw new XlsxError(`分表“${name}”的内容缺失`)
      return parseSheet(stripPrefixes(xml), sharedStrings)
    },
    partOf(name: string): string {
      const sheet = sheets.find((s) => s.name === name)
      if (!sheet) throw new XlsxError(`没有名为“${name}”的分表（有：${sheets.map((s) => s.name).join('、')}）`)
      return sheet.part
    },
  }
}

function parseSheet(xml: string, strings: () => string[]): string[][] {
  const rows: string[][] = []
  let nextRow = 0
  for (const rm of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const ra = attrsOf(rm[1])
    const rowIndex = ra.r ? parseInt(ra.r, 10) - 1 : nextRow
    nextRow = rowIndex + 1
    if (!(rowIndex >= 0) || rowIndex >= MAX_ROWS) throw new XlsxError(`行数超过上限 ${MAX_ROWS}`)
    const cells: string[] = []
    let nextCol = 0
    for (const cm of (rm[2] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const a = attrsOf(cm[1])
      const col = a.r ? columnOf(a.r) : nextCol
      nextCol = col + 1
      if (col < 0 || col >= MAX_COLUMNS) throw new XlsxError(`列数超过上限 ${MAX_COLUMNS}`)
      const inner = cm[2] ?? ''
      let value = ''
      if (a.t === 'inlineStr') value = textOf(inner)
      else {
        const v = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(inner)
        if (v) {
          if (a.t === 's') value = strings()[parseInt(v[1], 10)] ?? ''
          else if (a.t === 'b') value = v[1].trim() === '1' ? 'TRUE' : 'FALSE'
          else {
            value = decode(v[1])
            if ((!a.t || a.t === 'n') && /^-?\d+\.\d{10,}$/.test(value)) {
              const number = Number(value)
              if (Number.isFinite(number)) value = String(Number(number.toPrecision(15)))
            }
          }
        }
      }
      while (cells.length < col) cells.push('')
      cells[col] = value
    }
    while (rows.length < rowIndex) rows.push([])
    rows[rowIndex] = cells
  }
  return rows
}
