import { describe, expect, it } from 'vitest'
import { isBrandedChrome } from '../apps/server/src/browser'
import { erpTokenFromState } from '../apps/server/src/ozon-runner'
import { csvCell, rowsToCsv } from '../apps/server/src/csv'
import { keyOf, postProcess } from '../apps/server/src/extract'
import { parseClientMsg } from '../apps/server/src/live'
import { contentDisposition, safeArtifactName } from '../apps/server/src/output'
import { safeFile, TASK_FILE } from '../apps/server/src/paths'
import { buildPlan, parseTask } from '../apps/server/src/schema'
import { tmpdir } from 'node:os'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const ok = (yaml: string) => {
  const r = parseTask(yaml)
  if (!r.ok) throw new Error(r.errors.join('; '))
  return r.task
}
const errs = (yaml: string) => {
  const r = parseTask(yaml)
  if (r.ok) throw new Error('expected errors')
  return r.errors.join('\n')
}

describe('task schema', () => {
  it('parses a full task and applies defaults', () => {
    const t = ok(`
name: demo
start: https://example.com/list
collect:
  list: .item
  fields:
    title: h2
    url: { selector: "h2 a", attr: href, absolute: true }
  next: a.next
  detail:
    fields: { price: .price }
`)
    expect(t.headless).toBe(true)
    expect(t.limits).toMatchObject({ retries: 2, timeout: 30000, delay: [300, 1200], detailConcurrency: 2 })
    expect(t.collect?.maxPages).toBe(5)
    expect(t.collect?.fields.title).toEqual({ selector: 'h2' })
    expect(t.collect?.detail?.urlField).toBe('url')
  })

  it('orders the plan: start, steps, collect', () => {
    const t = ok(`
name: p
start: https://example.com
steps:
  - click: .accept
  - wait: 100
collect: { list: .x, fields: { a: .a } }
`)
    expect(buildPlan(t).map((s) => s.action)).toEqual(['goto', 'click', 'wait', 'collect'])
  })

  it('rejects unknown actions, multi-action steps and unknown keys', () => {
    expect(errs('name: x\nstart: https://a.com\nsteps:\n  - hover: .a')).toContain('unknown action "hover"')
    expect(errs('name: x\nstart: https://a.com\nsteps:\n  - click: .a\n    wait: 5')).toContain('exactly one action')
    expect(errs('name: x\nstart: https://a.com\nbogus: 1')).toContain('bogus')
  })

  it('requires a navigation and a valid URL', () => {
    expect(errs('name: x\nsteps:\n  - wait: 10')).toContain('"start" URL or a "goto" step')
    expect(errs('name: x\nstart: file:///etc/passwd')).toContain('http(s)')
    expect(errs('name: x\nstart: javascript:alert(1)')).toContain('http(s)')
  })

  it('gates eval behind allowEval', () => {
    const y = 'name: x\nstart: https://a.com\nsteps:\n  - eval: "document.title"'
    expect(errs(y)).toContain('allowEval')
    expect(ok('allowEval: true\n' + y).steps[0].action).toBe('eval')
  })

  it('checks cross references and regexes', () => {
    expect(errs('name: x\nstart: https://a.com\ncollect:\n  list: .a\n  fields: { t: .t }\n  key: nope')).toContain('key "nope"')
    expect(errs('name: x\nstart: https://a.com\ncollect:\n  list: .a\n  fields: { t: .t }\n  detail: { fields: { p: .p } }')).toContain('must include "url"')
    expect(errs('name: x\nstart: https://a.com\ncollect:\n  list: .a\n  fields: { t: { selector: .t, regex: "(" } }')).toContain('regular expression')
  })

  it('reports YAML syntax errors without throwing', () => {
    expect(errs('name: [unclosed')).toMatch(/^YAML:/)
    expect(errs('- just\n- a list')).toContain('mapping')
  })

  it('explains a bad step argument with its location', () => {
    const e = errs('name: x\nstart: https://a.com\nsteps:\n  - fill: { selector: "#q" }')
    expect(e).toContain('steps[0].fill.value')
  })

  it('parses an ozonImage block and applies its defaults', () => {
    const t = ok(`
name: x
ozonImage:
  image: "https://example.com/a.jpg"
`)
    expect(t.ozonImage).toMatchObject({
      image: 'https://example.com/a.jpg',
      profile: 'ozon-edge',
      sorting: 'score',
      timeoutMs: 60_000,
      baseUrl: 'https://www.ozon.ru',
      headless: false,
    })
    expect(t.ozonImage?.proxy).toBeUndefined()
  })

  it('accepts an ozonImage proxy and headless override', () => {
    const t = ok(`
name: x
ozonImage:
  image: "https://example.com/a.jpg"
  proxy: "http://127.0.0.1:7897"
  headless: true
`)
    expect(t.ozonImage).toMatchObject({ proxy: 'http://127.0.0.1:7897', headless: true })
  })

  it('rejects an ozonImage task mixed with start, steps or collect', () => {
    expect(errs('name: x\nstart: https://a.com\nozonImage: { image: "https://a.com/a.jpg" }')).toContain('remove start')
    expect(errs('name: x\nozonImage: { image: "https://a.com/a.jpg" }\nsteps:\n  - wait: 10')).toContain('remove steps')
    expect(errs('name: x\nozonImage: { image: "https://a.com/a.jpg" }\ncollect: { list: .a, fields: { t: .t } }')).toContain('remove collect')
  })

  it('rejects an ozonImage task mixed with ozon, and vice versa', () => {
    expect(
      errs(
        'name: x\nozon: { terms: a, extension: /ext, profile: p }\nozonImage: { image: "https://a.com/a.jpg" }',
      ),
    ).toContain('remove ozonImage')
  })

  it('parses a sheetImages block and applies its defaults', () => {
    const t = ok(`
name: x
sheetImages:
  file: a.xlsx
  nameColumn: 名称
  costColumn: 进货价
  imageColumn: 图片
`)
    expect(t.sheetImages).toMatchObject({ file: 'a.xlsx', sheet: '*', nameColumn: '名称', costColumn: '进货价', imageColumn: '图片' })
    expect(t.sheetImages?.maxRows).toBeUndefined()
  })

  it('rejects a sheetImages task mixed with start, steps, collect or priceMatch', () => {
    const base = 'sheetImages: { file: a.xlsx, nameColumn: A, costColumn: B, imageColumn: C }'
    expect(errs(`name: x\nstart: https://a.com\n${base}`)).toContain('remove start')
    expect(errs(`name: x\n${base}\nsteps:\n  - wait: 10`)).toContain('remove steps')
    expect(errs(`name: x\n${base}\ncollect: { list: .a, fields: { t: .t } }`)).toContain('remove collect')
    expect(errs(`name: x\n${base}\npriceMatch: { rows: /a/items.jsonl }`)).toContain('remove priceMatch')
  })

  it('parses a priceMatch block and applies its defaults', () => {
    const t = ok(`
name: x
priceMatch:
  rows: /runs/a/items.jsonl
`)
    expect(t.priceMatch).toMatchObject({
      rows: '/runs/a/items.jsonl',
      salesAbove: 10,
      rubToCny: 0.08,
      outlierFactor: 3,
      warnRatio: 10,
      prefetch: 0,
      plugin: 'dbe',
      profile: 'ozon-edge',
      headless: false,
      timeoutMs: 60_000,
      baseUrl: 'https://www.ozon.ru',
      sorting: 'score',
    })
    expect(t.priceMatch?.limits).toMatchObject({ maxCards: 60, minCards: 25, scrollTimes: 6, scrollDelay: 500, widgetTimeout: 8_000, annotateTimeout: 7_200_000 })
  })

  it('accepts priceMatch.cards as a plain number or an ${input.x} string, defaulting to unset', () => {
    const bare = ok('name: x\npriceMatch:\n  rows: /runs/a/items.jsonl\n')
    expect(bare.priceMatch?.cards).toBeUndefined()
    const numeric = ok('name: x\npriceMatch:\n  rows: /runs/a/items.jsonl\n  cards: 40\n')
    expect(numeric.priceMatch?.cards).toBe(40)
    const t = ok(`
name: x
inputs:
  cards: { type: number, default: "30" }
priceMatch:
  rows: /runs/a/items.jsonl
  cards: "\${input.cards}"
`)
    expect(t.priceMatch?.cards).toBe('${input.cards}')
  })

  it('rejects a priceMatch task mixed with start, steps or collect', () => {
    const base = 'priceMatch: { rows: /a/items.jsonl }'
    expect(errs(`name: x\nstart: https://a.com\n${base}`)).toContain('remove start')
    expect(errs(`name: x\n${base}\nsteps:\n  - wait: 10`)).toContain('remove steps')
    expect(errs(`name: x\n${base}\ncollect: { list: .a, fields: { t: .t } }`)).toContain('remove collect')
  })

  it('parses a pricing block and applies its defaults', () => {
    const t = ok(`
name: x
pricing:
  cost: 30
  weight: 300
  settle: 51
`)
    expect(t.pricing).toMatchObject({
      cost: 30,
      weight: 300,
      settle: 51,
      channel: 'rFBS 邮政直邮',
      tier: '自动',
      margin: 0.3,
      commission: 0.15,
      damage: 0.07,
    })
    expect(t.pricing?.headFee).toBeUndefined()
    expect(t.pricing?.perGram).toBeUndefined()
  })

  it('accepts ${input.x} placeholders for every pricing field', () => {
    const t = ok(`
name: x
inputs:
  cost: {}
  weight: {}
  settle: {}
  channel: { type: choice, options: ["rFBS 邮政直邮", "rFBS OGL"], default: "rFBS OGL" }
  tier: { type: choice, options: ["自动", "自定义"], default: "自动" }
pricing:
  cost: "\${input.cost}"
  weight: "\${input.weight}"
  settle: "\${input.settle}"
  channel: "\${input.channel}"
  tier: "\${input.tier}"
`)
    expect(t.pricing).toMatchObject({
      cost: '${input.cost}',
      weight: '${input.weight}',
      settle: '${input.settle}',
      channel: '${input.channel}',
      tier: '${input.tier}',
    })
  })

  it('rejects a pricing task mixed with start, steps, collect or sheetImages', () => {
    const base = 'pricing: { cost: 1, weight: 1, settle: 1 }'
    expect(errs(`name: x\nstart: https://a.com\n${base}`)).toContain('remove start')
    expect(errs(`name: x\n${base}\nsteps:\n  - wait: 10`)).toContain('remove steps')
    expect(errs(`name: x\n${base}\ncollect: { list: .a, fields: { t: .t } }`)).toContain('remove collect')
    expect(errs(`name: x\nsheetImages: { file: a.xlsx, nameColumn: A, costColumn: B, imageColumn: C }\n${base}`)).toContain('remove pricing')
  })

  it('rejects an unknown pricing channel or tier that is not an ${input.x} placeholder', () => {
    expect(errs('name: x\npricing: { cost: 1, weight: 1, settle: 1, channel: 乱写 }')).toBeTruthy()
    expect(errs('name: x\npricing: { cost: 1, weight: 1, settle: 1, tier: 乱写 }')).toBeTruthy()
  })
})

