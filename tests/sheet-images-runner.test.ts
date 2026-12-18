import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RunFiles } from '../apps/server/src/output'
import { createPaths, ensureDirs, type Paths } from '../apps/server/src/paths'
import { parseTask, type Task } from '../apps/server/src/schema'
import { runSheetImagesTask } from '../apps/server/src/sheet-images-runner'
import { buildXlsxWithImages, TINY_PNG, type FixtureCellImage } from './xlsx-fixture'

let root: string
let paths: Paths

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'webspider-sheet-images-'))
  paths = createPaths(root)
  ensureDirs(paths)
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

let n = 0

/** Writes a workbook into the sheets folder and builds a sheetImages task pointed at it. */
function writeWorkbook(buf: Buffer, file: string): void {
  mkdirSync(paths.sheets, { recursive: true })
  writeFileSync(join(paths.sheets, file), buf)
}

function sheetImagesTask(body: string): Task {
  const text = `
name: sheet-images-test
sheetImages:
${body}
`
  const r = parseTask(text)
  if (!r.ok) throw new Error(r.errors.join('; '))
  return r.task
}

function start(body: string): { resultPromise: ReturnType<typeof runSheetImagesTask>; files: RunFiles; logs: string[] } {
  const dir = `r${++n}`
  const task = sheetImagesTask(body)
  const files = new RunFiles(join(root, 'runs', dir))
  const logs: string[] = []
  const resultPromise = runSheetImagesTask(task, {
    files,
    paths,
    signal: new AbortController().signal,
    onEvent: (e) => {
      if (e.type === 'log') logs.push(`${e.level}: ${e.message}`)
    },
  })
  return { resultPromise, files, logs }
}

const HEADER_ROWS: string[][] = [
  ['\u4ea7\u54c1\u540d\u79f0', '\u552e\u4ef7', '\u4ea7\u54c1\u56fe\u7247'],
  ['\u8d27\u54c1\u7532', '\uffe5 19.90', ''],
  ['\u8d27\u54c1\u4e59', '\uffe5 29.90', ''],
  ['', '\uffe5 39.90', ''], // no name: must be skipped, not counted as a data row with an image
  ['\u8d27\u54c1\u4e19', '\uffe5 49.90', ''], // no picture: must be skipped and counted
]

function img(row: number, ext = 'png', data = TINY_PNG): FixtureCellImage {
  return { row, col: 2, kind: 'float', data, ext }
}

describe('sheetImages: header text columns', () => {
  it('extracts images from an image-only column including otherwise blank rows', async () => {
    const buf = buildXlsxWithImages([{ name: 'S1', rows: [['图片'], [], []] }], 0, [
      { row: 1, col: 0, kind: 'float' }, { row: 2, col: 1, kind: 'float' },
    ])
    writeWorkbook(buf, `image-only-${n}.xlsx`)
    const { resultPromise, files } = start(`
  file: "image-only-${n}.xlsx"
  sheet: S1
  nameColumn: 图片
  costColumn: 图片
  imageColumn: 图片
  imageOnly: true
`)
    expect((await resultPromise).items).toBe(1)
    expect(files.readItems()[0]).toMatchObject({ row: 2, name: '第 2 行', cost: '' })
  })
  it('resolves columns by header text and skips rows with no name or no picture', async () => {
    const buf = buildXlsxWithImages([{ name: 'S1', rows: HEADER_ROWS }], 0, [img(1), img(2)])
    writeWorkbook(buf, `by-header-${n}.xlsx`)
    const { resultPromise, files, logs } = start(`
  file: "by-header-${n}.xlsx"
  sheet: S1
  nameColumn: \u4ea7\u54c1\u540d\u79f0
  costColumn: \u552e\u4ef7
  imageColumn: \u4ea7\u54c1\u56fe\u7247
`)
    const result = await resultPromise
    expect(result.status).toBe('succeeded')
    expect(result.items).toBe(2)
    const items = files.readItems()
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({ sheet: 'S1', row: 2, name: '\u8d27\u54c1\u7532', cost: '\uffe5 19.90', rotation: 0 })
    expect(items[0].rowsFile).toBe(files.itemsPath)
    expect(String(items[0].image)).toMatch(/downloads[\\/]img-0001\.png$/)
    expect(items[1]).toMatchObject({ sheet: 'S1', row: 3, name: '\u8d27\u54c1\u4e59' })
    // The empty-name row is not counted as data at all; the remaining data row with no picture is skipped.
    expect(logs.some((l) => l.includes('1 \u884c\u8df3\u8fc7'))).toBe(true)
  }, 20_000)

  it('keeps the cost column as the original text, not a parsed number', async () => {
    const buf = buildXlsxWithImages([{ name: 'S1', rows: HEADER_ROWS }], 0, [img(1)])
    writeWorkbook(buf, `cost-text-${n}.xlsx`)
    const { resultPromise, files } = start(`
  file: "cost-text-${n}.xlsx"
  sheet: S1
  nameColumn: \u4ea7\u54c1\u540d\u79f0
  costColumn: \u552e\u4ef7
  imageColumn: \u4ea7\u54c1\u56fe\u7247
`)
    await resultPromise
    expect(files.readItems()[0].cost).toBe('\uffe5 19.90')
  }, 20_000)
})

