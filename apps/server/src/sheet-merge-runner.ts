import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { unzipSync, zipSync } from 'fflate'
import { XMLValidator } from 'fast-xml-parser'
import * as XLSX from 'xlsx'
import { prepareTask } from './inputs'
import { RunFiles } from './output'
import { SAFE_NAME, type Paths } from './paths'
import type { RunResult } from './runner'
import type { Task } from './schema'
import { openWorkbook } from './sheet-formats'
import { attrsOf, columnOf } from './xlsx'

interface Manifest { file: string; kind: string; headers: Record<string, number | null>; selected: { sheet: string; row: number; hasImage: boolean }[] }
type Options = { files: RunFiles; paths: Paths; signal: AbortSignal; inputs?: Record<string, string> }
const OZON = ['同款数', '剔除数', '最低价₽', '销量前三价₽', '平均价₽', '最低价¥', '销量前三价¥', '销量前三月销量', '销量前三链接', '平均价¥', '同款价格₽', '同款商品明细', '同款链接', '搜索链接', '状态', '提示']
const ALI = ['同款数', '成本价', '最低价¥', '最高前三价¥', '平均价¥', '同款商品明细', '同款链接', '搜索链接', '状态', '提示']
const key = (sheet: unknown, row: unknown) => JSON.stringify([String(sheet), Number(row)])
const xmlText = (value: unknown) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')

function runFiles(paths: Paths, id: string): RunFiles {
  if (!SAFE_NAME.test(id)) throw new Error('无效的上游运行 ID')
  return new RunFiles(join(paths.runs, id))
}

function columnName(index: number): string {
  let n = index + 1, out = ''
  while (n > 0) { n--; out = String.fromCharCode(65 + n % 26) + out; n = Math.floor(n / 26) }
  return out
}

function modifySheet(xml: string, header: number | null, updates: Map<number, unknown[]>, columns: string[], drawingLast = -1): { xml: string; start: number } {
  if (XMLValidator.validate(xml) !== true) throw new Error('工作表 XML 损坏')
  let last = drawingLast
  for (const m of xml.matchAll(/<(?:[\w.-]+:)?c\b([^>]*)/g)) {
    const ref = attrsOf(m[1]).r
    if (ref) last = Math.max(last, columnOf(ref.replace(/\$/g, '')))
  }
  for (const m of xml.matchAll(/<(?:[\w.-]+:)?col\b([^>]*)/g)) {
    const max = Number(attrsOf(m[1]).max || 0)
    // Excel may apply default formatting to every remaining column; it does not reserve them as content.
    if (max < 16384) last = Math.max(last, max - 1)
  }
  const dimension = /<(?:[\w.-]+:)?dimension\b([^>]*)/.exec(xml)
  const dimensionRef = dimension && attrsOf(dimension[1]).ref
  if (dimensionRef) last = Math.max(last, columnOf(dimensionRef.split(':').pop()!.replace(/\$/g, '')))
  for (const m of xml.matchAll(/<(?:[\w.-]+:)?mergeCell\b([^>]*)/g)) {
    const ref = attrsOf(m[1]).ref
    if (ref) last = Math.max(last, columnOf(ref.split(':').pop()!.replace(/\$/g, '')))
  }
  const start = last + 1
  if (start + columns.length > 16384) throw new Error('表格列数超过 Excel 上限')
  if (header !== null) updates.set(header, columns)
  const match = /<((?:[\w.-]+:)?sheetData)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1\s*>)/.exec(xml)
  if (!match) throw new Error('工作表缺少 sheetData')
  const tag = match[1], prefix = tag.includes(':') ? tag.split(':')[0] + ':' : ''
  const cells = (row: number, vals: unknown[]) => vals.map((v, i) => v === '' || v == null ? '' : '<' + prefix + 'c r="' + columnName(start + i) + row + '" t="inlineStr"><' + prefix + 'is><' + prefix + 't xml:space="preserve">' + xmlText(v) + '</' + prefix + 't></' + prefix + 'is></' + prefix + 'c>').join('')
  let body = match[3] ?? ''
  const pending = [...updates.keys()].sort((a, b) => a - b)
  let next = 0
  const newRow = (row: number) => '<' + prefix + 'row r="' + row + '">' + cells(row, updates.get(row)!) + '</' + prefix + 'row>'
  body = body.replace(/<((?:[\w.-]+:)?row)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1\s*>)/g, (whole, rowTag: string, attr: string, contents: string | undefined) => {
    const row = Number(attrsOf(attr).r)
    let before = ''
    while (next < pending.length && pending[next] < row) before += newRow(pending[next++])
    if (pending[next] !== row) return before + whole
    next++
    return before + '<' + rowTag + attr + '>' + (contents ?? '') + cells(row, updates.get(row)!) + '</' + rowTag + '>'
  })
  while (next < pending.length) body += newRow(pending[next++])
  let result = xml.slice(0, match.index) + '<' + tag + match[2] + '>' + body + '</' + tag + '>' + xml.slice(match.index! + match[0].length)
  result = result.replace(/<((?:[\w.-]+:)?dimension)\b([^>]*?)\/>/, (all, name: string, attr: string) => {
    const ref = attrsOf(attr).ref
    if (!ref) return all
    const endRow = Math.max(...[...updates.keys()], Number(/\d+$/.exec(ref)?.[0] ?? 1))
    return '<' + name + ' ref="' + ref.split(':')[0] + ':' + columnName(start + columns.length - 1) + endRow + '"/>'
  })
  return { xml: result, start }
}