describe('field post processing', () => {
  const fields = {
    price: { selector: '.p', regex: '(\\d+)' },
    tag: { selector: '.t', multiple: true },
    note: { selector: '.n', default: 'n/a' },
  }
  it('applies regex groups, defaults and multiple values', () => {
    expect(postProcess({ price: '¥120.00', tag: ['a', '', 'b'], note: null }, fields)).toEqual({
      price: '120',
      tag: ['a', 'b'],
      note: 'n/a',
    })
  })
  it('gives null when a regex does not match and no default exists', () => {
    expect(postProcess({ price: 'free', tag: [], note: 'x' }, fields).price).toBeNull()
  })
  it('derives stable keys', () => {
    expect(keyOf({ url: 'https://a/1' }, 'url')).toBe('https://a/1')
    const a = keyOf({ t: 'x' }, 'url')
    expect(a).toBe(keyOf({ t: 'x' }, 'url'))
    expect(a).not.toBe(keyOf({ t: 'y' }, 'url'))
  })
})

describe('csv', () => {
  it('quotes separators, quotes and newlines', () => {
    expect(csvCell('a,b')).toBe('"a,b"')
    expect(csvCell('say "hi"')).toBe('"say ""hi"""')
    expect(csvCell('l1\nl2')).toBe('"l1\nl2"')
  })
  it('neutralises spreadsheet formulas but keeps plain negative numbers', () => {
    expect(csvCell('=SUM(A1)')).toBe("'=SUM(A1)")
    expect(csvCell('@cmd')).toBe("'@cmd")
    expect(csvCell('-cmd|x')).toBe("'-cmd|x")
    expect(csvCell('-12.5')).toBe('-12.5')
  })
  it('writes a BOM, the union of columns and joins arrays', () => {
    const out = rowsToCsv([{ a: 1, b: ['x', 'y'] }, { a: 2, c: null }])
    expect(out.startsWith('\uFEFF')).toBe(true)
    expect(out.split('\r\n').slice(0, 3)).toEqual(['\uFEFFa,b,c', '1,x | y,', '2,,'])
  })
})

