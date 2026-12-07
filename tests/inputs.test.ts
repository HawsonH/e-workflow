import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseRef, previewOf, refsIn, render, resolveBindings, type Upstream } from '../apps/server/src/bindings'
import { applyInputs, describeInputs, givenValues, prepareTask, resolveValues } from '../apps/server/src/inputs'
import { parseTask, type Task } from '../apps/server/src/schema'
import { parseWorkflow } from '../apps/server/src/workflow'

function task(yaml: string): Task {
  const r = parseTask(yaml)
  if (!r.ok) throw new Error(r.errors.join('; '))
  return r.task
}
const errorsOf = (yaml: string) => {
  const r = parseTask(yaml)
  return r.ok ? [] : r.errors
}

const BASE = `
name: t
inputs:
  word: { default: hello }
  page: 3
  who:
start: http://localhost/search?q=\${input.word|url}&p=\${input.page}
steps:
  - fill: { selector: "#q", value: "\${input.word}" }
  - click: "a[data-id='\${input.who}']"
`

describe('task inputs: declaration', () => {
  it('accepts a default, a bare value, an empty entry and the object form', () => {
    const t = task(BASE)
    expect(t.inputs).toEqual({ word: { default: 'hello' }, page: { default: '3' }, who: {} })
    expect(describeInputs(t.inputs)).toEqual([
      { name: 'word', label: null, description: null, default: 'hello', required: false },
      { name: 'page', label: null, description: null, default: '3', required: false },
      { name: 'who', label: null, description: null, default: null, required: true },
    ])
  })

  it('rejects bad names and unknown keys', () => {
    expect(errorsOf('name: t\nstart: http://x.test\ninputs:\n  "a-b": x\n').join()).toMatch(/inputs/)
    expect(errorsOf('name: t\nstart: http://x.test\ninputs:\n  a: { default: x, extra: 1 }\n').length).toBeGreaterThan(0)
  })
})

describe('task inputs: placeholders', () => {
  it('rejects placeholders that name an undeclared input', () => {
    const e = errorsOf('name: t\nstart: http://x.test/${input.nope}\n')
    expect(e.join()).toMatch(/unknown input "nope"/)
  })

  it('rejects a malformed placeholder instead of typing it into the page', () => {
    const e = errorsOf('name: t\ninputs: { a: x }\nstart: http://x.test\nsteps:\n  - fill: { selector: "#q", value: "${input.a-b}" }\n')
    expect(e.join()).toMatch(/not a valid input placeholder/)
  })

  it('does not allow inputs inside page script', () => {
    const e = errorsOf('name: t\nallowEval: true\ninputs: { a: x }\nstart: http://x.test\nsteps:\n  - eval: "document.title = \'${input.a}\'"\n')
    expect(e.join()).toMatch(/page script cannot use/)
  })

  it('substitutes into the address, selectors and collect fields, and leaves eval alone', () => {
    const t = task(`
name: t
allowEval: true
inputs: { w: { default: "a b" }, id: 7 }
start: http://x.test/s?q=\${input.w|url}
steps:
  - click: "li[data-id='\${input.id}']"
  - select: { selector: "#s", value: "\${input.w}" }
  - eval: "1 + 1"
collect:
  list: "ul.\${input.id} li"
  fields: { t: h2 }
`)
    const out = applyInputs(t, resolveValues(t.inputs))
    expect(out.start).toBe('http://x.test/s?q=a%20b')
    expect(out.steps[0]).toEqual({ action: 'click', args: "li[data-id='7']" })
    expect(out.steps[1]).toEqual({ action: 'select', args: { selector: '#s', value: 'a b' } })
    expect(out.steps[2]).toEqual({ action: 'eval', args: '1 + 1' })
    expect(out.collect?.list).toBe('ul.7 li')
  })

  it('keeps fill values for the runner, so a value that looks like a placeholder stays text', () => {
    const t = task(BASE)
    const out = applyInputs(t, { word: '${env.HOME}', page: '1', who: 'x' })
    expect(out.steps[0]).toEqual({ action: 'fill', args: { selector: '#q', value: '${input.word}' } })
    // Inside a selector the value is inserted once and not expanded again.
    expect(out.start).toBe('http://localhost/search?q=%24%7Benv.HOME%7D&p=1')
  })

  it('checks the address again once the value is in', () => {
    const t = task('name: t\ninputs: { u: x }\nstart: "${input.u}"\n')
    expect(() => applyInputs(t, { u: 'javascript:alert(1)' })).toThrow(/not an absolute http\(s\) URL/)
    expect(() => applyInputs(t, { u: 'file:///etc/passwd' })).toThrow(/not an absolute http\(s\) URL/)
    expect(applyInputs(t, { u: 'https://ok.test/a' }).start).toBe('https://ok.test/a')
  })

  it('fills ${input.*} into an ozonImage block', () => {
    const t = task(`
name: t
inputs:
  pic: { default: "https://example.com/a.jpg" }
ozonImage:
  image: "\${input.pic}"
`)
    const out = applyInputs(t, resolveValues(t.inputs))
    expect(out.ozonImage?.image).toBe('https://example.com/a.jpg')
  })

  it('fills ${input.*} into a sheetImages block', () => {
    const t = task(`
name: t
inputs:
  f: { default: real.xlsx }
sheetImages:
  file: "\${input.f}"
  nameColumn: A
  costColumn: B
  imageColumn: C
`)
    const out = applyInputs(t, resolveValues(t.inputs))
    expect(out.sheetImages?.file).toBe('real.xlsx')
  })

  it('fills ${input.*} into a priceMatch block', () => {
    const t = task(`
name: t
inputs:
  rows: { default: /runs/a/items.jsonl }
priceMatch:
  rows: "\${input.rows}"
`)
    const out = applyInputs(t, resolveValues(t.inputs))
    expect(out.priceMatch?.rows).toBe('/runs/a/items.jsonl')
  })
})