function addLegend(zip: Record<string, Uint8Array>, rows: string[][]): void {
  const workbook = Buffer.from(zip['xl/workbook.xml']).toString('utf8')
  const rels = Buffer.from(zip['xl/_rels/workbook.xml.rels']).toString('utf8')
  const content = Buffer.from(zip['[Content_Types].xml']).toString('utf8')
  if ([workbook, rels, content].some((xml) => XMLValidator.validate(xml) !== true)) throw new Error('工作簿结构损坏')
  const existingNames = new Set([...workbook.matchAll(/<(?:[\w.-]+:)?sheet\b([^>]*)/g)].map((m) => attrsOf(m[1]).name))
  let name = '结果列说明', suffix = 2
  while (existingNames.has(name)) name = '结果列说明' + suffix++
  const sheetIds = [...workbook.matchAll(/<(?:[\w.-]+:)?sheet\b([^>]*)/g)].map((m) => Number(attrsOf(m[1]).sheetId) || 0)
  const sheetId = Math.max(0, ...sheetIds) + 1
  let number = 1
  while (zip['xl/worksheets/sheet' + number + '.xml']) number++
  let relId = 'rIdMerge' + number
  while (rels.includes('"' + relId + '"') || rels.includes("'" + relId + "'")) relId += 'x'
  const sheetsTag = /<((?:[\w.-]+:)?sheets)\b[^>]*>/.exec(workbook)?.[1]
  const relationshipsTag = /<((?:[\w.-]+:)?Relationships)\b[^>]*>/.exec(rels)?.[1]
  const typesTag = /<((?:[\w.-]+:)?Types)\b[^>]*>/.exec(content)?.[1]
  if (!sheetsTag || !relationshipsTag || !typesTag) throw new Error('无法添加结果列说明分表')
  const prefix = (tag: string) => tag.includes(':') ? tag.split(':')[0] + ':' : ''
  const insert = (xml: string, tag: string, node: string) => xml.replace('</' + tag + '>', node + '</' + tag + '>')
  const sheetNode = '<' + prefix(sheetsTag) + 'sheet name="' + xmlText(name) + '" sheetId="' + sheetId + '" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="' + relId + '"/>'
  const relNode = '<' + prefix(relationshipsTag) + 'Relationship Id="' + relId + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' + number + '.xml"/>'
  const typeNode = '<' + prefix(typesTag) + 'Override PartName="/xl/worksheets/sheet' + number + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
  zip['xl/workbook.xml'] = Buffer.from(insert(workbook, sheetsTag, sheetNode))
  zip['xl/_rels/workbook.xml.rels'] = Buffer.from(insert(rels, relationshipsTag, relNode))
  zip['[Content_Types].xml'] = Buffer.from(insert(content, typesTag, typeNode))
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), 'Sheet1')
  const generated = unzipSync(XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer)
  zip['xl/worksheets/sheet' + number + '.xml'] = generated['xl/worksheets/sheet1.xml']
}

