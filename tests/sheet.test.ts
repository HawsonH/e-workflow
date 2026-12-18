import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, type App } from '../apps/server/src/server'
import { parseTask, type SheetSpec } from '../apps/server/src/schema'
import { extractTerms } from '../apps/server/src/sheet-runner'
import { assertWorkbookSize, MAX_XLSX_BYTES, readWorkbook, XlsxError } from '../apps/server/src/xlsx'
import { startFixture, type Fixture } from './fixture-server'
import { buildXlsx, TERMS_HEADER, TERMS_ROWS } from './xlsx-fixture'

const spec = (extra: Partial<SheetSpec> = {}): SheetSpec => ({
  file: 'a.xlsx',
  sheet: 'x',
  columns: ['核心俄语热搜词', '长尾俄语搜索词'],
  where: { 优先级: ['S'], 风险级: ['中', '低'] },
  separator: '；',
  dedupe: true,
  ...extra,
})

describe('xlsx reader', () => {
  const book = (deflate: boolean) => buildXlsx([{ name: '词表', rows: TERMS_ROWS }, { name: '空表', rows: [] }, { name: 'A&B <1>', rows: [['x', '', 'z']] }], { deflate })

  it('reads sheet names and cells, stored or deflated', () => {
    for (const deflate of [true, false]) {
      const wb = readWorkbook(book(deflate))
      expect(wb.sheets).toEqual(['词表', '空表', 'A&B <1>'])
      const rows = wb.rows('词表')
      expect(rows[2]).toEqual(TERMS_HEADER)
      expect(rows[3][2]).toBe('кроссовки мужские；кроссовки для бега;беговые кроссовки')
      expect(wb.rows('A&B <1>')).toEqual([['x', '', 'z']])
      expect(wb.rows('空表')).toEqual([])
    }
  })

  it('names the available sheets when one is missing', () => {
    expect(() => readWorkbook(book(true)).rows('不存在')).toThrow(/没有名为“不存在”的分表（有：词表、空表、A&B <1>）/)
  })

  it('refuses files that are not a readable workbook', () => {
    expect(() => readWorkbook(Buffer.from('hello world, definitely not a zip file'))).toThrow(XlsxError)
    expect(() => readWorkbook(Buffer.from('PK\x03\x04 broken'.padEnd(40, 'x')))).toThrow(/损坏/)
    expect(MAX_XLSX_BYTES).toBe(1024 * 1024 * 1024)
    expect(() => assertWorkbookSize(MAX_XLSX_BYTES + 1)).toThrow(/太大/)
    const noBook = buildXlsx([{ name: 'a', rows: [] }]).toString('latin1').replaceAll('xl/workbook.xml', 'xl/workbook.xmx')
    expect(() => readWorkbook(Buffer.from(noBook, 'latin1'))).toThrow(/缺少 xl\/workbook.xml/)
  })
})

describe('picking terms from rows', () => {
  it('keeps priority S with risk 中 or 低, splits on ； and ;, trims and removes repeats', () => {
    const r = extractTerms(TERMS_ROWS, spec())
    // Rows 1, 2, 5 (a repeat), 6 ("s" and " 中 "), 8 match; 3 (高), 4 (A), 7 (极高) do not. The blank row is skipped.
    expect(r.matched).toBe(5)
    expect(r.headerRow).toBe(3)
    expect(r.terms).toEqual([
      'кроссовки',
      'кроссовки мужские',
      'кроссовки для бега',
      'беговые кроссовки',
      'палатка',
      'палатка туристическая',
      'палатка 4 местная',
      'рюкзак',
      'самокат',
      'самокат детский',
    ])
  })

  it('keeps repeats when dedupe is off, and honours another separator', () => {
    const r = extractTerms(TERMS_ROWS, spec({ dedupe: false }))
    expect(r.terms.filter((t) => t.toLowerCase() === 'кроссовки')).toHaveLength(2)
    const rows = [['w'], ['a|b||c']]
    expect(extractTerms(rows, spec({ columns: ['w'], where: {}, separator: '|' })).terms).toEqual(['a', 'b', 'c'])
  })

  it('accepts several values in one text, and none means every row', () => {
    expect(extractTerms(TERMS_ROWS, spec({ where: { 优先级: ['S'], 风险级: ['中，低、高'] } })).matched).toBe(6)
    expect(extractTerms(TERMS_ROWS, spec({ where: {} })).matched).toBe(8)
  })

  it('finds the header even with spaces in it, and reports what is missing otherwise', () => {
    const rows = [['', '核心 俄语热搜词', '优先\n级'], ['', 'a', 'S']]
    expect(extractTerms(rows, spec({ columns: ['核心俄语热搜词'], where: { 优先级: ['S'] } })).terms).toEqual(['a'])
    expect(() => extractTerms(TERMS_ROWS, spec({ columns: ['核心俄语热搜词', '不存在的列'] }), '词表')).toThrow(
      /分表“词表”里找不到表头行：缺少列 “不存在的列”（最接近的一行有：序号、核心俄语热搜词/,
    )
    expect(() => extractTerms([[], ['随便']], spec(), '空')).toThrow(/没有任何匹配的列名/)
  })
})

