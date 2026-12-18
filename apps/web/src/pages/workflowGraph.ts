/**
 * Pure data shaping for the workflow editor: the canvas's node/edge shape versus the saved `WorkflowDef`,
 * what a node face shows and how editing it writes back, and the small graph utilities (layout, ids,
 * connection rules, upstream lookup) the editor page needs. Nothing here touches the DOM or React state.
 */
import type { Edge, Node } from '@xyflow/react'
import type { EdgeWhen, InputInfo, InputSpecs, NodeState, WorkflowDef } from '../api'
import { refsIn } from '../../../server/src/bindings'
import { formatRowsValue } from './rowsValue'

/** Stands in for "no warehouse chosen", a value a shop with none (or "either is fine") can still store and compare. */
export const NO_WAREHOUSE = '(none)'

/** What a canvas node stores. `missing` and `state` are filled in at render time, never saved. */
export type TaskNodeData = {
  task: string
  join: 'all' | 'any'
  /** Task input name -> text, which may hold {{node.first.field}} references. */
  inputs: Record<string, string>
  /** Input names pinned to the node face. Absent means automatic: the spreadsheet choices. */
  quick?: string[]
  missing?: boolean
  state?: NodeState
  /** Filled in at render time: what the node face shows and how it edits a value. Never saved. */
  face?: NodeFace
  /** Filled in at render time from the task list: the name shown on the node face. Never saved. */
  title?: string
  /** Filled in at render time from the task list: the hover hint on the node name, if the task declares one. */
  description?: string | null
  outputs?: string[]
}

/** The controls on a node face, handed down by the page that owns the nodes. */
export interface NodeFace {
  infos: InputInfo[]
  /** All of the task's inputs, which the choice controls need to find a parent such as the workbook of a tab. */
  all: InputInfo[]
  /** The workflow's own inputs, so a field bound to `{{input.x}}` can show and edit that input's default. */
  params: InputSpecs
  readOnly: boolean
  onInput: (name: string, text: string, dropDependents: boolean) => void
  onError: (text: string) => void
}
export type FlowNode = Node<TaskNodeData, 'task'>
export type FlowEdge = Edge<{ when: EdgeWhen }>

/** An exact upstream reference can be represented as a port connection without altering the saved format. */
export function portBinding(text: string): { node: string; field: string; mode: 'first' | 'all' | 'runId' | 'count' } | null {
  const trimmed = text.trim()
  const parsed = refsIn(trimmed)
  if (parsed.bad.length || parsed.refs.length !== 1 || parsed.refs[0].text !== trimmed) return null
  const ref = parsed.refs[0]
  if (ref.kind === 'param') return null
  return { node: ref.node, field: ref.field ?? '', mode: ref.kind }
}

export function fieldEdges(nodes: FlowNode[], dependencies: FlowEdge[]): FlowEdge[] {
  const result: FlowEdge[] = []
  const ids = new Set(nodes.map((n) => n.id))
  for (const node of nodes) for (const [name, value] of Object.entries(node.data.inputs)) {
    const binding = portBinding(value)
    if (!binding || !ids.has(binding.node) || !upstreamIds(dependencies, node.id).includes(binding.node)) continue
    const sourceHandle = binding.mode === 'runId' || binding.mode === 'count' ? 'output:' + binding.mode : 'output:' + binding.field
    result.push({ id: 'binding:' + node.id + ':' + name, source: binding.node, target: node.id, sourceHandle, targetHandle: 'input:' + name, data: { when: 'success' }, label: binding.mode === 'all' ? '全部' : binding.mode === 'first' ? '第一条' : undefined })
  }
  return result
}

// A node with controls on its face is 268px wide. Bound fields show a full control now, so cards run taller.
export const COL_W = 380
export const ROW_H = 300

