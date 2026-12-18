import { describe, expect, it } from 'vitest'
import type { InputInfo, InputSpecs, WorkflowDef } from '../apps/web/src/api'
import { readFileSync } from 'node:fs'
import { parseWorkflowText } from '../apps/server/src/workflow'
import { fieldEdges, fromFlow, NO_WAREHOUSE, paramNameOf, portBinding, quickInputs, resolvedValues, setParamDefault, togglePinned, toFlow, visibleInputs, withInput } from '../apps/web/src/pages/workflowGraph'

const info = (name: string, pick?: InputInfo['pick'], of?: string): InputInfo => ({ name, label: null, description: null, default: null, required: false, pick, of })
// A spreadsheet task: workbook, tab, then the pickers that read the tab.
const declared = [info('book', 'workbook'), info('tab', 'worksheet', 'book'), info('columns', 'columns', 'tab'), info('limit')]

describe('data ports', () => {
  it('recognizes only complete upstream bindings', () => {
    expect(portBinding('{{a.all.成本价}}')).toEqual({ node: 'a', field: '成本价', mode: 'all' })
    expect(portBinding('{{a.runId}}')).toEqual({ node: 'a', field: '', mode: 'runId' })
    expect(portBinding('prefix {{a.first.url}}')).toBeNull()
    expect(portBinding('{{input.book}}')).toBeNull()
  })
  it('derives multiple field wires while preserving a single execution dependency', () => {
    const graph = toFlow({ name: 'x', inputs: {}, nodes: [
      { id: 'a', task: 'a.yaml', join: 'all', inputs: {}, x: 0, y: 0 },
      { id: 'b', task: 'b.yaml', join: 'all', inputs: { image: '{{a.first.url}}', cost: '{{a.all.成本价}}' }, x: 0, y: 0 },
    ], edges: [{ from: 'a', to: 'b', when: 'success' }] })
    expect(fieldEdges(graph.nodes, graph.edges)).toMatchObject([
      { source: 'a', target: 'b', sourceHandle: 'output:url', targetHandle: 'input:image' },
      { source: 'a', target: 'b', sourceHandle: 'output:成本价', targetHandle: 'input:cost' },
    ])
    expect(fromFlow('x', {}, graph.nodes, graph.edges).edges).toHaveLength(1)
  })
})

const def = (quick?: string[]): WorkflowDef => ({
  name: 'w',
  inputs: {},
  nodes: [{ id: 'a', task: 'sheet-terms.yaml', join: 'all', inputs: { book: 'x.xlsx' }, ...(quick ? { quick } : {}), x: 10, y: 20 }],
  edges: [],
})

describe('toFlow and fromFlow', () => {
  it('round-trips a node without quick to the same text, so opening a workflow is not an edit', () => {
    const d = def()
    const { nodes, edges } = toFlow(d)
    expect(nodes[0].data.quick).toBeUndefined()
    expect(JSON.stringify(fromFlow(d.name, d.inputs, nodes, edges))).toBe(JSON.stringify(d))
  })

  it('round-trips pinned names, in the order the server writes them', () => {
    const d = def(['tab', 'book'])
    const { nodes, edges } = toFlow(d)
    expect(nodes[0].data.quick).toEqual(['tab', 'book'])
    const back = fromFlow(d.name, d.inputs, nodes, edges)
    expect(JSON.stringify(back)).toBe(JSON.stringify(d))
    expect(Object.keys(back.nodes[0])).toEqual(['id', 'task', 'join', 'inputs', 'quick', 'x', 'y'])
  })

  it('keeps an empty list: nothing pinned is different from automatic', () => {
    const d = def([])
    const { nodes, edges } = toFlow(d)
    expect(nodes[0].data.quick).toEqual([])
    expect(fromFlow(d.name, d.inputs, nodes, edges).nodes[0].quick).toEqual([])
  })
})