describe('sheet task file', () => {
  const base = `
name: terms
inputs:
  book: { default: a.xlsx, pick: workbook }
  tab: { pick: worksheet, of: book }
sheet:
  file: "\${input.book}"
  sheet: "\${input.tab}"
  columns: [核心俄语热搜词, 长尾俄语搜索词]
  where: { 优先级: S, 风险级: [中, 低] }
`
  it('parses without a start page, with defaults and inputs', () => {
    const r = parseTask(base)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.task.sheet).toMatchObject({ separator: '；', dedupe: true, where: { 优先级: ['S'], 风险级: ['中', '低'] } })
    expect(r.task.inputs.tab).toEqual({ pick: 'worksheet', of: 'book' })
  })

  it('refuses mixing with page steps, unknown inputs and bad pickers', () => {
    const bad = (text: string) => {
      const r = parseTask(text)
      return r.ok ? '' : r.errors.join('\n')
    }
    expect(bad(base + 'start: https://example.com\n')).toMatch(/not a web page: remove start/)
    expect(bad(base.replace('"${input.tab}"', '"${input.nope}"'))).toMatch(/unknown input "nope"/)
    expect(bad(base.replace('of: book', 'of: tab'))).toMatch(/must be an input with pick: workbook/)
    expect(bad(base.replace(', pick: workbook', ''))).toMatch(/must be an input with pick: workbook/)
    expect(bad(base.replace('pick: worksheet, of: book', 'of: book'))).toMatch(/"of" only goes with pick: worksheet/)
    expect(bad(base.replace('columns: [核心俄语热搜词, 长尾俄语搜索词]', 'columns: []'))).toMatch(/columns/)
  })
})

/* ---------- through the api ---------- */

const FORM = (url: string) => `
name: form
inputs:
  text: { default: hello }
start: ${url}/form
limits: { delay: [0, 0], retries: 0, timeout: 8000 }
steps:
  - fill: { selector: "#q", value: "\${input.text}" }
  - click: "#go"
collect:
  list: "#out"
  fields:
    out: { attr: text }
`
const TERMS = `
name: terms
inputs:
  book: { default: 词表.xlsx, pick: workbook, label: 表格 }
  tab: { pick: worksheet, of: book, label: 分表 }
sheet:
  file: "\${input.book}"
  sheet: "\${input.tab}"
  columns: [核心俄语热搜词, 长尾俄语搜索词]
  where: { 优先级: S, 风险级: [中, 低] }
`

let fixture: Fixture
let app: App
let root: string
let base: string

async function api(path: string, init: RequestInit = {}) {
  const res = await fetch(base + path, { ...init, headers: { 'content-type': 'application/json', ...(init.headers as Record<string, string>) } })
  const text = await res.text()
  let json: any
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: res.status, json, text }
}
const upload = (file: string, data: Buffer) =>
  api(`/api/sheets/${encodeURIComponent(file)}`, { method: 'PUT', body: new Uint8Array(data), headers: { 'content-type': 'application/octet-stream' } })
const startRun = (body: unknown) => api('/api/runs', { method: 'POST', body: JSON.stringify(body) })