describe('content-disposition header', () => {
  const ascii = (s: string) => [...s].every((ch) => ch.charCodeAt(0) < 128)

  it('keeps a plain ASCII name readable and round-trippable', () => {
    const cd = contentDisposition('items.csv')
    expect(cd).toBe(`attachment; filename="items.csv"; filename*=UTF-8''items.csv`)
    expect(ascii(cd)).toBe(true)
  })
  it('never puts non-ASCII bytes in the header, but preserves the real name in filename*', () => {
    const cd = contentDisposition('20261202-144151-ozon-识图比价-uuv4.csv')
    expect(ascii(cd)).toBe(true)
    expect(cd).toContain('filename*=UTF-8\'')
    // Only the RFC 5987 part round-trips; the plain `filename` is a lossy ASCII fallback.
    const encoded = cd.split("filename*=UTF-8''")[1]
    expect(decodeURIComponent(encoded)).toBe('20261202-144151-ozon-识图比价-uuv4.csv')
  })
  it('escapes quotes so the header cannot be broken out of', () => {
    const cd = contentDisposition('a"b.csv')
    expect(cd).toContain(`filename="a'b.csv"`)
    expect(ascii(cd)).toBe(true)
  })
  it('supports inline disposition for previews', () => {
    expect(contentDisposition('x.html', 'inline').startsWith('inline;')).toBe(true)
  })
  it('keeps safeArtifactName letting Chinese through, which is why the header needs escaping', () => {
    expect(safeArtifactName('识图比价.csv')).toBe('识图比价.csv')
  })
})

