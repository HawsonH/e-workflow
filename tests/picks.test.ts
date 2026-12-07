import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MAX_INPUT_LENGTH } from '../apps/server/src/bindings'
import { describeInputs } from '../apps/server/src/inputs'
import { parseTask } from '../apps/server/src/schema'
import { createApp, type App } from '../apps/server/src/server'
import { describeColumns, detectHeader, previewTerms } from '../apps/server/src/sheet-info'
import { extractTerms, resolveSheetSpec } from '../apps/server/src/sheet-runner'
import { SheetError } from '../apps/server/src/sheet-runner'
import { startFixture, type Fixture } from './fixture-server'
import { buildXlsx, TERMS_HEADER, TERMS_ROWS } from './xlsx-fixture'

const errorsOf = (yaml: string) => {
  const r = parseTask(yaml)
  return r.ok ? [] : r.errors.join('\n')
}

const TASK_HEAD = 'name: t\nstart: http://x.test\n'

describe('pick: declaration', () => {
  it('accepts the chains the console knows how to fill', () => {
    const yaml = `${TASK_HEAD}inputs:
  book: { pick: workbook }
  tab: { pick: worksheet, of: book }
  cols: { pick: columns, of: tab }
  flt: { pick: filters, of: tab, default: "{}" }
  shop: { pick: shop }
  wh: { pick: warehouse, of: shop, default: 不选择仓库 }
`
    const r = parseTask(yaml)
    if (!r.ok) throw new Error(r.errors.join('; '))
    expect(describeInputs(r.task.inputs)).toEqual([
      { name: 'book', label: null, description: null, default: null, required: true, pick: 'workbook' },
      { name: 'tab', label: null, description: null, default: null, required: true, pick: 'worksheet', of: 'book' },
      { name: 'cols', label: null, description: null, default: null, required: true, pick: 'columns', of: 'tab' },
      { name: 'flt', label: null, description: null, default: '{}', required: false, pick: 'filters', of: 'tab' },
      { name: 'shop', label: null, description: null, default: null, required: true, pick: 'shop' },
      { name: 'wh', label: null, description: null, default: '不选择仓库', required: false, pick: 'warehouse', of: 'shop' },
    ])
  })

  it('refuses a pick whose "of" is missing or the wrong kind', () => {
    expect(errorsOf(`${TASK_HEAD}inputs:\n  cols: { pick: columns }\n`)).toContain('pick: columns needs "of", the input with pick: worksheet')
    expect(errorsOf(`${TASK_HEAD}inputs:\n  wh: { pick: warehouse }\n`)).toContain('pick: warehouse needs "of", the input with pick: shop')
    expect(errorsOf(`${TASK_HEAD}inputs:\n  book: { pick: workbook }\n  cols: { pick: columns, of: book }\n`)).toContain('"book" must be an input with pick: worksheet')
    expect(errorsOf(`${TASK_HEAD}inputs:\n  s: { pick: shop }\n  tab: { pick: worksheet, of: s }\n`)).toContain('"s" must be an input with pick: workbook')
    expect(errorsOf(`${TASK_HEAD}inputs:\n  s: { pick: shop }\n  wh: { pick: warehouse, of: nope }\n`)).toContain('"nope" must be an input with pick: shop')
  })

  it('refuses "of" on a pick that reads from nothing', () => {
    const e = errorsOf(`${TASK_HEAD}inputs:\n  a: { pick: workbook }\n  b: { pick: shop, of: a }\n`)
    expect(e).toContain('"of" only goes with pick: worksheet, columns, column, filters or warehouse')
    expect(errorsOf(`${TASK_HEAD}inputs:\n  a: { pick: workbook }\n  b: { of: a }\n`)).toContain('"of" only goes with pick')
  })

  it('refuses a pick the console does not have', () => {
    expect(errorsOf(`${TASK_HEAD}inputs:\n  a: { pick: colour }\n`)).not.toBe('')
  })
})

/* ---------- column and filter text ---------- */

const raw = (extra: Record<string, unknown>) => ({ file: 'a.xlsx', sheet: 'x', columns: ['核心俄语热搜词'], where: {}, separator: '；', dedupe: true, ...extra }) as Parameters<typeof resolveSheetSpec>[0]