describe('sheetImages: bare column letters', () => {
  it('resolves columns by letter when every one of the three is a letter, treating the whole sheet as data', async () => {
    // No header row at all: row 0 is already data. Image column is C (index 2).
    const rows: string[][] = [
      ['\u8d27\u54c1\u7532', 'A1', ''],
      ['\u8d27\u54c1\u4e59', 'G2', ''],
    ]
    const buf = buildXlsxWithImages([{ name: 'S1', rows }], 0, [img(0), img(1)])
    writeWorkbook(buf, `by-letter-${n}.xlsx`)
    const { resultPromise, files } = start(`
  file: "by-letter-${n}.xlsx"
  sheet: S1
  nameColumn: A
  costColumn: B
  imageColumn: C
`)
    const result = await resultPromise
    expect(result.status).toBe('succeeded')
    const items = files.readItems()
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({ row: 1, name: '\u8d27\u54c1\u7532', cost: 'A1' })
    expect(items[1]).toMatchObject({ row: 2, name: '\u8d27\u54c1\u4e59', cost: 'G2' })
  }, 20_000)
})

describe('sheetImages: "*" across every worksheet', () => {
  it('writes distinct image files across worksheets', async () => {
    const header = ['产品名称', '售价', '产品图片']
    const formula = '=DISPIMG("ID_00000000000000000000000000000000",1)'
    const buf = buildXlsxWithImages([
      { name: 'First', rows: [header, ['甲', '1', '']] },
      { name: 'Second', rows: [header, ['乙', '2', formula]] },
    ], 0, [{ row: 1, col: 2, kind: 'dispimg' }])
    writeWorkbook(buf, `multi-images-${n}.xlsx`)
    const { resultPromise, files } = start(`
  file: "multi-images-${n}.xlsx"
  sheet: "*"
  nameColumn: 产品名称
  costColumn: 售价
  imageColumn: 产品图片
`)
    expect((await resultPromise).status).toBe('succeeded')
    const items = files.readItems()
    expect(items).toHaveLength(2)
    expect(items[0].image).not.toBe(items[1].image)
    expect(String(items[1].image)).toMatch(/img-0002\.png$/)
  })

  it('warns and skips a worksheet missing the columns, but still processes the others', async () => {
    const good: string[][] = [
      ['\u4ea7\u54c1\u540d\u79f0', '\u552e\u4ef7', '\u4ea7\u54c1\u56fe\u7247'],
      ['\u8d27\u54c1\u7532', '\uffe5 10', ''],
    ]
    const bad: string[][] = [['\u6ca1\u6709\u540d\u5b57\u5217', '\u53ea\u6709\u8fd9\u4e00\u5217']]
    const buf = buildXlsxWithImages(
      [
        { name: 'Good', rows: good },
        { name: 'Bad', rows: bad },
      ],
      0,
      [img(1)],
    )
    writeWorkbook(buf, `star-${n}.xlsx`)
    const { resultPromise, files, logs } = start(`
  file: "star-${n}.xlsx"
  sheet: "*"
  nameColumn: \u4ea7\u54c1\u540d\u79f0
  costColumn: \u552e\u4ef7
  imageColumn: \u4ea7\u54c1\u56fe\u7247
`)
    const result = await resultPromise
    expect(result.status).toBe('succeeded')
    const items = files.readItems()
    expect(items).toHaveLength(1)
    expect(items[0].sheet).toBe('Good')
    expect(logs.some((l) => l.includes('Bad') && l.includes('\u8df3\u8fc7'))).toBe(true)
  }, 20_000)

  it('fails with a Chinese error when a named worksheet is missing the columns', async () => {
    const bad: string[][] = [['\u6ca1\u6709\u540d\u5b57\u5217', '\u53ea\u6709\u8fd9\u4e00\u5217']]
    const buf = buildXlsxWithImages([{ name: 'Bad', rows: bad }], 0, [])
    writeWorkbook(buf, `named-missing-${n}.xlsx`)
    const { resultPromise } = start(`
  file: "named-missing-${n}.xlsx"
  sheet: Bad
  nameColumn: \u4ea7\u54c1\u540d\u79f0
  costColumn: \u552e\u4ef7
  imageColumn: \u4ea7\u54c1\u56fe\u7247
`)
    const result = await resultPromise
    expect(result.status).toBe('failed')
    expect(result.error).toBeTruthy()
  }, 20_000)
})