/** `WorkflowDef` as the nodes and edges React Flow draws. */
export function toFlow(def: WorkflowDef): { nodes: FlowNode[]; edges: FlowEdge[] } {
  const nodes: FlowNode[] = def.nodes.map((n) => ({
    id: n.id,
    type: 'task',
    position: { x: n.x, y: n.y },
    data: { task: n.task, join: n.join, inputs: n.inputs, ...(n.quick !== undefined ? { quick: n.quick } : {}) },
  }))
  const edges: FlowEdge[] = def.edges.map((e) => ({
    id: edgeId(e.from, e.to),
    source: e.from,
    target: e.to,
    sourceHandle: 'control-out',
    targetHandle: 'control-in',
    data: { when: e.when },
  }))
  return { nodes, edges }
}

/** The canvas back to a `WorkflowDef`, in the same field order the server writes so an unedited round-trip
 *  compares equal and is not mistaken for a pending change. */
export function fromFlow(name: string, inputs: InputSpecs, nodes: FlowNode[], edges: FlowEdge[]): WorkflowDef {
  return {
    name,
    inputs,
    nodes: nodes.map((n) => ({
      id: n.id,
      task: n.data.task,
      join: n.data.join,
      inputs: n.data.inputs,
      ...(n.data.quick !== undefined ? { quick: n.data.quick } : {}),
      x: n.position.x,
      y: n.position.y,
    })),
    edges: edges.map((e) => ({ from: e.source as string, to: e.target as string, when: e.data?.when ?? 'success' })),
  }
}

/** The inputs shown on a node face: the pinned ones, or by default the spreadsheet choices plus anything bound
 *  to a workflow input or an upstream result, in the task's declared order. */
export function quickInputs(declared: InputInfo[], quick: string[] | undefined, values: Record<string, string> = {}): InputInfo[] {
  if (quick === undefined) return declared.filter((d) => d.pick === 'workbook' || d.pick === 'worksheet' || (values[d.name] ?? '').includes('{{'))
  return quick.map((name) => declared.find((d) => d.name === name)).filter((d): d is InputInfo => d !== undefined)
}

/** The pinned names with `name` switched on or off. Switching from automatic starts from what automatic showed. */
export function togglePinned(declared: InputInfo[], quick: string[] | undefined, name: string, values: Record<string, string> = {}): string[] {
  const now = quickInputs(declared, quick, values).map((d) => d.name)
  return now.includes(name) ? now.filter((n) => n !== name) : declared.map((d) => d.name).filter((n) => n === name || now.includes(n))
}

/** Whether `info`'s `of` parent (if any) has a value yet, walking the chain up. An input with no `of` is
 *  always ready. Used to reveal a node's fields step by step: a tab only once a workbook is chosen, a
 *  column only once a tab is chosen, and so on. */
function parentReady(info: InputInfo, all: InputInfo[], resolved: Record<string, string>): boolean {
  if (!info.of) return true
  const parent = all.find((i) => i.name === info.of)
  if (!parent) return true
  if ((resolved[parent.name] ?? '').trim() === '') return false
  return parentReady(parent, all, resolved)
}

/** The inputs a node face should actually render: `quickInputs`'s picks, minus a field whose `of` chain is
 *  not resolved yet (so a workbook is chosen before its tab appears, and so on) and minus a field whose raw
 *  value is an upstream result rather than something a person types here (that only belongs in the side
 *  panel). A field bound to a workflow input (`{{input.x}}`) is always shown: editing it on the node still
 *  edits something a person controls. */
export function visibleInputs(
  infos: InputInfo[],
  all: InputInfo[],
  rawValues: Record<string, string>,
  resolvedValues: Record<string, string>,
): InputInfo[] {
  return infos.filter((info) => {
    const raw = rawValues[info.name] ?? ''
    if (paramNameOf(raw) === null && isUpstreamRef(raw)) return false
    return parentReady(info, all, resolvedValues)
  })
}

/** Whether a text is exactly one reference to another node's output, e.g. `{{clean.first.rowsFile}}` (not a
 *  workflow input, which `paramNameOf` already recognizes). */
function isUpstreamRef(text: string): boolean {
  const t = text.trim()
  const { refs, bad } = refsIn(t)
  return bad.length === 0 && refs.length === 1 && t === refs[0].text && refs[0].kind !== 'param'
}