describe('resolveSheetSpec', () => {
  it('spreads a JSON list of columns, drops repeats and blanks', () => {
    const s = resolveSheetSpec(raw({ columns: ['["核心俄语热搜词","长尾俄语搜索词","核心俄语热搜词",""]'] }))
    expect(s.columns).toEqual(['核心俄语热搜词', '长尾俄语搜索词'])
  })

  it('keeps a plain name, and a header that really is written in brackets', () => {
    expect(resolveSheetSpec(raw({ columns: ['核心俄语热搜词'] })).columns).toEqual(['核心俄语热搜词'])
    expect(resolveSheetSpec(raw({ columns: ['[备注]'] })).columns).toEqual(['[备注]'])
  })

  it('refuses no columns, and too many', () => {
    expect(() => resolveSheetSpec(raw({ columns: ['[]'] }))).toThrow(SheetError)
    expect(() => resolveSheetSpec(raw({ columns: ['[]'] }))).toThrow('没有选择取词的列')
    const many = JSON.stringify(Array.from({ length: 11 }, (_, i) => `c${i}`))
    expect(() => resolveSheetSpec(raw({ columns: [many] }))).toThrow('最多选 10 个')
  })

  it('reads a filters text as a JSON object and matches the values whole', () => {
    const s = resolveSheetSpec(raw({ where: '{"优先级":["S"],"风险级":["中","低"],"标签":"x"}' }))
    expect(s.where).toEqual({ 优先级: ['S'], 风险级: ['中', '低'], 标签: ['x'] })
    expect(s.exact).toBe(true)
    expect(resolveSheetSpec(raw({ where: '{}' })).where).toEqual({})
  })

  it('leaves an inline where as it was written', () => {
    const s = resolveSheetSpec(raw({ where: { 优先级: ['S'] } }))
    expect(s.where).toEqual({ 优先级: ['S'] })
    expect(s.exact).toBeUndefined()
  })

  it('explains a filters text it cannot read, in Chinese', () => {
    expect(() => resolveSheetSpec(raw({ where: '{坏的' }))).toThrow('筛选条件不是有效的 JSON')
    expect(() => resolveSheetSpec(raw({ where: '["S"]' }))).toThrow('应该是 {"列名": ["值", ...]} 这样的对象')
    expect(() => resolveSheetSpec(raw({ where: '{"优先级":[1]}' }))).toThrow('筛选“优先级”的值应该是文本或文本列表')
    const wide = JSON.stringify({ 优先级: Array.from({ length: 51 }, (_, i) => String(i)) })
    expect(() => resolveSheetSpec(raw({ where: wide }))).toThrow('最多 50 个值')
  })

  it('gives the same terms as the inline form for the same choice', () => {
    const inline = extractTerms(TERMS_ROWS, resolveSheetSpec(raw({ columns: ['核心俄语热搜词', '长尾俄语搜索词'], where: { 优先级: ['S'], 风险级: ['中', '低'] } })), 's')
    const picked = extractTerms(
      TERMS_ROWS,
      resolveSheetSpec(raw({ columns: ['["核心俄语热搜词","长尾俄语搜索词"]'], where: '{"优先级":["S"],"风险级":["中","低"]}' })),
      's',
    )
    expect(picked.terms).toEqual(inline.terms)
    expect(picked.matched).toBe(inline.matched)
  })

  it('does not split a picked value on commas, because it is one whole value', () => {
    const rows = [['名称', '类型'], ['a', '圆，方'], ['b', '圆'], ['c', '方']]
    const picked = extractTerms(rows, resolveSheetSpec(raw({ columns: ['名称'], where: '{"类型":["圆，方"]}' })), 's')
    expect(picked.terms).toEqual(['a'])
    // The older inline form reads the same text as the list 圆 and 方, so it keeps the rows that hold one of them.
    const inline = extractTerms(rows, resolveSheetSpec(raw({ columns: ['名称'], where: { 类型: ['圆，方'] } })), 's')
    expect(inline.terms).toEqual(['b', 'c'])
  })
})

/* ---------- what the console lists ---------- */