describe('sheetImages: maxRows', () => {
  it('stops after maxRows data rows, counted across worksheets', async () => {
    const rows: string[][] = [
      ['\u4ea7\u54c1\u540d\u79f0', '\u552e\u4ef7', '\u4ea7\u54c1\u56fe\u7247'],
      ['\u8d27\u54c1\u7532', '10', ''],
      ['\u8d27\u54c1\u4e59', '20', ''],
      ['\u8d27\u54c1\u4e19', '30', ''],
    ]
    const buf = buildXlsxWithImages([{ name: 'S1', rows }], 0, [img(1), img(2), img(3)])
    writeWorkbook(buf, `maxrows-${n}.xlsx`)
    const { resultPromise, files } = start(`
  file: "maxrows-${n}.xlsx"
  sheet: S1
  nameColumn: \u4ea7\u54c1\u540d\u79f0
  costColumn: \u552e\u4ef7
  imageColumn: \u4ea7\u54c1\u56fe\u7247
  maxRows: 2
`)
    const result = await resultPromise
    expect(result.status).toBe('succeeded')
    expect(files.readItems()).toHaveLength(2)
  }, 20_000)
})

describe('sheetImages: DISPIMG cell pictures', () => {
  it('resolves a cell image written as =DISPIMG(...) via cellimages.xml', async () => {
    const rows: string[][] = [
      ['\u4ea7\u54c1\u540d\u79f0', '\u552e\u4ef7', '\u4ea7\u54c1\u56fe\u7247'],
      ['\u8d27\u54c1\u7532', '10', ''],
    ]
    const dispimg: FixtureCellImage = { row: 1, col: 2, kind: 'dispimg', data: TINY_PNG, ext: 'png' }
    const buf = buildXlsxWithImages([{ name: 'S1', rows }], 0, [dispimg])
    writeWorkbook(buf, `dispimg-${n}.xlsx`)
    const { resultPromise, files } = start(`
  file: "dispimg-${n}.xlsx"
  sheet: S1
  nameColumn: \u4ea7\u54c1\u540d\u79f0
  costColumn: \u552e\u4ef7
  imageColumn: \u4ea7\u54c1\u56fe\u7247
`)
    const result = await resultPromise
    expect(result.status).toBe('succeeded')
    expect(files.readItems()).toHaveLength(1)
  }, 20_000)
})