describe('task inputs: values', () => {
  it('uses defaults, requires the rest and refuses unknown names', () => {
    const t = task(BASE)
    expect(() => resolveValues(t.inputs, {})).toThrow(/input "who" needs a value/)
    expect(resolveValues(t.inputs, { who: 'x' })).toEqual({ word: 'hello', page: '3', who: 'x' })
    expect(resolveValues(t.inputs, { who: 'x', word: 'bye' }).word).toBe('bye')
    expect(() => resolveValues(t.inputs, { who: 'x', zzz: '1' })).toThrow(/unknown input "zzz"/)
    expect(() => prepareTask(t, { who: 'x', word: 'a'.repeat(5001) })).toThrow(/too long/)
  })

  it('accepts only text, numbers and booleans from a request', () => {
    expect(givenValues({ a: 'x', b: 2, c: true })).toEqual({ a: 'x', b: '2', c: 'true' })
    expect(givenValues(undefined)).toBeUndefined()
    expect(() => givenValues({ a: { x: 1 } })).toThrow()
    expect(() => givenValues(['a'])).toThrow()
  })
})

describe('typed inputs', () => {
  const TYPED = `
name: t
inputs:
  mode: { type: choice, options: [fast, full], default: fast }
  factor: { type: number, min: 0.5, max: 10, step: 0.5, default: 3 }
  dry: { type: boolean }
  note: { type: text, default: hi }
start: http://localhost/\${input.mode}
`

  it('reads the type fields, and a switch without a default starts off', () => {
    const t = task(TYPED)
    expect(t.inputs.mode).toEqual({ type: 'choice', options: ['fast', 'full'], default: 'fast' })
    expect(t.inputs.factor).toEqual({ type: 'number', min: 0.5, max: 10, step: 0.5, default: '3' })
    expect(t.inputs.dry).toEqual({ type: 'boolean', default: 'false' })
    const info = describeInputs(t.inputs)
    expect(info[0]).toEqual({ name: 'mode', label: null, description: null, default: 'fast', required: false, type: 'choice', options: ['fast', 'full'] })
    expect(info[1]).toMatchObject({ type: 'number', min: 0.5, max: 10, step: 0.5 })
    expect(info[2]).toMatchObject({ type: 'boolean', default: 'false', required: false })
  })

  it('leaves untyped inputs exactly as they were', () => {
    const [i] = describeInputs(task(BASE).inputs)
    expect(Object.keys(i).sort()).toEqual(['default', 'description', 'label', 'name', 'required'])
  })

  it('refuses declarations that do not make sense', () => {
    const bad = (spec: string) => errorsOf(`name: t\nstart: http://x.test\ninputs:\n  a: ${spec}\n`).join()
    expect(bad('{ type: choice }')).toMatch(/non-empty "options"/)
    expect(bad('{ type: choice, options: [] }')).toMatch(/non-empty "options"/)
    expect(bad('{ type: choice, options: [a, a] }')).toMatch(/duplicate/)
    expect(bad('{ options: [a] }')).toMatch(/only goes with type: choice/)
    expect(bad('{ type: text, min: 1 }')).toMatch(/"min" only goes with type: number/)
    expect(bad('{ type: number, min: 5, max: 1 }')).toMatch(/must not be greater/)
    expect(bad('{ type: number, default: abc }')).toMatch(/"default" must be a number/)
    expect(bad('{ type: choice, options: [a, b], default: c }')).toMatch(/"default" must be one of/)
    expect(bad('{ type: boolean, default: maybe }')).toMatch(/"default" must be true or false/)
    expect(bad('{ type: number, pick: shop }')).toMatch(/cannot be combined with "pick"/)
    expect(bad('{ type: number, step: 0 }').length).toBeGreaterThan(0)
    expect(bad('{ type: color }').length).toBeGreaterThan(0)
  })

  it('requires a "column" pick\'s "of" to name a worksheet input', () => {
    const yaml = (of: string) => `name: t\nstart: http://x.test\ninputs:\n  book: { pick: workbook }\n  tab: { pick: worksheet, of: book }\n  col: { pick: column, of: ${of} }\n`
    expect(errorsOf(yaml('book')).join()).toMatch(/must be an input with pick: worksheet/)
    expect(errorsOf(yaml('tab'))).toEqual([])
  })

  it('refuses a value that does not fit before anything runs', () => {
    const t = task(TYPED)
    expect(() => resolveValues(t.inputs, { mode: 'slow' })).toThrow(/input "mode" must be one of: fast, full \(got "slow"\)/)
    expect(() => resolveValues(t.inputs, { factor: 'abc' })).toThrow(/input "factor" must be a number/)
    expect(() => resolveValues(t.inputs, { factor: '1e3' })).toThrow(/must be a number/)
    expect(() => resolveValues(t.inputs, { factor: '' })).toThrow(/must be a number/)
    expect(() => resolveValues(t.inputs, { factor: '0.1' })).toThrow(/must be at least 0.5/)
    expect(() => resolveValues(t.inputs, { factor: '11' })).toThrow(/must be at most 10/)
    expect(() => resolveValues(t.inputs, { dry: 'yes' })).toThrow(/must be true or false/)
    expect(() => prepareTask(t, { mode: 'nope' })).toThrow(/must be one of/)
  })

  it('passes valid values on in a plain form', () => {
    const t = task(TYPED)
    expect(resolveValues(t.inputs, {})).toEqual({ mode: 'fast', factor: '3', dry: 'false', note: 'hi' })
    expect(resolveValues(t.inputs, { mode: 'full', factor: ' 4.50 ', dry: ' TRUE ' })).toEqual({ mode: 'full', factor: '4.50', dry: 'true', note: 'hi' })
    const free = task('name: t\ninputs:\n  n: { type: number }\nstart: http://x.test\n')
    expect(resolveValues(free.inputs, { n: '-2.5' }).n).toBe('-2.5')
    expect(() => resolveValues(free.inputs, { n: '.5' })).toThrow(/must be a number/)
  })

  it('checks workflow inputs the same way', () => {
    const w = parseWorkflow({ name: 'w', inputs: { n: { type: 'number', max: 5 }, m: { type: 'choice', options: ['a'] } }, nodes: [], edges: [] })
    expect(w.ok).toBe(true)
    if (!w.ok) return
    expect(() => resolveValues(w.workflow.inputs, { n: '9', m: 'a' }, 'workflow input')).toThrow(/workflow input "n" must be at most 5/)
    expect(resolveValues(w.workflow.inputs, { n: '2', m: 'a' }, 'workflow input')).toEqual({ n: '2', m: 'a' })
    const bad = parseWorkflow({ name: 'w', inputs: { m: { type: 'choice' } }, nodes: [], edges: [] })
    expect(bad.ok ? [] : bad.errors.join()).toMatch(/non-empty "options"/)
  })
})