describe('describeColumns', () => {
  it('finds the header below title lines and counts the values', () => {
    expect(detectHeader(TERMS_ROWS)).toBe(2)
    const d = describeColumns(TERMS_ROWS)
    expect(d.headerRow).toBe(3)
    expect(d.columns.map((c) => c.name)).toEqual(TERMS_HEADER)
    const priority = d.columns.find((c) => c.name === '优先级')
    // "s" and "S" are one value (7 rows); the most frequent comes first.
    expect(priority?.values).toEqual([
      { value: 'S', count: 7 },
      { value: 'A', count: 1 },
    ])
    expect(priority?.filled).toBe(8)
    expect(priority?.distinct).toBe(2)
    // The surrounding spaces of " 中 " do not make a separate value.
    expect(d.columns.find((c) => c.name === '风险级')?.values?.map((v) => v.value)).toEqual(['低', '中', '高', '极高'])
  })

  it('offers no values for free text or for a column of word lists', () => {
    const d = describeColumns(TERMS_ROWS)
    // Values holding a list separator are lists of words, not something to tick.
    expect(d.columns.find((c) => c.name === '长尾俄语搜索词')?.values).toBeNull()
    const many = describeColumns([['词'], ...Array.from({ length: 31 }, (_, i) => [`w${i}`])])
    expect(many.columns[0]).toMatchObject({ name: '词', distinct: 31, values: null })
    const thirty = describeColumns([['词'], ...Array.from({ length: 30 }, (_, i) => [`w${i}`])])
    expect(thirty.columns[0].values).toHaveLength(30)
  })

  it('lists a repeated header once and skips an empty one', () => {
    const d = describeColumns([['词', '', '词', '类'], ['a', 'x', 'b', 'u']])
    expect(d.columns.map((c) => c.name)).toEqual(['词', '类'])
  })

  it('returns nothing for an empty sheet', () => {
    expect(describeColumns([])).toEqual({ headerRow: null, columns: [] })
    expect(describeColumns([[], ['', ' ']])).toEqual({ headerRow: null, columns: [] })
  })
})

describe('previewTerms', () => {
  it('counts what a run would find', () => {
    const columns = ['核心俄语热搜词', '长尾俄语搜索词']
    const where = { 优先级: ['S'], 风险级: ['中', '低'] }
    const p = previewTerms(TERMS_ROWS, 's', columns, where)
    const run = extractTerms(TERMS_ROWS, resolveSheetSpec(raw({ columns: [JSON.stringify(columns)], where: JSON.stringify(where) })), 's')
    expect(p.rows).toBe(run.matched)
    expect(p.terms).toBe(run.terms.length)
    expect(p.chars).toBe(run.terms.join('；').length)
    expect(p.limit).toBe(MAX_INPUT_LENGTH)
    expect(p.sample).toEqual(run.terms.slice(0, 8))
  })

  it('reports a list that is longer than a node input may be', () => {
    const rows = [['词', '级'], ...Array.from({ length: 700 }, (_, i) => [`слово номер ${i}`, 'S'])]
    const p = previewTerms(rows, 's', ['词'], {})
    expect(p.terms).toBe(700)
    expect(p.chars).toBeGreaterThan(p.limit)
    expect(previewTerms(rows, 's', ['词'], { 级: ['Z'] })).toMatchObject({ rows: 0, terms: 0, chars: 0 })
  })
})

/* ---------- api ---------- */

let fixture: Fixture
let app: App
let root: string
let base: string
const prev = process.env.WEBSPIDER_ERP_API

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
const post = (path: string, body: unknown) => api(path, { method: 'POST', body: JSON.stringify(body) })
const put = (file: string, data: Buffer) =>
  api(`/api/sheets/${encodeURIComponent(file)}`, { method: 'PUT', body: new Uint8Array(data), headers: { 'content-type': 'application/octet-stream' } })

const stateWith = (token: string) =>
  JSON.stringify({ origins: [{ origin: 'https://ozon.maozierp.com', localStorage: [{ name: 'maozierp-core-access', value: JSON.stringify({ accessToken: token }) }] }] })

beforeAll(async () => {
  fixture = await startFixture()
  root = mkdtempSync(join(tmpdir(), 'webspider-picks-'))
  mkdirSync(join(root, 'tasks'), { recursive: true })
  mkdirSync(join(root, 'sheets'), { recursive: true })
  copyFileSync(join(import.meta.dirname, '..', 'tasks', 'sheet-terms.yaml'), join(root, 'tasks', 'sheet-terms.yaml'))
  writeFileSync(
    join(root, 'sheets', '词表.xlsx'),
    buildXlsx([
      { name: '说明', rows: [['这里没有词']] },
      { name: '主表', rows: TERMS_ROWS },
    ]),
  )
  process.env.WEBSPIDER_ERP_API = fixture.url
  app = await createApp(root, { concurrency: 2 })
  await app.app.listen({ host: '127.0.0.1', port: 0 })
  base = `http://127.0.0.1:${(app.app.server.address() as { port: number }).port}`
})