describe('quickInputs', () => {
  it('shows the workbook and tab choices when nothing was pinned yet', () => {
    expect(quickInputs(declared, undefined).map((d) => d.name)).toEqual(['book', 'tab'])
  })

  it('shows exactly the pinned inputs, in the pinned order, and skips names the task no longer has', () => {
    expect(quickInputs(declared, ['limit', 'gone', 'book']).map((d) => d.name)).toEqual(['limit', 'book'])
    expect(quickInputs(declared, [])).toEqual([])
  })

  it('also shows an automatic field bound to a workflow input or an upstream result, in declared order', () => {
    const values = { book: 'x.xlsx', limit: '{{input.n}}' }
    expect(quickInputs(declared, undefined, values).map((d) => d.name)).toEqual(['book', 'tab', 'limit'])
    const fromUpstream = { book: 'x.xlsx', columns: '{{clean.first.col}}' }
    expect(quickInputs(declared, undefined, fromUpstream).map((d) => d.name)).toEqual(['book', 'tab', 'columns'])
  })

  it('ignores values once inputs are pinned explicitly', () => {
    expect(quickInputs(declared, ['book'], { limit: '{{input.n}}' }).map((d) => d.name)).toEqual(['book'])
  })
})

describe('togglePinned', () => {
  it('pins one more input after the automatic ones, in the task\'s own order', () => {
    expect(togglePinned(declared, undefined, 'limit')).toEqual(['book', 'tab', 'limit'])
    expect(togglePinned(declared, undefined, 'columns')).toEqual(['book', 'tab', 'columns'])
  })

  it('unpins an input that is shown, whether automatic or pinned', () => {
    expect(togglePinned(declared, undefined, 'tab')).toEqual(['book'])
    expect(togglePinned(declared, ['book', 'limit'], 'limit')).toEqual(['book'])
  })

  it('can unpin the last one, leaving an explicit empty list', () => {
    expect(togglePinned(declared, ['limit'], 'limit')).toEqual([])
  })

  it('unpinning a field bound to a workflow input, shown automatically, yields an explicit list without it', () => {
    const values = { book: 'x.xlsx', limit: '{{input.n}}' }
    expect(togglePinned(declared, undefined, 'limit', values)).toEqual(['book', 'tab'])
  })
})

describe('visibleInputs', () => {
  // book -> tab -> columns, plus a plain input with no `of` chain.
  it('hides a field until its "of" parent has a value, revealing the chain step by step', () => {
    expect(visibleInputs(declared, declared, {}, {}).map((d) => d.name)).toEqual(['book', 'limit'])
    expect(visibleInputs(declared, declared, { book: 'x.xlsx' }, { book: 'x.xlsx' }).map((d) => d.name)).toEqual(['book', 'tab', 'limit'])
    expect(
      visibleInputs(declared, declared, { book: 'x.xlsx' }, { book: 'x.xlsx', tab: 'Sheet1' }).map((d) => d.name),
    ).toEqual(['book', 'tab', 'columns', 'limit'])
  })

  it('hides a field whose raw value is an upstream result, even once its parent is ready', () => {
    const values = { book: 'x.xlsx', tab: 'Sheet1', columns: '{{clean.first.col}}' }
    const resolved = { book: 'x.xlsx', tab: 'Sheet1', columns: '{{clean.first.col}}' }
    expect(visibleInputs(declared, declared, values, resolved).map((d) => d.name)).toEqual(['book', 'tab', 'limit'])
  })

  it('keeps a field bound to a workflow input visible: a person can still edit it here', () => {
    const values = { book: 'x.xlsx', tab: 'Sheet1', columns: '{{input.cols}}' }
    const resolved = { book: 'x.xlsx', tab: 'Sheet1', columns: '["a"]' }
    expect(visibleInputs(declared, declared, values, resolved).map((d) => d.name)).toEqual(['book', 'tab', 'columns', 'limit'])
  })
})

describe('paramNameOf', () => {
  it('reads the name out of a workflow input reference', () => {
    expect(paramNameOf('{{input.book}}')).toBe('book')
    expect(paramNameOf(' {{input.rows}} ')).toBe('rows')
  })

  it('rejects anything that is not exactly one workflow input reference', () => {
    expect(paramNameOf('')).toBeNull()
    expect(paramNameOf('plain text')).toBeNull()
    expect(paramNameOf('{{clean.first.rowsFile}}')).toBeNull()
    expect(paramNameOf('prefix {{input.book}}')).toBeNull()
  })
})