describe('workflow references', () => {
  it('parses the four forms and rejects the rest', () => {
    expect(parseRef('list.count')).toMatchObject({ node: 'list', kind: 'count', field: null })
    expect(parseRef(' list.first.title ')).toMatchObject({ node: 'list', kind: 'first', field: 'title' })
    expect(parseRef('list.all.title')).toMatchObject({ kind: 'all', field: 'title' })
    expect(parseRef('input.keyword')).toMatchObject({ kind: 'param', field: 'keyword' })
    expect(parseRef('list.first')).toBeNull()
    expect(parseRef('list.count.title')).toBeNull()
    expect(parseRef('list.nope.title')).toBeNull()
    expect(parseRef('list')).toBeNull()
  })

  it('lists references and the pieces that are not references', () => {
    const r = refsIn('a {{x.count}} b {{y.first.t}} c {{oops}} d {{x.first}}')
    expect(r.refs.map((x) => x.text)).toEqual(['{{x.count}}', '{{y.first.t}}'])
    expect(r.bad).toEqual(['{{oops}}', '{{x.first}}'])
  })

  it('does not scan inserted values again', () => {
    expect(render('v={{a.count}}', () => '{{b.count}}')).toBe('v={{b.count}}')
    expect(() => render('{{nope}}', () => '')).toThrow(/invalid reference/)
  })

  const rows = [
    { title: '商品 1', tags: ['a', 'b'], note: null, _key: 'k1' },
    { title: '商品 2', tags: ['c'], note: 'n', _key: 'k2' },
  ]
  const ctx = (up: Record<string, Upstream>, params: Record<string, string> = {}) => ({ params, upstream: (id: string) => up[id] })

  it('resolves count, first, all and workflow inputs', () => {
    const c = ctx({ list: { status: 'succeeded', items: rows } }, { kw: 'shoes' })
    expect(
      resolveBindings(
        {
          a: '{{list.count}}',
          b: 'got {{list.first.title}}!',
          c: '{{list.all.title}}',
          d: '{{list.first.tags}}',
          e: '{{list.all.note}}',
          f: 'q={{input.kw}}',
          g: 'plain',
        },
        c,
      ),
    ).toEqual({ a: '2', b: 'got 商品 1!', c: '商品 1, 商品 2', d: 'a, b', e: 'n', f: 'q=shoes', g: 'plain' })
  })

  it('explains why a reference has no value', () => {
    const c = ctx({ ok: { status: 'succeeded', items: rows }, empty: { status: 'succeeded', items: [] }, bad: { status: 'failed', items: [] }, skip: { status: 'skipped', items: [] } })
    const one = (t: string) => () => resolveBindings({ x: t }, c)
    expect(one('{{bad.first.title}}')).toThrow(/node bad has no output \(failed\)/)
    expect(one('{{skip.count}}')).toThrow(/node skip has no output \(skipped\)/)
    expect(one('{{gone.count}}')).toThrow(/node gone has no output \(not found\)/)
    expect(one('{{empty.first.title}}')).toThrow(/produced no items/)
    expect(one('{{ok.first.price}}')).toThrow(/no field "price" \(fields: title, tags, note\)/)
    expect(one('{{ok.all.price}}')).toThrow(/no field "price"/)
    expect(one('{{input.kw}}')).toThrow(/workflow input "kw" has no value/)
    expect(() => resolveBindings({ x: '{{ok.first.title}}'.repeat(2000) }, c)).toThrow(/too long/)
    expect(resolveBindings({ x: '{{empty.count}}' }, c)).toEqual({ x: '0' })
  })

  it('builds a short preview without internal fields', () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ n: String(i), long: 'x'.repeat(500), _key: `k${i}`, _page: 1 }))
    const p = previewOf(many)
    expect(p.count).toBe(10)
    expect(p.fields).toEqual(['n', 'long'])
    expect(p.rows).toHaveLength(3)
    expect(p.rows[0]).not.toHaveProperty('_key')
    expect(String(p.rows[0].long).length).toBeLessThan(250)
  })
})

