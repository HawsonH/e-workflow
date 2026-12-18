import { existsSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { INPUT_NAME, MAX_INPUT_LENGTH, PARAM_NODE, refsIn } from './bindings'
import { describeInputs, type InputInfo, inputSpecs } from './inputs'
import { type Paths, safeFile, TASK_FILE, WORKFLOW_FILE } from './paths'
import { errMsg, HttpError } from './util'

/** When an edge lets the next node start, judged by how the previous node ended. */
export const EDGE_WHEN = ['success', 'failure', 'always'] as const
export type EdgeWhen = (typeof EDGE_WHEN)[number]

const nodeSchema = z.strictObject({
  id: z
    .string()
    .regex(/^[\w-]{1,40}$/, 'node id may only contain letters, digits, dash and underscore (max 40)')
    .refine((id) => id !== PARAM_NODE, `"${PARAM_NODE}" is reserved for workflow inputs`),
  task: z.string().regex(TASK_FILE, 'invalid task file name'),
  /** `all`: every incoming edge must fire. `any`: one is enough (merges branches). */
  join: z.enum(['all', 'any']).default('all'),
  /** Task input name -> text, which may hold {{node.first.field}} style references. */
  inputs: z.record(z.string().regex(INPUT_NAME, 'invalid input name'), z.string().max(MAX_INPUT_LENGTH)).default({}),
  /**
   * Input names shown as controls on the node itself, for values that change from run to run.
   * Absent means automatic (the console shows the spreadsheet choices); it never changes what runs.
   */
  quick: z
    .array(z.string().regex(INPUT_NAME, 'invalid input name'))
    .max(20)
    .refine((a) => new Set(a).size === a.length, 'duplicate input name')
    .optional(),
  x: z.number().default(0),
  y: z.number().default(0),
})

const edgeSchema = z.strictObject({
  from: z.string().min(1),
  to: z.string().min(1),
  when: z.enum(EDGE_WHEN).default('success'),
})

const workflowSchema = z.strictObject({
  name: z
    .string()
    .min(1)
    .max(80)
    .refine((n) => !/[\\/]/.test(n), 'must not contain slashes'),
  /** Values asked for when the run starts, used as {{input.name}}. */
  inputs: inputSpecs.default({}),
  nodes: z.array(nodeSchema).max(100),
  edges: z.array(edgeSchema).max(300).default([]),
})

export type Workflow = z.output<typeof workflowSchema>
export type WorkflowNode = Workflow['nodes'][number]
export type WorkflowEdge = Workflow['edges'][number]

export type ParseWorkflow = { ok: true; workflow: Workflow } | { ok: false; errors: string[] }

/** Ids of the nodes that are upstream of `id`: reachable by following edges backwards. */
export function upstreamOf(w: Pick<Workflow, 'edges'>, id: string): Set<string> {
  const seen = new Set<string>()
  const stack = [id]
  while (stack.length > 0) {
    const cur = stack.pop() as string
    for (const e of w.edges) {
      if (e.to === cur && !seen.has(e.from)) {
        seen.add(e.from)
        stack.push(e.from)
      }
    }
  }
  return seen
}

/** References in node inputs must be well formed and may only point at workflow inputs or upstream nodes. */
function checkBindings(w: Workflow): string[] {
  const errors: string[] = []
  for (const n of w.nodes) {
    const upstream = upstreamOf(w, n.id)
    for (const [name, text] of Object.entries(n.inputs)) {
      const at = `node ${n.id}, input "${name}"`
      const { refs, bad } = refsIn(text)
      for (const b of bad) errors.push(`${at}: ${b} is not a valid reference`)
      for (const r of refs) {
        if (r.kind === 'param') {
          if (!Object.hasOwn(w.inputs, r.field as string)) errors.push(`${at}: ${r.text} is not a declared workflow input`)
        } else if (r.node === n.id) errors.push(`${at}: ${r.text} refers to the node itself`)
        else if (!w.nodes.some((x) => x.id === r.node)) errors.push(`${at}: ${r.text} refers to unknown node "${r.node}"`)
        else if (!upstream.has(r.node)) errors.push(`${at}: ${r.text} needs a connection from ${r.node} to ${n.id}, so ${r.node} runs first`)
      }
    }
  }
  return [...new Set(errors)]
}

/** Problems that the shape check cannot see: dangling edges, duplicates, cycles. */
export function checkGraph(w: Workflow): string[] {
  const errors: string[] = []
  const ids = new Set<string>()
  for (const n of w.nodes) {
    if (ids.has(n.id)) errors.push(`nodes: duplicate id "${n.id}"`)
    ids.add(n.id)
  }
  const pairs = new Set<string>()
  w.edges.forEach((e, i) => {
    const at = `edges[${i}]`
    if (!ids.has(e.from)) errors.push(`${at}: unknown node "${e.from}"`)
    if (!ids.has(e.to)) errors.push(`${at}: unknown node "${e.to}"`)
    if (e.from === e.to) errors.push(`${at}: a node cannot connect to itself`)
    const key = `${e.from}\u0000${e.to}`
    if (pairs.has(key)) errors.push(`${at}: duplicate connection ${e.from} -> ${e.to}`)
    pairs.add(key)
  })
  if (errors.length > 0) return errors

  // Kahn's algorithm: whatever cannot be peeled off sits on, or behind, a cycle.
  const indegree = new Map<string, number>(w.nodes.map((n) => [n.id, 0]))
  for (const e of w.edges) indegree.set(e.to, (indegree.get(e.to) ?? 0) + 1)
  const ready = [...indegree].filter(([, d]) => d === 0).map(([id]) => id)
  let seen = 0
  while (ready.length > 0) {
    const id = ready.pop() as string
    seen++
    for (const e of w.edges) {
      if (e.from !== id) continue
      const d = (indegree.get(e.to) ?? 0) - 1
      indegree.set(e.to, d)
      if (d === 0) ready.push(e.to)
    }
  }
  if (seen < w.nodes.length) {
    const stuck = [...indegree].filter(([, d]) => d > 0).map(([id]) => id)
    errors.push(`edges form a cycle (involving: ${stuck.join(', ')})`)
    return errors
  }
  return checkBindings(w)
}

export function parseWorkflow(input: unknown): ParseWorkflow {
  const r = workflowSchema.safeParse(input)
  if (!r.success) {
    return {
      ok: false,
      errors: r.error.issues.map((i) => `${i.path.map(String).join('.') || '(root)'}: ${i.message}`),
    }
  }
  const errors = checkGraph(r.data)
  return errors.length > 0 ? { ok: false, errors } : { ok: true, workflow: r.data }
}

export function parseWorkflowText(text: string): ParseWorkflow {
  let doc: unknown
  try {
    doc = JSON.parse(text)
  } catch (e) {
    return { ok: false, errors: [`JSON: ${errMsg(e)}`] }
  }
  return parseWorkflow(doc)
}

export interface WorkflowInfo {
  file: string
  name: string | null
  nodes: number | null
  valid: boolean
  errors: string[]
  modifiedAt: string
  /** Values asked for when the workflow starts. */
  inputs: InputInfo[]
}

export class WorkflowLibrary {
  constructor(private paths: Paths) {}

  private pathOf(file: string): string {
    return safeFile(this.paths.workflows, file, WORKFLOW_FILE)
  }

  list(): WorkflowInfo[] {
    if (!existsSync(this.paths.workflows)) return []
    return readdirSync(this.paths.workflows)
      .filter((f) => WORKFLOW_FILE.test(f) && !/\.local-(?:backup|\d{8}-\d{6}-\d{3})\.json$/i.test(f))
      .sort()
      .map((file) => {
        const full = join(this.paths.workflows, file)
        const r = parseWorkflowText(readFileSync(full, 'utf8'))
        return {
          file,
          name: r.ok ? r.workflow.name : null,
          nodes: r.ok ? r.workflow.nodes.length : null,
          valid: r.ok,
          errors: r.ok ? [] : r.errors,
          modifiedAt: new Date(statSync(full).mtimeMs).toISOString(),
          inputs: r.ok ? describeInputs(r.workflow.inputs) : [],
        }
      })
  }

  load(file: string): Workflow {
    const p = this.pathOf(file)
    if (!existsSync(p)) throw new HttpError(404, `workflow not found: ${file}`)
    const r = parseWorkflowText(readFileSync(p, 'utf8'))
    if (!r.ok) throw new HttpError(422, `workflow ${file} is invalid`, r.errors)
    return r.workflow
  }

  /** Atomic replace so a crash cannot leave half a file. */
  write(file: string, w: Workflow): void {
    const p = this.pathOf(file)
    const tmp = `${p}.tmp`
    writeFileSync(tmp, JSON.stringify(w, null, 2) + '\n', 'utf8')
    renameSync(tmp, p)
  }

  remove(file: string): void {
    const p = this.pathOf(file)
    if (!existsSync(p)) throw new HttpError(404, `workflow not found: ${file}`)
    unlinkSync(p)
  }

  exists(file: string): boolean {
    return existsSync(this.pathOf(file))
  }
}