/** `specs` with one workflow input's default changed; an empty text removes the default. Dependents chosen
 *  from it (a tab of a workbook, columns of a tab, a warehouse of a shop) lose their own default too, except
 *  "no warehouse", which still fits whatever the new default is, and a `rows` pick, which resets to "all"
 *  rows rather than becoming unset (an empty `rows` default would otherwise show up as "required"). Does
 *  not modify `specs`. */
export function setParamDefault(specs: InputSpecs, name: string, text: string): InputSpecs {
  const picks: InputInfo[] = Object.keys(specs).map((n) => ({
    name: n,
    label: null,
    description: null,
    default: null,
    required: false,
    ...(specs[n].pick ? { pick: specs[n].pick } : {}),
    ...(specs[n].of ? { of: specs[n].of } : {}),
  }))
  const defaults: Record<string, string> = {}
  for (const [n, s] of Object.entries(specs)) if (s.default !== undefined) defaults[n] = s.default
  const kept = withoutDependentsOf(name, picks, defaults)
  const next: InputSpecs = {}
  for (const [n, s] of Object.entries(specs)) {
    const spec = { ...s }
    if (n === name) {
      if (text === '') delete spec.default
      else spec.default = text
    } else if (spec.default !== undefined && !(n in kept) && spec.default !== NO_WAREHOUSE && spec.pick !== 'column') {
      if (spec.pick === 'rows') spec.default = formatRowsValue('all')
      else if (spec.pick === 'terms') spec.default = 'all'
      else delete spec.default
    }
    next[n] = spec
  }
  return next
}

/** `values` without the inputs chosen from `name`, walking `of` links. Used by `setParamDefault`; `SheetPicker`
 *  exports the same logic as `withoutDependents` for node-level values, kept separate so this file has no
 *  dependency on it. */
function withoutDependentsOf(name: string, all: InputInfo[], values: Record<string, string>): Record<string, string> {
  const next = { ...values }
  const walk = (parent: string, depth: number) => {
    if (depth > 8) return
    for (const d of all) {
      if (d.of !== parent || d.name === parent) continue
      delete next[d.name]
      walk(d.name, depth + 1)
    }
  }
  walk(name, 0)
  return next
}

/** `values` with one input changed; an empty text removes it so the task's default applies. */
export function withInput(values: Record<string, string>, name: string, text: string, cleared: Record<string, string> = values): Record<string, string> {
  const next = { ...cleared }
  if (text === '') delete next[name]
  else next[name] = text
  return next
}

/** Ids of the nodes whose output a node can read: everything upstream of it. */
export function upstreamIds(edges: { source: string; target: string }[], id: string): string[] {
  const seen = new Set<string>()
  const stack = [id]
  while (stack.length > 0) {
    const cur = stack.pop() as string
    for (const e of edges) {
      if (e.target === cur && !seen.has(e.source)) {
        seen.add(e.source)
        stack.push(e.source)
      }
    }
  }
  return [...seen]
}

/** The input name a text is bound to, when it is exactly one `{{input.name}}` reference and nothing else; null otherwise. */
export function paramNameOf(text: string): string | null {
  const t = text.trim()
  const { refs, bad } = refsIn(t)
  if (bad.length > 0 || refs.length !== 1 || t !== refs[0].text) return null
  const ref = refs[0]
  return ref.kind === 'param' ? (ref.field as string) : null
}

/** A node input's text, resolved one level: a `{{input.x}}` reference becomes that input's default (or ''
 *  when it has none); anything else, including an upstream reference, is left untouched. */
export function resolvedValues(values: Record<string, string>, params: InputSpecs): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, text] of Object.entries(values)) {
    const bound = paramNameOf(text)
    out[name] = bound ? params[bound]?.default ?? '' : text
  }
  return out
}

/** A free id for a new node: the task's file name (without extension), suffixed with a number if that is taken. */
export function nodeIdFor(task: string, taken: Set<string>): string {
  const base = task.replace(/\.(ya?ml)$/i, '').replace(/[^\w-]+/g, '-') || 'node'
  if (!taken.has(base)) return base
  for (let i = 2; ; i++) {
    const id = `${base}-${i}`
    if (!taken.has(id)) return id
  }
}