describe('workflow definition: inputs and bindings', () => {
  const node = (id: string, inputs: Record<string, string> = {}) => ({ id, task: 'a.yaml', inputs })
  const wf = (nodes: unknown[], edges: { from: string; to: string }[] = [], inputs: unknown = {}) => ({ name: 'w', inputs, nodes, edges })
  const errors = (w: unknown) => {
    const r = parseWorkflow(w)
    return r.ok ? [] : r.errors
  }

  it('defaults to no inputs, so older workflows still load', () => {
    const r = parseWorkflow({ name: 'w', nodes: [{ id: 'a', task: 'a.yaml' }], edges: [] })
    expect(r.ok && r.workflow.nodes[0].inputs).toEqual({})
    expect(r.ok && r.workflow.inputs).toEqual({})
  })

  it('accepts references to upstream nodes, also several steps back, and to declared workflow inputs', () => {
    const w = wf(
      [node('a'), node('b'), node('c', { x: '{{a.first.t}}', y: '{{b.count}}', z: '{{input.kw}}' })],
      [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }],
      { kw: 'k' },
    )
    expect(errors(w)).toEqual([])
  })

  it('rejects references to nodes that may not have run yet', () => {
    const w = wf([node('a'), node('b', { x: '{{a.count}}' })])
    expect(errors(w).join()).toMatch(/needs a connection from a to b/)
    const back = wf([node('a', { x: '{{b.count}}' }), node('b')], [{ from: 'a', to: 'b' }])
    expect(errors(back).join()).toMatch(/needs a connection from b to a/)
  })

  it('rejects self references, unknown nodes, undeclared workflow inputs and malformed references', () => {
    const e = errors(
      wf([node('a', { s: '{{a.count}}', u: '{{zz.count}}', p: '{{input.nope}}', m: '{{a.first}}' })]),
    ).join('\n')
    expect(e).toMatch(/refers to the node itself/)
    expect(e).toMatch(/unknown node "zz"/)
    expect(e).toMatch(/not a declared workflow input/)
    expect(e).toMatch(/not a valid reference/)
  })

  it('reserves "input" as a node id and rejects bad input names', () => {
    expect(errors(wf([node('input')])).length).toBeGreaterThan(0)
    expect(errors(wf([{ id: 'a', task: 'a.yaml', inputs: { 'bad-name': 'x' } }])).length).toBeGreaterThan(0)
  })
})