afterAll(async () => {
  await app?.close()
  await fixture?.close()
  if (prev === undefined) delete process.env.WEBSPIDER_ERP_API
  else process.env.WEBSPIDER_ERP_API = prev
  rmSync(root, { recursive: true, force: true })
})

const file = encodeURIComponent('词表.xlsx')

describe('GET /api/sheets/:file/columns', () => {
  it('lists the columns of a worksheet with their values', async () => {
    const r = await api(`/api/sheets/${file}/columns?sheet=${encodeURIComponent('主表')}`)
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ file: '词表.xlsx', sheet: '主表', headerRow: 3 })
    expect(r.json.columns.map((c: { name: string }) => c.name)).toEqual(TERMS_HEADER)
    expect(r.json.columns.find((c: { name: string }) => c.name === '优先级').values[0]).toEqual({ value: 'S', count: 7 })
  })

  it('answers a sheet with nothing in it with an empty list', async () => {
    const r = await api(`/api/sheets/${file}/columns?sheet=${encodeURIComponent('说明')}`)
    expect(r.status).toBe(200)
    expect(r.json.columns.map((c: { name: string }) => c.name)).toEqual(['这里没有词'])
  })

  it('refuses a missing sheet name, an unknown file and an unknown worksheet', async () => {
    expect((await api(`/api/sheets/${file}/columns`)).status).toBe(400)
    expect((await api(`/api/sheets/${encodeURIComponent('none.xlsx')}/columns?sheet=a`)).status).toBe(404)
    const gone = await api(`/api/sheets/${file}/columns?sheet=${encodeURIComponent('没有这张')}`)
    expect(gone.status).toBe(422)
    expect(gone.json.error).toContain('没有这张')
    expect((await api('/api/sheets/%2e%2e%2fpackage.xlsx/columns?sheet=a')).status).toBe(400)
  })
})

describe('POST /api/sheets/preview', () => {
  const body = (extra: Record<string, unknown> = {}) => ({
    file: '词表.xlsx',
    sheet: '主表',
    columns: ['核心俄语热搜词', '长尾俄语搜索词'],
    where: { 优先级: ['S'], 风险级: ['中', '低'] },
    ...extra,
  })

  it('counts rows and terms, with a sample', async () => {
    const r = await post('/api/sheets/preview', body())
    expect(r.status).toBe(200)
    const expected = previewTerms(TERMS_ROWS, '主表', body().columns, body().where)
    expect(r.json).toEqual(expected)
    expect(r.json.limit).toBe(MAX_INPUT_LENGTH)
  })

  it('takes the filter away', async () => {
    const all = await post('/api/sheets/preview', body({ where: {} }))
    const some = await post('/api/sheets/preview', body())
    expect(all.json.rows).toBeGreaterThan(some.json.rows)
  })

  it('refuses a request that is not shaped right', async () => {
    expect((await post('/api/sheets/preview', body({ file: 3 }))).status).toBe(400)
    expect((await post('/api/sheets/preview', body({ sheet: '' }))).status).toBe(400)
    expect((await post('/api/sheets/preview', body({ columns: [] }))).status).toBe(400)
    expect((await post('/api/sheets/preview', body({ columns: 'x' }))).status).toBe(400)
    expect((await post('/api/sheets/preview', body({ where: ['S'] }))).status).toBe(400)
    expect((await post('/api/sheets/preview', body({ where: { 优先级: 5 } }))).status).toBe(400)
  })

  it('says so when a column is not in the sheet or the file is missing', async () => {
    const bad = await post('/api/sheets/preview', body({ columns: ['没有的列'] }))
    expect(bad.status).toBe(422)
    expect(bad.json.error).toContain('没有的列')
    expect((await post('/api/sheets/preview', body({ file: 'none.xlsx' }))).status).toBe(404)
  })
})