describe('safe paths', () => {
  const base = tmpdir()
  it('accepts plain task names', () => {
    expect(safeFile(base, 'demo.yaml', TASK_FILE)).toContain('demo.yaml')
    expect(safeFile(base, '采集-1.yml', TASK_FILE)).toContain('采集-1.yml')
  })
  it.each(['../x.yaml', '..\\x.yaml', 'a/b.yaml', 'a\\b.yaml', 'x.txt', '.yaml', 'C:\\x.yaml', 'a..b.yaml', ''])(
    'rejects %j',
    (name) => {
      expect(() => safeFile(base, name, TASK_FILE)).toThrow()
    },
  )
})

describe('live messages', () => {
  it('accepts valid input and normalises the button', () => {
    expect(parseClientMsg('{"t":"mouse","kind":"click","x":10,"y":20}')).toEqual({ t: 'mouse', kind: 'click', x: 10, y: 20, button: 'left' })
    expect(parseClientMsg('{"t":"nav","to":"back"}')).toEqual({ t: 'nav', to: 'back' })
    expect(parseClientMsg('{"t":"goto","url":"https://example.com/a"}')).toMatchObject({ t: 'goto' })
  })
  it.each([
    'not json',
    'null',
    '{"t":"mouse","kind":"click","x":"1","y":2}',
    '{"t":"mouse","kind":"drag","x":1,"y":2}',
    '{"t":"mouse","kind":"click","x":null,"y":2}',
    '{"t":"goto","url":"file:///C:/Windows/win.ini"}',
    '{"t":"goto","url":"javascript:alert(1)"}',
    '{"t":"key","kind":"press","key":""}',
    '{"t":"text","text":""}',
    '{"t":"nav","to":"sideways"}',
    '{"t":"unknown"}',
  ])('rejects %s', (raw) => {
    expect(parseClientMsg(raw)).toBeNull()
  })
})

describe('extension browser choice', () => {
  it('recognises branded Google Chrome, which ignores --load-extension', () => {
    expect(isBrandedChrome('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')).toBe(true)
    expect(isBrandedChrome('/usr/bin/google-chrome')).toBe(true)
  })
  it('lets Edge and Chromium through', () => {
    expect(isBrandedChrome('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe')).toBe(false)
    expect(isBrandedChrome('C:\\Users\\me\\AppData\\Local\\ms-playwright\\chromium-1208\\chrome-win64\\chrome.exe')).toBe(false)
    expect(isBrandedChrome('/usr/bin/chromium')).toBe(false)
  })
})

describe('erp token for the plugin login', () => {
  const write = (state: unknown) => {
    const dir = mkdtempSync(join(tmpdir(), 'webspider-erp-'))
    const file = join(dir, 'state.json')
    writeFileSync(file, typeof state === 'string' ? state : JSON.stringify(state))
    return file
  }
  const access = (value: unknown) => ({
    origins: [
      { origin: 'https://sso.example', localStorage: [{ name: 'sso_token', value: 'x' }] },
      { origin: 'https://erp.example', localStorage: [{ name: 'maozierp-core-access', value: JSON.stringify(value) }] },
    ],
  })
  it('reads the accessToken from the ERP origin', () => {
    expect(erpTokenFromState(write(access({ accessToken: 'abc', refreshToken: 'r' })))).toBe('abc')
  })
  it('gives null for a missing file, bad JSON, or no token', () => {
    expect(erpTokenFromState(join(tmpdir(), 'webspider-no-such-state.json'))).toBeNull()
    expect(erpTokenFromState(write('{not json'))).toBeNull()
    expect(erpTokenFromState(write(access({ other: 1 })))).toBeNull()
    expect(erpTokenFromState(write({ origins: [] }))).toBeNull()
  })
})