describe('the shipped maozi-flow.json', () => {
  const root = join(import.meta.dirname, '..')
  const flow = parseWorkflow(JSON.parse(readFileSync(join(root, 'workflows', 'maozi-flow.json'), 'utf8')))

  it('is a valid workflow', () => {
    expect(flow.ok ? [] : flow.errors).toEqual([])
  })

  it('gives every node exactly the inputs its task declares, and every required one', () => {
    if (!flow.ok) throw new Error('invalid workflow')
    for (const n of flow.workflow.nodes) {
      const t = parseTask(readFileSync(join(root, 'tasks', n.task), 'utf8'))
      if (!t.ok) throw new Error(`${n.task}: ${t.errors.join('; ')}`)
      for (const name of Object.keys(n.inputs)) expect(Object.keys(t.task.inputs), `${n.id}: ${name}`).toContain(name)
      for (const [name, spec] of Object.entries(t.task.inputs)) {
        if (spec.default === undefined) expect(Object.keys(n.inputs), `${n.id}: ${name} is required`).toContain(name)
      }
    }
  })

  it('checks reviewed SKUs before passing permitted products to the listing node', () => {
    if (!flow.ok) throw new Error('invalid workflow')
    const erp = flow.workflow.nodes.find((n) => n.task === 'maozi-batch-list.yaml')
    const check = flow.workflow.nodes.find((n) => n.id === 'sku_check')
    expect(check?.inputs.source).toBe('{{ozon.runId}}')
    expect(check?.inputs.shop).toBe('{{input.shop}}')
    expect(erp?.inputs.sku).toBe('{{sku_check.all.sku}}')
    expect(flow.workflow.edges).toContainEqual(expect.objectContaining({ from: 'ozon', to: 'sku_check', when: 'success' }))
    expect(flow.workflow.edges).toContainEqual(expect.objectContaining({ from: 'sku_check', to: 'erp', when: 'success' }))
  })

  it('lists for real by default, and the task file agrees with the workflow about it', () => {
    if (!flow.ok) throw new Error('invalid workflow')
    expect(flow.workflow.inputs.finalButton?.default).toBe('确定上架到Ozon')
    const t = parseTask(readFileSync(join(root, 'tasks', 'maozi-batch-list.yaml'), 'utf8'))
    if (!t.ok) throw new Error(t.errors.join('; '))
    expect(t.task.inputs.finalButton?.default).toBe('确定上架到Ozon')
    // The SKU has no default: a run without products must stop, not list something it guessed.
    expect(t.task.inputs.sku?.default).toBeUndefined()
    expect(t.task.steps.map((s) => s.action)).toEqual(['waitFor', 'erpList'])
  })

  it('asks for the shop and warehouse when it runs, as choices read from the ERP', () => {
    if (!flow.ok) throw new Error('invalid workflow')
    const { inputs, nodes } = flow.workflow
    // No default: a run must name a shop, picked from the logged-in account's list.
    expect(inputs.shop?.pick).toBe('shop')
    expect(inputs.shop?.default).toBeUndefined()
    expect(inputs.warehouse).toMatchObject({ pick: 'warehouse', of: 'shop', default: '不选择仓库' })
    const erp = nodes.find((n) => n.task === 'maozi-batch-list.yaml')
    expect(erp?.inputs.shop).toBe('{{input.shop}}')
    expect(erp?.inputs.warehouse).toBe('{{input.warehouse}}')
  })

  it('reads the terms with the column and filter pickers, not the demo workbook', () => {
    if (!flow.ok) throw new Error('invalid workflow')
    const terms = flow.workflow.nodes.find((n) => n.id === 'terms')
    expect(terms?.task).toBe('sheet-terms.yaml')
    const t = parseTask(readFileSync(join(root, 'tasks', 'sheet-terms.yaml'), 'utf8'))
    if (!t.ok) throw new Error(t.errors.join('; '))
    expect(describeInputs(t.task.inputs).map((i) => [i.name, i.pick, i.of])).toEqual([
      ['book', 'workbook', undefined],
      ['tab', 'worksheet', 'book'],
      ['columns', 'columns', 'tab'],
      ['filters', 'filters', 'tab'],
    ])
    // The preset choices are the JSON text the pickers write. The values are the user's own
    // picks and change from run to run, so only the shape is pinned here.
    const columns: unknown = JSON.parse(terms?.inputs.columns ?? '')
    expect(Array.isArray(columns) && columns.length > 0 && columns.every((c) => typeof c === 'string')).toBe(true)
    if (terms?.inputs.filters !== undefined) {
      const filters = JSON.parse(terms.inputs.filters) as Record<string, unknown>
      for (const values of Object.values(filters)) expect(Array.isArray(values)).toBe(true)
    }
  })

  it('hands the shop and warehouse to the erpList step, which matches the warehouse by its whole name', () => {
    const yaml = readFileSync(join(root, 'tasks', 'maozi-batch-list.yaml'), 'utf8')
    const t = parseTask(yaml)
    if (!t.ok) throw new Error(t.errors.join('; '))
    // The whole-name match ("ogl" must not select "ozon ogl") lives in erp-listing.ts and is exercised
    // against the fake dialog in erp-list.test.ts. Here only the wiring is pinned.
    const step = t.task.steps.find((s) => s.action === 'erpList')
    expect(step?.action === 'erpList' ? step.args : null).toMatchObject({ shop: '${input.shop}', warehouse: '${input.warehouse}' })
    expect(describeInputs(t.task.inputs).filter((i) => i.pick).map((i) => [i.name, i.pick, i.of])).toEqual([
      ['shop', 'shop', undefined],
      ['warehouse', 'warehouse', 'shop'],
    ])
  })
})