describe('GET /api/erp/shops', () => {
  const profile = () => join(root, 'profiles', 'maozierp.json')

  it('asks to log in first when there is no saved login', async () => {
    const r = await api('/api/erp/shops')
    expect(r.status).toBe(409)
    expect(r.json.error).toContain('登录站点')
    expect(r.json.error).toContain('maozierp')
  })

  it('lists the shops with their warehouses, each name once, and never shows the token', async () => {
    writeFileSync(profile(), stateWith('tok'))
    const r = await api('/api/erp/shops')
    expect(r.status).toBe(200)
    expect(r.json.shops).toEqual([
      { name: 'Hiiot 21', warehouses: ['ogl', 'ozon ogl', '邮政仓'] },
      { name: 'zqwanju shop', warehouses: [] },
    ])
    expect(r.text).not.toContain('tok')
  })

  it('says the login is out of date when the token is refused', async () => {
    writeFileSync(profile(), stateWith('old-token'))
    const r = await api('/api/erp/shops')
    expect(r.status).toBe(409)
    expect(r.json.error).toContain('登录已过期')
    expect(r.text).not.toContain('old-token')
  })

  it('reports a bad gateway when the ERP cannot be reached', async () => {
    writeFileSync(profile(), stateWith('tok'))
    process.env.WEBSPIDER_ERP_API = 'http://127.0.0.1:1'
    try {
      const r = await api('/api/erp/shops')
      expect(r.status).toBe(502)
      expect(r.json.error).toContain('连不上毛子ERP')
      expect(r.text).not.toContain('tok')
    } finally {
      process.env.WEBSPIDER_ERP_API = fixture.url
    }
  })
})

/* ---------- the shipped task, end to end ---------- */

describe('sheet-terms.yaml', () => {
  it('is a valid sheet task whose inputs chain workbook, worksheet, columns and filters', async () => {
    const list = (await api('/api/tasks')).json as { file: string; valid: boolean; kind: string; inputs: { name: string; pick?: string; of?: string }[] }[]
    const t = list.find((x) => x.file === 'sheet-terms.yaml')
    expect(t).toMatchObject({ valid: true, kind: 'sheet' })
    expect(t?.inputs.map((i) => [i.name, i.pick, i.of])).toEqual([
      ['book', 'workbook', undefined],
      ['tab', 'worksheet', 'book'],
      ['columns', 'columns', 'tab'],
      ['filters', 'filters', 'tab'],
    ])
  })

  it('gives the terms of the picked columns and filters, the same count the preview showed', async () => {
    const columns = ['核心俄语热搜词', '长尾俄语搜索词']
    const where = { 优先级: ['S'], 风险级: ['中', '低'] }
    const preview = (await post('/api/sheets/preview', { file: '词表.xlsx', sheet: '主表', columns, where })).json

    const started = await post('/api/runs', {
      file: 'sheet-terms.yaml',
      inputs: { book: '词表.xlsx', tab: '主表', columns: JSON.stringify(columns), filters: JSON.stringify(where) },
    })
    expect(started.status).toBe(202)
    const id = started.json.id as string
    let run: any
    for (let i = 0; i < 200; i++) {
      run = (await api(`/api/runs/${id}`)).json
      if (run.status !== 'queued' && run.status !== 'running') break
      await new Promise((r) => setTimeout(r, 150))
    }
    expect(run.status).toBe('succeeded')
    const items = (await api(`/api/runs/${id}/items`)).json.items as { terms: string; count: number; rows: number }[]
    expect(items).toHaveLength(1)
    expect(items[0].count).toBe(preview.terms)
    expect(items[0].rows).toBe(preview.rows)
    expect(items[0].terms.length).toBe(preview.chars)
  })

  it('uses the default of no filter, so every row counts', async () => {
    const started = await post('/api/runs', {
      file: 'sheet-terms.yaml',
      inputs: { book: '词表.xlsx', tab: '主表', columns: JSON.stringify(['核心俄语热搜词']) },
    })
    expect(started.status).toBe(202)
    let run: any
    for (let i = 0; i < 200; i++) {
      run = (await api(`/api/runs/${started.json.id}`)).json
      if (run.status !== 'queued' && run.status !== 'running') break
      await new Promise((r) => setTimeout(r, 150))
    }
    expect(run.status).toBe('succeeded')
    const items = (await api(`/api/runs/${started.json.id}/items`)).json.items as { rows: number }[]
    expect(items[0].rows).toBe(previewTerms(TERMS_ROWS, '主表', ['核心俄语热搜词'], {}).rows)
  })

  it('fails with a plain message when the task is run without the columns', async () => {
    const started = await post('/api/runs', { file: 'sheet-terms.yaml', inputs: { book: '词表.xlsx', tab: '主表' } })
    expect(started.status).toBe(422)
    expect(started.json.error).toContain('"columns" needs a value')
  })
})