describe('resolvedValues', () => {
  const params: InputSpecs = { book: { default: 'x.xlsx' }, tab: {} }
  it('replaces a workflow-input reference with that input\'s default', () => {
    expect(resolvedValues({ book: '{{input.book}}' }, params)).toEqual({ book: 'x.xlsx' })
  })

  it('resolves to an empty string when the input has no default', () => {
    expect(resolvedValues({ tab: '{{input.tab}}' }, params)).toEqual({ tab: '' })
  })

  it('leaves upstream references and plain text untouched', () => {
    expect(resolvedValues({ a: '{{clean.first.x}}', b: 'literal' }, params)).toEqual({ a: '{{clean.first.x}}', b: 'literal' })
  })
})

describe('setParamDefault', () => {
  it('accepts the bundled spreadsheet keyword picker workflow', () => {
    expect(parseWorkflowText(readFileSync('workflows/maozi-flow.json', 'utf8')).ok).toBe(true)
  })
  it('accepts the bundled image follow-sell workflow', () => {
    expect(parseWorkflowText(readFileSync('workflows/image-follow-sell.json', 'utf8')).ok).toBe(true)
  })
  const specs = (): InputSpecs => ({
    book: { pick: 'workbook', default: 'x.xlsx' },
    tab: { pick: 'worksheet', of: 'book', default: 'Sheet1' },
    cols: { pick: 'columns', of: 'tab', default: '["a"]' },
    shop: { pick: 'shop', default: 's1' },
    wh: { pick: 'warehouse', of: 'shop', default: NO_WAREHOUSE },
    limit: { default: '10' },
    rows: { pick: 'rows', of: 'tab', default: '[2,5]' },
  })

  it('sets a default and does not modify the input', () => {
    const s = specs()
    const next = setParamDefault(s, 'limit', '20')
    expect(next.limit.default).toBe('20')
    expect(s.limit.default).toBe('10')
  })

  it('deletes the default on an empty text', () => {
    expect(setParamDefault(specs(), 'limit', '').limit.default).toBeUndefined()
  })

  it('clears defaults chosen from the changed input, recursively', () => {
    const next = setParamDefault(specs(), 'book', 'y.xlsx')
    expect(next.book.default).toBe('y.xlsx')
    expect(next.tab.default).toBeUndefined()
    expect(next.cols.default).toBeUndefined()
  })

  it('keeps "no warehouse" when the shop it depends on changes', () => {
    const next = setParamDefault(specs(), 'shop', 's2')
    expect(next.shop.default).toBe('s2')
    expect(next.wh.default).toBe(NO_WAREHOUSE)
  })

  it('leaves unrelated inputs alone', () => {
    const next = setParamDefault(specs(), 'limit', '20')
    expect(next.book.default).toBe('x.xlsx')
    expect(next.shop.default).toBe('s1')
  })

  it('resets a dependent "rows" pick to "all" instead of clearing its default', () => {
    const next = setParamDefault(specs(), 'book', 'y.xlsx')
    expect(next.rows.default).toBe('all')
  })

  it('retains column defaults to match against the next worksheet', () => {
    const s = { ...specs(), nameCol: { pick: 'column' as const, of: 'tab', default: '产品名称' } }
    expect(setParamDefault(s, 'book', 'y.xlsx').nameCol.default).toBe('产品名称')
  })

  it('resets selected keywords to all when their source columns change', () => {
    const s = { ...specs(), terms: { pick: 'terms' as const, of: 'cols', default: '["a"]' } }
    expect(setParamDefault(s, 'cols', '["b"]').terms.default).toBe('all')
  })
})

describe('withInput', () => {
  it('sets a value without touching the original', () => {
    const base = { book: 'x.xlsx' }
    expect(withInput(base, 'tab', 'Sheet1')).toEqual({ book: 'x.xlsx', tab: 'Sheet1' })
    expect(base).toEqual({ book: 'x.xlsx' })
  })

  it('removes the input on empty text, so the task default applies', () => {
    expect(withInput({ book: 'x.xlsx', tab: 'Sheet1' }, 'tab', '')).toEqual({ book: 'x.xlsx' })
  })

  it('starts from the cleared values when dependents were dropped', () => {
    const values = { book: 'x.xlsx', tab: 'Sheet1', columns: '["a"]' }
    expect(withInput(values, 'book', 'y.xlsx', { book: 'x.xlsx' })).toEqual({ book: 'y.xlsx' })
  })
})