describe('ozonSeller approval/scope: literal or ${input.*} placeholder', () => {
  it('accepts either a literal enum value or an ${input.*} placeholder', () => {
    const literal = task(`
name: t
ozonSeller:
  approval: 自动确认
  scope: 轮询循环
`)
    expect(literal.ozonSeller).toMatchObject({ approval: '自动确认', scope: '轮询循环' })

    const placeholder = task(`
name: t
inputs:
  myApproval: { type: choice, options: [人工确认, 自动确认], default: 人工确认 }
  myScope: { type: choice, options: [选取一些, 轮询循环], default: 选取一些 }
ozonSeller:
  approval: "\${input.myApproval}"
  scope: "\${input.myScope}"
`)
    expect(placeholder.ozonSeller).toMatchObject({ approval: '${input.myApproval}', scope: '${input.myScope}' })
  })

  it('rejects a value that is neither a known literal nor an ${input.*} placeholder', () => {
    expect(errorsOf('name: t\nozonSeller:\n  approval: 乱写\n').join()).toMatch(/ozonSeller.approval/)
    expect(errorsOf('name: t\nozonSeller:\n  scope: 乱写\n').join()).toMatch(/ozonSeller.scope/)
  })

  it('still rejects a bad choice value once the input is resolved at run time', () => {
    const t = task(`
name: t
inputs:
  approval: { type: choice, options: [人工确认, 自动确认], default: 人工确认 }
ozonSeller:
  approval: "\${input.approval}"
`)
    expect(() => prepareTask(t, { approval: '乱写' })).toThrow(/must be one of/)
    const { task: resolved, inputs } = prepareTask(t, { approval: '自动确认' })
    expect(inputs.approval).toBe('自动确认')
    expect(resolved.ozonSeller?.approval).toBe('自动确认')
  })
})