async function settled(path: string, done: (r: any) => boolean, ms = 60_000) {
  const end = Date.now() + ms
  for (;;) {
    const r = (await api(path)).json
    if (done(r)) return r
    if (Date.now() > end) throw new Error(`${path} did not finish`)
    await new Promise((res) => setTimeout(res, 150))
  }
}
const finishedRun = (id: string) => settled(`/api/runs/${id}`, (r) => r.status !== 'queued' && r.status !== 'running')
const finishedFlow = (id: string) => settled(`/api/workflow-runs/${id}`, (r) => r.status !== 'running')
const itemsOf = async (id: string) => (await api(`/api/runs/${id}/items`)).json.items as Record<string, unknown>[]

const EXPECTED = 'кроссовки；кроссовки мужские；кроссовки для бега；беговые кроссовки；палатка；палатка туристическая；палатка 4 местная；рюкзак；самокат；самокат детский'

beforeAll(async () => {
  fixture = await startFixture()
  root = mkdtempSync(join(tmpdir(), 'webspider-sheet-'))
  mkdirSync(join(root, 'tasks'), { recursive: true })
  mkdirSync(join(root, 'sheets'), { recursive: true })
  writeFileSync(join(root, 'tasks', 'terms.yaml'), TERMS)
  writeFileSync(join(root, 'tasks', 'form.yaml'), FORM(fixture.url))
  writeFileSync(
    join(root, 'sheets', '词表.xlsx'),
    buildXlsx([
      { name: '说明', rows: [['这里没有词']] },
      { name: '主表', rows: TERMS_ROWS },
      { name: '另一张', rows: [TERMS_HEADER, ['1', 'a', 'b；c', 'S', '低'], ['2', 'd', 'e', 'S', '高']] },
    ]),
  )
  app = await createApp(root, { concurrency: 2 })
  await app.app.listen({ host: '127.0.0.1', port: 0 })
  base = `http://127.0.0.1:${(app.app.server.address() as { port: number }).port}`
})

afterAll(async () => {
  await app?.close()
  await fixture?.close()
  rmSync(root, { recursive: true, force: true })
})

describe('spreadsheet files api', () => {
  it('lists every deduplicated keyword from the selected columns', async () => {
    const res = await api('/api/sheets/terms', { method: 'POST', body: JSON.stringify({ file: '词表.xlsx', sheet: '另一张', columns: ['核心俄语热搜词', '长尾俄语搜索词'] }) })
    expect(res.status).toBe(200)
    expect(res.json.terms).toEqual(['a', 'b', 'c', 'd', 'e'])
  })
  it('lists files and the worksheets of one', async () => {
    expect((await api('/api/sheets')).json.map((s: { file: string }) => s.file)).toEqual(['词表.xlsx'])
    expect((await api(`/api/sheets/${encodeURIComponent('词表.xlsx')}/worksheets`)).json.worksheets).toEqual(['说明', '主表', '另一张'])
  })

  it('uploads a workbook, replaces it, and refuses what is not one', async () => {
    const ok = await upload('新 表(1).xlsx', buildXlsx([{ name: 'S1', rows: [['a']] }]))
    expect(ok.status).toBe(201)
    expect(ok.json.worksheets).toEqual(['S1'])
    expect((await upload('新 表(1).xlsx', buildXlsx([{ name: 'S2', rows: [['a']] }]))).json.worksheets).toEqual(['S2'])

    const junk = await upload('junk.xlsx', Buffer.from('not a workbook at all, just text'))
    expect(junk.status).toBe(422)
    expect((await api('/api/sheets')).json.map((s: { file: string }) => s.file)).not.toContain('junk.xlsx')

    expect((await upload('notes.txt', buildXlsx([{ name: 'a', rows: [] }]))).status).toBe(400)
    expect((await upload('~$lock.xlsx', buildXlsx([{ name: 'a', rows: [] }]))).status).toBe(400)
    expect((await api('/api/sheets/%2e%2e%2fpackage.xlsx/worksheets')).status).toBe(400)
    expect((await api('/api/sheets/none.xlsx/worksheets')).status).toBe(404)

    expect((await api(`/api/sheets/${encodeURIComponent('新 表(1).xlsx')}`, { method: 'DELETE' })).status).toBe(204)
    expect((await api(`/api/sheets/${encodeURIComponent('新 表(1).xlsx')}`, { method: 'DELETE' })).status).toBe(404)
  })

  it('reports a sheet task as kind "sheet", with its pickers and output fields', async () => {
    // Fastify's own body limit is 1,000,000 bytes; the upload route must accept a real-sized workbook.
    const rows = Array.from({ length: 30_000 }, (_, i) => [String(i), `слово номер ${i} ${'x'.repeat(30)}`, `хвост ${i}；ещё ${i}`, 'S', '低'])
    const big = buildXlsx([{ name: '大表', rows: [TERMS_HEADER, ...rows] }], { deflate: false })
    expect(big.length).toBeGreaterThan(1_000_000)
    const res = await upload('big.xlsx', big)
    expect(res.status).toBe(201)
    expect(res.json.worksheets).toEqual(['大表'])
    expect((await api('/api/sheets/big.xlsx', { method: 'DELETE' })).status).toBe(204)
  })

  it('says kind "sheet" when validating a sheet task text', async () => {
    const ok = await api('/api/validate', { method: 'POST', body: JSON.stringify({ content: TERMS }) })
    expect(ok.json).toMatchObject({ valid: true, kind: 'sheet' })
    expect(ok.json.inputs.map((i: { name: string; pick?: string }) => [i.name, i.pick])).toEqual([
      ['book', 'workbook'],
      ['tab', 'worksheet'],
    ])
  })

  it('reports a sheet task as kind "sheet", with its pickers and output fields', async () => {
    const list = (await api('/api/tasks')).json as { file: string; kind: string; outputs: string[]; inputs: unknown[] }[]
    const t = list.find((x) => x.file === 'terms.yaml')!
    expect(t.kind).toBe('sheet')
    expect(t.outputs).toEqual(['terms', 'count', 'rows'])
    expect(t.inputs).toEqual([
      { name: 'book', label: '表格', description: null, default: '词表.xlsx', required: false, pick: 'workbook' },
      { name: 'tab', label: '分表', description: null, default: null, required: true, pick: 'worksheet', of: 'book' },
    ])
    expect(list.find((x) => x.file === 'form.yaml')!.kind).toBe('browser')
  })
})

