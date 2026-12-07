/**
 * Value bindings between workflow nodes.
 *
 * A node input is plain text that may hold references:
 *   {{list.count}}         how many items the node `list` collected
 *   {{list.first.title}}   field "title" of its first item
 *   {{list.all.title}}     field "title" of every item, joined with ", "
 *   {{input.keyword}}      a workflow input given when the run starts
 *
 * This file imports nothing on purpose: the web console shares it to check references while editing.
 */

export const MAX_INPUT_LENGTH = 5000
/** Workflow inputs are written `{{input.name}}`, so no node may use this id. */
export const PARAM_NODE = 'input'
/** Names of task and workflow inputs. */
export const INPUT_NAME = /^[A-Za-z]\w{0,39}$/

export type RefKind = 'count' | 'first' | 'all' | 'param' | 'runId'

export interface Ref {
  /** The upstream node id, or PARAM_NODE for a workflow input. */
  node: string
  kind: RefKind
  /** Field name for first/all, input name for param, null for count. */
  field: string | null
  /** Canonical spelling, used in messages. */
  text: string
}

const REF = /\{\{([^{}]*)\}\}/g
const PARAM = /^\s*input\.([A-Za-z]\w{0,39})\s*$/
const BODY = /^\s*([\w-]{1,40})\.(count|first|all|runId)(?:\.(.+?))?\s*$/

export const REF_SYNTAX = '{{node.count}}, {{node.runId}}, {{node.first.field}}, {{node.all.field}} or {{input.name}}'

export const clip = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max)}...` : s)

export function refText(node: string, kind: RefKind, field?: string): string {
  return kind === 'param' ? `{{input.${field}}}` : `{{${node}.${kind}${field ? `.${field}` : ''}}}`
}

/** Parse the text between the braces; null when it is none of the four forms. */
export function parseRef(body: string): Ref | null {
  const p = PARAM.exec(body)
  if (p) return { node: PARAM_NODE, kind: 'param', field: p[1], text: refText(PARAM_NODE, 'param', p[1]) }
  const m = BODY.exec(body)
  if (!m) return null
  const kind = m[2] as RefKind
  const field = m[3]?.trim() || null
  // `count` takes no field; `first` and `all` need one.
  if (kind === 'count' || kind === 'runId' ? field !== null : field === null) return null
  return { node: m[1], kind, field, text: refText(m[1], kind, field ?? undefined) }
}

/** Every reference in a text, plus the `{{...}}` pieces that are not valid references. */
export function refsIn(text: string): { refs: Ref[]; bad: string[] } {
  const refs: Ref[] = []
  const bad: string[] = []
  for (const m of text.matchAll(REF)) {
    const r = parseRef(m[1])
    if (r) refs.push(r)
    else bad.push(m[0])
  }
  return { refs, bad }
}

/** Replace each reference with `value(ref)`. The replacement is never scanned again, so data cannot inject references. */
export function render(text: string, value: (ref: Ref) => string): string {
  return text.replace(REF, (whole: string, body: string) => {
    const ref = parseRef(body)
    if (!ref) throw new Error(`invalid reference ${whole}, use ${REF_SYNTAX}`)
    return value(ref)
  })
}

export type Row = Record<string, unknown>

/** What a node offers to the nodes behind it. */
export interface Upstream {
  status: string
  items: Row[]
  runId?: string | null
}

export interface BindingContext {
  params: Record<string, string>
  upstream: (node: string) => Upstream | undefined
}

const asText = (v: unknown): string => (v == null ? '' : Array.isArray(v) ? v.map((x) => String(x ?? '')).join(', ') : String(v))
const fieldsOf = (row: Row) => Object.keys(row).filter((k) => !k.startsWith('_')).join(', ') || 'none'

/** The text a reference stands for. Throws with a readable reason when there is nothing to give. */
export function valueOfRef(ref: Ref, ctx: BindingContext): string {
  if (ref.kind === 'param') {
    const name = ref.field as string
    if (!Object.hasOwn(ctx.params, name)) throw new Error(`${ref.text}: workflow input "${name}" has no value`)
    return ctx.params[name]
  }
  const up = ctx.upstream(ref.node)
  if (ref.kind === 'runId') return up?.runId ?? ''
  if (!up || up.status !== 'succeeded') {
    throw new Error(`${ref.text}: node ${ref.node} has no output (${up?.status ?? 'not found'})`)
  }
  if (ref.kind === 'count') return String(up.items.length)
  const field = ref.field as string
  if (ref.kind === 'first') {
    const row = up.items[0]
    if (!row) throw new Error(`${ref.text}: node ${ref.node} produced no items`)
    if (!Object.hasOwn(row, field)) throw new Error(`${ref.text}: node ${ref.node} has no field "${field}" (fields: ${fieldsOf(row)})`)
    return asText(row[field])
  }
  if (up.items.length > 0 && !up.items.some((r) => Object.hasOwn(r, field))) {
    throw new Error(`${ref.text}: node ${ref.node} has no field "${field}" (fields: ${fieldsOf(up.items[0])})`)
  }
  return up.items
    .map((r) => asText(r[field]))
    .filter((s) => s !== '')
    .join(', ')
}

/** Turn a node's input bindings into the values its task receives. */
export function resolveBindings(bindings: Record<string, string>, ctx: BindingContext): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, text] of Object.entries(bindings)) {
    let value: string
    try {
      value = render(text, (ref) => valueOfRef(ref, ctx))
    } catch (e) {
      throw new Error(`input "${name}": ${e instanceof Error ? e.message : String(e)}`)
    }
    if (value.length > MAX_INPUT_LENGTH) throw new Error(`input "${name}" is too long (${value.length} characters, the limit is ${MAX_INPUT_LENGTH})`)
    out[name] = value
  }
  return out
}

/** A small, bounded view of a node's output that is stored with the workflow run. */
export interface OutputPreview {
  count: number
  fields: string[]
  rows: Record<string, string | string[] | null>[]
}

const PREVIEW_ROWS = 3
const PREVIEW_CELL = 200
const FIELD_SCAN = 20

export function previewOf(items: Row[]): OutputPreview {
  const fields: string[] = []
  for (const row of items.slice(0, FIELD_SCAN)) {
    for (const k of Object.keys(row)) if (!k.startsWith('_') && !fields.includes(k)) fields.push(k)
  }
  const cell = (v: unknown): string | string[] | null =>
    v == null ? null : Array.isArray(v) ? v.slice(0, 20).map((x) => clip(String(x ?? ''), PREVIEW_CELL)) : clip(String(v), PREVIEW_CELL)
  const rows = items
    .slice(0, PREVIEW_ROWS)
    .map((row) => Object.fromEntries(Object.entries(row).filter(([k]) => !k.startsWith('_')).map(([k, v]) => [k, cell(v)])))
  return { count: items.length, fields, rows }
}
