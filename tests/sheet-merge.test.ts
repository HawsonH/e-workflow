import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { unzipSync, zipSync } from 'fflate'
import { afterEach, describe, expect, it } from 'vitest'
import { RunFiles } from '../apps/server/src/output'
import { createPaths, ensureDirs } from '../apps/server/src/paths'
import { parseTask } from '../apps/server/src/schema'
import { runSheetMergeTask } from '../apps/server/src/sheet-merge-runner'
import { openWorkbook } from '../apps/server/src/sheet-formats'
import { buildXlsx } from './xlsx-fixture'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

describe('spreadsheet result merge', () => {
  it('preserves workbook parts and joins rows by sheet and original row even when Ozon failed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'merge-')); roots.push(root)
    const paths = createPaths(root); ensureDirs(paths)
    const clean = new RunFiles(join(paths.runs, 'clean')); clean.init()
    const sourceZip = unzipSync(buildXlsx([{ name: 'A', rows: [['name'], ['same'], ['same']] }, { name: 'B', rows: [['name'], ['same']] }]))
    sourceZip['xl/media/image1.png'] = Buffer.from('original image')
    const source = Buffer.from(zipSync(sourceZip))
    writeFileSync(join(clean.dir, 'source-workbook'), source)
    writeFileSync(join(clean.dir, 'source-manifest.json'), JSON.stringify({ file: 'source.xlsx', kind: 'xlsx', headers: { A: 1, B: 1 }, selected: [{ sheet: 'A', row: 2, hasImage: true }, { sheet: 'A', row: 3, hasImage: true }, { sheet: 'B', row: 2, hasImage: true }] }))
    clean.appendItem({ sheet: 'A', row: 2 }); clean.appendItem({ sheet: 'A', row: 3 }); clean.appendItem({ sheet: 'B', row: 2 })
    const ozon = new RunFiles(join(paths.runs, 'ozon')); ozon.init()
    ozon.appendItem({ 分表: 'B', 行号: 2, 状态: '已核算', '最低价¥': 9 })
    ozon.appendItem({ 分表: 'A', 行号: 3, 状态: '无同款' })
    const ali = new RunFiles(join(paths.runs, 'ali'))
    ali.init()
    ali.appendItem({ 分表: 'A', 行号: 2, 状态: '已核算', 成本价: 16 })
    const merge = parseTask('name: merge\nsheetMerge: { clean: clean, ozon: ozon, ali: ali }')
    if (!merge.ok) throw new Error(merge.errors.join(','))
    const files = new RunFiles(join(paths.runs, 'merge'))
    expect((await runSheetMergeTask(merge.task, { files, paths, signal: new AbortController().signal })).status).toBe('succeeded')
    const out = readFileSync(join(files.dir, 'downloads', String(files.readItems()[0].file)))
    const result = openWorkbook('output.xlsx', out)
    const a = result.rows('A'), b = result.rows('B')
    expect(a[0]).not.toContain('Ozon_剔除数')
    const statusCol = a[0].indexOf('Ozon_状态'), priceCol = b[0].indexOf('Ozon_最低价¥'), aliCol = a[0].indexOf('1688_状态')
    expect(a[1][statusCol]).toBe('未处理或运行失败')
    expect(a[2][statusCol]).toBe('无同款')
    expect(b[1][priceCol]).toBe('9')
    expect(a[1][aliCol]).toBe('已核算')
    expect(a[1][a[0].indexOf('1688_成本价')]).toBe('16')
    expect(Buffer.from(unzipSync(out)['xl/media/image1.png']).toString()).toBe('original image')
    expect(readFileSync(join(clean.dir, 'source-workbook'))).toEqual(source)
  })

  it('adds a legend for a sheet without headers without moving its first row', async () => {
    const root = mkdtempSync(join(tmpdir(), 'merge-')); roots.push(root)
    const paths = createPaths(root); ensureDirs(paths)
    const clean = new RunFiles(join(paths.runs, 'clean')); clean.init()
    writeFileSync(join(clean.dir, 'source-workbook'), buildXlsx([{ name: 'A', rows: [['product']] }]))
    writeFileSync(join(clean.dir, 'source-manifest.json'), JSON.stringify({ file: 'source.xlsx', kind: 'xlsx', headers: { A: null }, selected: [{ sheet: 'A', row: 1, hasImage: false }] }))
    const merge = parseTask('name: merge\nsheetMerge: { clean: clean, ozon: "", ali: "" }')
    if (!merge.ok) throw new Error(merge.errors.join(','))
    const files = new RunFiles(join(paths.runs, 'merge'))
    const result = await runSheetMergeTask(merge.task, { files, paths, signal: new AbortController().signal })
    expect(result.status, result.error).toBe('succeeded')
    const wb = openWorkbook('output.xlsx', readFileSync(join(files.dir, 'downloads', String(files.readItems()[0].file))))
    expect(wb.rows('A')[0][0]).toBe('product')
    expect(wb.sheets).toContain('结果列说明')
    expect(wb.rows('结果列说明')[1][2]).toBe('Ozon_同款数')
  })

  it('converts CSV and refuses legacy xls without altering the source', async () => {
    const root = mkdtempSync(join(tmpdir(), 'merge-')); roots.push(root)
    const paths = createPaths(root); ensureDirs(paths)
    const clean = new RunFiles(join(paths.runs, 'clean')); clean.init()
    writeFileSync(join(clean.dir, 'source-workbook'), Buffer.from('name,price\nproduct,3\n'))
    const manifest = { file: 'source.csv', kind: 'csv', headers: { source: 1 }, selected: [{ sheet: 'source', row: 2, hasImage: true }] }
    writeFileSync(join(clean.dir, 'source-manifest.json'), JSON.stringify(manifest))
    const merge = parseTask('name: merge\nsheetMerge: { clean: clean, ozon: "", ali: "" }')
    if (!merge.ok) throw new Error(merge.errors.join(','))
    const files = new RunFiles(join(paths.runs, 'merge'))
    expect((await runSheetMergeTask(merge.task, { files, paths, signal: new AbortController().signal })).status).toBe('succeeded')
    const wb = openWorkbook('output.xlsx', readFileSync(join(files.dir, 'downloads', String(files.readItems()[0].file))))
    expect(wb.rows('source')[1][0]).toBe('product')
    writeFileSync(join(clean.dir, 'source-manifest.json'), JSON.stringify({ ...manifest, kind: 'xls' }))
    const rejected = await runSheetMergeTask(merge.task, { files: new RunFiles(join(paths.runs, 'rejected')), paths, signal: new AbortController().signal })
    expect(rejected.error).toContain('另存为 .xlsx')
  })

  it('preserves all non-worksheet parts from a real workbook', async () => {
    const sourcePath = join(process.cwd(), 'sheets', '七遇集团现货货盘表(广州百媚化妆品：莫).xlsx')
    if (!existsSync(sourcePath)) return
    const root = mkdtempSync(join(tmpdir(), 'merge-')); roots.push(root)
    const paths = createPaths(root); ensureDirs(paths)
    const clean = new RunFiles(join(paths.runs, 'clean')); clean.init()
    const source = readFileSync(sourcePath)
    const wb = openWorkbook('source.xlsx', source)
    const sheet = wb.sheets[0]
    writeFileSync(join(clean.dir, 'source-workbook'), source)
    writeFileSync(join(clean.dir, 'source-manifest.json'), JSON.stringify({ file: 'source.xlsx', kind: 'xlsx', headers: { [sheet]: null }, selected: [{ sheet, row: 2, hasImage: true }] }))
    const task = parseTask('name: merge\nsheetMerge: { clean: clean, ozon: "", ali: "" }')
    if (!task.ok) throw new Error(task.errors.join(','))
    const files = new RunFiles(join(paths.runs, 'merge'))
    const result = await runSheetMergeTask(task.task, { files, paths, signal: new AbortController().signal })
    expect(result.status, result.error).toBe('succeeded')
    const out = readFileSync(join(files.dir, 'downloads', String(files.readItems()[0].file)))
    const before = unzipSync(source), after = unzipSync(out)
    for (const name of Object.keys(before)) {
      if ([wb.partOf(sheet), 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', '[Content_Types].xml'].includes(name)) continue
      expect(Buffer.from(after[name]).equals(Buffer.from(before[name])), name).toBe(true)
    }
    expect(openWorkbook('out.xlsx', out).rows(sheet)[1][0]).toBe(wb.rows(sheet)[1][0])
  }, 120000)
})