describe('running a sheet task', () => {
  it('passes only selected keywords and rejects selections not in the current sheet', async () => {
    const content = TERMS.replace('name: terms', 'name: selected').replace('sheet:', 'sheet:\n  selectedTerms: "${input.selected}"').replace('inputs:', 'inputs:\n  selected: { default: all }')
    writeFileSync(join(root, 'tasks', 'selected.yaml'), content)
    const run = async (selected: string) => finishedRun((await startRun({ file: 'selected.yaml', inputs: { tab: '另一张', selected } })).json.id)
    const chosen = await run(JSON.stringify(['c', 'a']))
    expect(chosen.status).toBe('succeeded')
    expect((await itemsOf(chosen.id))[0]).toMatchObject({ terms: 'a；c', count: 2 })
    expect((await run('all')).status).toBe('succeeded')
    expect((await run('[]')).error).toContain('至少选择一个关键词')
    expect((await run('["不存在"]')).error).toContain('不在当前表格列中')
  })
  it('writes one item holding the ；-joined terms, without a browser', async () => {
    const missing = await startRun({ file: 'terms.yaml' })
    expect(missing.status).toBe(422)
    expect(missing.json.error).toMatch(/input "tab" needs a value/)

    const run = await finishedRun((await startRun({ file: 'terms.yaml', inputs: { tab: '主表' } })).json.id)
    expect(run.status).toBe('succeeded')
    expect(run).toMatchObject({ items: 1, errors: 0 })
    expect(await itemsOf(run.id)).toEqual([{ terms: EXPECTED, count: 10, rows: 5 }])
    expect((await api(`/api/runs/${run.id}/logs`)).json.map((l: { message: string }) => l.message)).toEqual(
      expect.arrayContaining(['run started (spreadsheet)', expect.stringContaining('5 行符合条件，得到 10 个检索词')]),
    )
  })

  it('picks another worksheet by input and offers the CSV download', async () => {
    const run = await finishedRun((await startRun({ file: 'terms.yaml', inputs: { tab: '另一张' } })).json.id)
    expect((await itemsOf(run.id))[0]).toMatchObject({ terms: 'a；b；c', count: 3, rows: 1 })
    const csv = await api(`/api/runs/${run.id}/download?format=csv`)
    expect(csv.status).toBe(200)
    expect(csv.text).toContain('a；b；c')
  })

  it('fails with the reason when the worksheet, the file or a column is wrong', async () => {
    const run = async (inputs: Record<string, string>) => finishedRun((await startRun({ file: 'terms.yaml', inputs })).json.id)
    const tab = await run({ tab: '没有这张' })
    expect(tab.status).toBe('failed')
    expect(tab.error).toMatch(/没有名为“没有这张”的分表（有：说明、主表、另一张）/)
    const file = await run({ tab: '主表', book: '没有.xlsx' })
    expect(file.status).toBe('failed')
    expect(file.error).toMatch(/找不到表格文件：没有.xlsx/)
    const col = await run({ tab: '说明' })
    expect(col.status).toBe('failed')
    expect(col.error).toMatch(/找不到表头行：缺少列/)
    const traversal = await run({ tab: '主表', book: '../x.xlsx' })
    expect(traversal.status).toBe('failed')
    expect(traversal.error).toMatch(/invalid name/)
  })

  it('succeeds with no item when nothing matches', async () => {
    writeFileSync(join(root, 'tasks', 'none.yaml'), TERMS.replace('where: { 优先级: S, 风险级: [中, 低] }', 'where: { 优先级: Z }').replace('name: terms', 'name: none'))
    const run = await finishedRun((await startRun({ file: 'none.yaml', inputs: { tab: '主表' } })).json.id)
    expect(run).toMatchObject({ status: 'succeeded', items: 0 })
  })
})