export async function runSheetMergeTask(task: Task, opts: Options): Promise<RunResult> {
  opts.files.init()
  try {
    const spec = prepareTask(task, opts.inputs).task.sheetMerge!
    const columns = [...OZON.map((v) => 'Ozon_' + v), ...(spec.ali ? ALI.map((v) => '1688_' + v) : [])]
    const clean = runFiles(opts.paths, spec.clean)
    const manifest = JSON.parse(readFileSync(join(clean.dir, 'source-manifest.json'), 'utf8')) as Manifest
    if (manifest.kind === 'xls') throw new Error('旧版 .xls 无法无损整合，请先另存为 .xlsx 后重新运行')
    const source = readFileSync(join(clean.dir, 'source-workbook'))
    const wb = openWorkbook(manifest.file, source)
    const load = (id: string) => id && existsSync(join(runFiles(opts.paths, id).dir, 'items.jsonl')) ? runFiles(opts.paths, id).readItems() : []
    const ozon = new Map(load(spec.ozon).map((r) => [key(r['分表'], r['行号']), r]))
    const ali = new Map(load(spec.ali).map((r) => [key(r['分表'], r['行号']), r]))
    const resultBySheet = new Map<string, Map<number, unknown[]>>()
    for (const sheet of Object.keys(manifest.headers)) resultBySheet.set(sheet, new Map())
    for (const row of manifest.selected) {
      const o = ozon.get(key(row.sheet, row.row))
      const a = ali.get(key(row.sheet, row.row))
      const status = row.hasImage ? (spec.ozon ? '未处理或运行失败' : '未运行') : '无图片'
      const values = [...OZON.map((v) => o?.[v] ?? (v === '状态' ? status : '')), ...(spec.ali ? ALI.map((v) => a?.[v] ?? (v === '状态' ? (row.hasImage ? '未处理或运行失败' : '无图片') : '')) : [])]
      if (!resultBySheet.has(row.sheet)) resultBySheet.set(row.sheet, new Map())
      resultBySheet.get(row.sheet)!.set(row.row, values)
    }
    let output: Buffer
    const extension = extname(manifest.file).toLowerCase() === '.xlsm' ? '.xlsm' : '.xlsx'
    if (manifest.kind === 'csv') {
      const rows = wb.rows(wb.sheets[0]).map((r) => [...r])
      const start = Math.max(0, ...rows.map((r) => r.length))
      for (const [row, values] of resultBySheet.get(wb.sheets[0]) ?? []) { rows[row - 1] ??= []; values.forEach((v, i) => { rows[row - 1][start + i] = String(v ?? '') }) }
      const header = manifest.headers[wb.sheets[0]]
      if (header != null) { rows[header - 1] ??= []; columns.forEach((v, i) => { rows[header - 1][start + i] = v }) }
      const book = XLSX.utils.book_new()
      XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), wb.sheets[0].slice(0, 31) || 'Sheet1')
      if (header == null) XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['分表', '列', '说明'], ...columns.map((c, i) => [wb.sheets[0], columnName(start + i), c])]), '结果列说明')
      output = XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer
    } else {
      const zip = unzipSync(source)
      const legend: string[][] = [['分表', '列', '说明']]
      for (const [sheet, updates] of resultBySheet) {
        const part = wb.partOf(sheet)
        if (!zip[part]) throw new Error('分表内容不存在：' + sheet)
        const header = manifest.headers[sheet]
        // Drawings can extend past the last populated cell, so keep result columns beyond their anchors.
        let drawingLast = -1
        for (const [name, data] of Object.entries(zip)) {
          if (!/^xl\/drawings\/drawing\d+\.xml$/i.test(name)) continue
          for (const m of Buffer.from(data).toString('utf8').matchAll(/<(?:[\w.-]+:)?col>(\d+)<\/(?:[\w.-]+:)?col>/g)) drawingLast = Math.max(drawingLast, Number(m[1]))
        }
        const modified = modifySheet(Buffer.from(zip[part]).toString('utf8'), header ?? null, updates, columns, drawingLast)
        if (header == null) columns.forEach((c, i) => legend.push([sheet, columnName(modified.start + i), c]))
        zip[part] = Buffer.from(modified.xml)
      }
      if (legend.length > 1) addLegend(zip, legend)
      output = Buffer.from(zipSync(zip, { level: 1 }))
    }
    if (opts.signal.aborted) return { status: 'cancelled', items: 0, pages: 0, errors: 0 }
    const name = manifest.file.replace(/\.[^.]+$/, '').slice(0, 65) + '_比价整合' + extension
    const destination = opts.files.artifactPath('downloads', name)
    writeFileSync(destination, output)
    // `items.csv` only records this artifact for workflow bindings. The actual user-facing result is
    // the copied workbook below, with columns appended to the right of the original sheet data.
    opts.files.appendItem({ file: destination.split(/[\\/]/).pop(), outputFile: destination.split(/[\\/]/).pop(), rows: manifest.selected.length })
    opts.files.finalizeCsv()
    return { status: 'succeeded', items: manifest.selected.length, pages: resultBySheet.size, errors: 0 }
  } catch (e) {
    opts.files.finalizeCsv()
    return { status: 'failed', items: 0, pages: 0, errors: 1, error: e instanceof Error ? e.message : String(e) }
  }
}