/** A deterministic edge id from its endpoints, so re-deriving the same edge from a `WorkflowDef` is stable. */
export function edgeId(source: string, target: string): string {
  return `${source}=>${target}`
}

/** Whether connecting `source` to `target` is allowed: no self-loop, no duplicate, and no cycle. */
export function canConnect(edges: { source: string; target: string }[], source: string, target: string): boolean {
  if (source === target) return false
  if (edges.some((e) => e.source === source && e.target === target)) return false
  // Would `target` become reachable from itself by adding this edge? Walk forward from target to source.
  const seen = new Set<string>()
  const stack = [target]
  while (stack.length > 0) {
    const cur = stack.pop() as string
    if (cur === source) return false
    for (const e of edges) {
      if (e.source === cur && !seen.has(e.target)) {
        seen.add(e.target)
        stack.push(e.target)
      }
    }
  }
  return true
}

/** A grid position for a node dropped or added without an explicit spot: the next free slot reading left to
 *  right, wrapping into a new row every 4 columns. */
export function freeSlot(nodes: { position: { x: number; y: number } }[]): { x: number; y: number } {
  const taken = new Set(nodes.map((n) => `${n.position.x},${n.position.y}`))
  const cols = 4
  for (let i = 0; ; i++) {
    const x = 40 + (i % cols) * COL_W
    const y = 80 + Math.floor(i / cols) * ROW_H
    if (!taken.has(`${x},${y}`)) return { x, y }
  }
}

/** Lays nodes out left to right by dependency depth (how many edges separate them from a node with no
 *  incoming edge), top to bottom within a depth by their current y so manual ordering survives. */
export function autoLayout(nodes: FlowNode[], edges: { source: string; target: string }[]): FlowNode[] {
  const depth = new Map<string, number>()
  const ids = nodes.map((n) => n.id)
  const incoming = new Map(ids.map((id) => [id, edges.filter((e) => e.target === id).map((e) => e.source)]))
  const depthOf = (id: string, seen: Set<string>): number => {
    if (depth.has(id)) return depth.get(id) as number
    if (seen.has(id)) return 0 // a cycle; treat as depth 0 rather than recursing forever
    seen.add(id)
    const ins = incoming.get(id) ?? []
    const d = ins.length === 0 ? 0 : 1 + Math.max(...ins.map((p) => depthOf(p, seen)))
    depth.set(id, d)
    return d
  }
  for (const id of ids) depthOf(id, new Set())
  const byDepth = new Map<number, FlowNode[]>()
  for (const n of nodes) {
    const d = depth.get(n.id) ?? 0
    byDepth.set(d, [...(byDepth.get(d) ?? []), n])
  }
  const next: FlowNode[] = []
  for (const [d, group] of [...byDepth.entries()].sort((a, b) => a[0] - b[0])) {
    const ordered = [...group].sort((a, b) => a.position.y - b.position.y)
    ordered.forEach((n, i) => next.push({ ...n, position: { x: 40 + d * COL_W, y: 80 + i * ROW_H } }))
  }
  return next
}

/** Problems with one node's input bindings: a bad `{{...}}`, a reference to a node that is not upstream of
 *  it, or to a workflow input the workflow does not declare. */
export function bindingProblems(
  node: { id: string; inputs: Record<string, string> },
  upstream: string[],
  knownNodes: Set<string>,
  params: InputSpecs,
): string[] {
  const out: string[] = []
  const up = new Set(upstream)
  for (const [name, text] of Object.entries(node.inputs)) {
    const { refs, bad } = refsIn(text)
    for (const b of bad) out.push(`node ${node.id}: input "${name}" has an invalid reference ${b}`)
    for (const r of refs) {
      if (r.kind === 'param') {
        if (!Object.hasOwn(params, r.field as string)) out.push(`node ${node.id}: input "${name}": ${r.text} is not a declared workflow input`)
      } else if (!knownNodes.has(r.node)) {
        out.push(`node ${node.id}: input "${name}": ${r.text} refers to a node that does not exist`)
      } else if (!up.has(r.node)) {
        out.push(`node ${node.id}: input "${name}": ${r.text} refers to a node that is not upstream of it`)
      }
    }
  }
  return out
}