describe('a sheet node feeding the next node', () => {
  const put = (file: string, workflow: unknown) => api(`/api/workflows/${file}`, { method: 'PUT', body: JSON.stringify({ workflow }) })
  const flow = (inputs: Record<string, string>) => ({
    name: 'terms-flow',
    inputs: { tab: { default: '主表' } },
    nodes: [
      { id: 'terms', task: 'terms.yaml', inputs, x: 0, y: 0 },
      { id: 'type', task: 'form.yaml', inputs: { text: '{{terms.first.terms}}' }, x: 300, y: 0 },
    ],
    edges: [{ from: 'terms', to: 'type' }],
  })
  const byId = (run: { nodes: { id: string }[] }) => Object.fromEntries(run.nodes.map((n) => [n.id, n])) as Record<string, any>

  it('hands the term list to the next node as text', async () => {
    expect((await put('terms-flow.json', flow({ tab: '{{input.tab}}' }))).status).toBe(200)
    const res = await api('/api/workflow-runs', { method: 'POST', body: JSON.stringify({ file: 'terms-flow.json' }) })
    expect(res.status).toBe(202)
    const run = await finishedFlow(res.json.id)
    expect(run.status).toBe('succeeded')
    const n = byId(run)
    expect(n.terms.output).toMatchObject({ count: 1, fields: ['terms', 'count', 'rows'] })
    expect(n.terms.output.rows[0].terms).toBe(EXPECTED)
    expect(n.type.inputs.text).toBe(EXPECTED)
    expect((await itemsOf(n.type.run_id))[0].out).toBe(`got:${EXPECTED}`)
  })

  it('lets the workflow input choose the worksheet', async () => {
    const res = await api('/api/workflow-runs', { method: 'POST', body: JSON.stringify({ file: 'terms-flow.json', inputs: { tab: '另一张' } }) })
    const n = byId(await finishedFlow(res.json.id))
    expect(n.terms.output.rows[0].terms).toBe('a；b；c')
    expect(n.type.inputs.text).toBe('a；b；c')
  })

  it('fails the next node with a reason when no term matched', async () => {
    await put('none-flow.json', {
      name: 'none-flow',
      nodes: [
        { id: 'terms', task: 'none.yaml', inputs: { tab: '主表' }, x: 0, y: 0 },
        { id: 'type', task: 'form.yaml', inputs: { text: '{{terms.first.terms}}' }, x: 300, y: 0 },
      ],
      edges: [{ from: 'terms', to: 'type' }],
    })
    const run = await finishedFlow((await api('/api/workflow-runs', { method: 'POST', body: JSON.stringify({ file: 'none-flow.json' }) })).json.id)
    expect(run.status).toBe('failed')
    expect(byId(run).type.error).toMatch(/produced no items/)
  })
})
