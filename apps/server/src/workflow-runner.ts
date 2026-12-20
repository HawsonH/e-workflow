import { clip, type OutputPreview, previewOf, resolveBindings, type Row, type Upstream } from './bindings'
import type { RunRow, RunStatus, Store, Trigger, WorkflowRunRow } from './db'
import { InputError, resolveValues } from './inputs'
import { type LoginNeed, loginIsReady, loginNeedsOf } from './logins'
import type { Manager } from './manager'
import { type ReviewBrief, reviewBrief } from './ozon-runner'
import type { Paths } from './paths'
import { annotationBrief } from './price-match-runner'
import type { TaskLibrary } from './tasks'
import { errMsg, HttpError, newRunId } from './util'
import type { Workflow, WorkflowEdge, WorkflowLibrary } from './workflow'

export type NodeStatus = RunStatus | 'pending' | 'skipped'

export interface NodeState {
  id: string
  task: string
  status: NodeStatus
  run_id: string | null
  items: number
  errors: number
  error: string | null
  started_at: string | null
  finished_at: string | null
  /** The values the node's task ran with (long values are shortened here; the run keeps them whole). */
  inputs: Record<string, string>
  /** A bounded preview of what the node collected. The full data is in the task run's items. */
  output: OutputPreview | null
  /** Set while the node's run waits for a person to approve or skip candidates. */
  review: ReviewBrief | null
  /** Set while the node waits for someone to log in to a site its task needs. */
  login?: LoginNeed | null
  /** Task runs this node had before it was rerun, oldest first. They stay in the run list and are linked from the console. */
  earlier?: string[]
}

export interface StartOptions {
  trigger: Trigger
  headless?: boolean
  maxPages?: number
  maxItems?: number
  /** Values for the workflow's declared inputs, used as {{input.name}}. */
  inputs?: Record<string, string>
}

/** A workflow run as the API returns it: JSON columns are already parsed. */
export interface WorkflowRunView extends Omit<WorkflowRunRow, 'definition' | 'nodes' | 'options'> {
  definition: Workflow
  nodes: NodeState[]
  options: { headless?: boolean; maxPages?: number; maxItems?: number; inputs?: Record<string, string> } | null
}

const TERMINAL = new Set<NodeStatus>(['succeeded', 'failed', 'cancelled', 'skipped'])
const isTerminal = (s: NodeStatus) => TERMINAL.has(s)
/** How often a running node's review file is looked at. */
const REVIEW_POLL_MS = 2000
/** How often a node waiting on a login is rechecked. Shares the same timer as review polling. */
const LOGIN_POLL_MS = REVIEW_POLL_MS

/** Does an edge fire, given how its upstream node ended? */
export function edgeFires(when: WorkflowEdge['when'], upstream: NodeStatus): boolean {
  if (when === 'success') return upstream === 'succeeded'
  if (when === 'failure') return upstream === 'failed'
  return upstream === 'succeeded' || upstream === 'failed'
}

type Decision = 'wait' | 'run' | 'skip'

/** Whether a pending node can start, must wait for upstream nodes, or can never start. */
export function decide(def: Workflow, id: string, statusOf: (id: string) => NodeStatus): Decision {
  const incoming = def.edges.filter((e) => e.to === id)
  if (incoming.length === 0) return 'run'
  if (incoming.some((e) => !isTerminal(statusOf(e.from)))) return 'wait'
  const fired = incoming.filter((e) => edgeFires(e.when, statusOf(e.from))).length
  const node = def.nodes.find((n) => n.id === id)
  const ok = node?.join === 'any' ? fired > 0 : fired === incoming.length
  return ok ? 'run' : 'skip'
}

/**
 * Overall result. A failed node only fails the workflow when nothing was wired to react to it
 * (no outgoing "failure" or "always" edge).
 */
export function overallStatus(def: Workflow, nodes: NodeState[], cancelled: boolean): RunStatus {
  if (cancelled) return 'cancelled'
  const handled = (id: string) => def.edges.some((e) => e.from === id && e.when !== 'success' && def.nodes.find((n) => n.id === e.to)?.task !== 'sku-record.yaml')
  if (nodes.some((n) => n.status === 'failed' && !handled(n.id))) return 'failed'
  if (nodes.some((n) => n.status === 'cancelled')) return 'cancelled'
  return 'succeeded'
}

interface Live {
  id: string
  file: string
  def: Workflow
  nodes: Map<string, NodeState>
  opts: StartOptions
  params: Record<string, string>
  cancelled: boolean
}

const SHOWN_VALUE = 300
/** How many replaced task runs a node remembers. */
const KEEP_EARLIER = 20

export function toView(row: WorkflowRunRow): WorkflowRunView {
  const nodes = (JSON.parse(row.nodes) as NodeState[]).map((n) => ({
    ...n,
    inputs: n.inputs ?? {}, output: n.output ?? null, review: n.review ?? null,
    login: n.login ?? null, earlier: n.earlier ?? [],
  }))
  const legacy = row.error?.match(/^node (.+) failed$/)
  const failedIds = new Set(legacy?.[1].split(', ') ?? [])
  const error = legacy ? failureMessage(nodes.filter((n) => n.status === 'failed' && failedIds.has(n.id))) || row.error : row.error
  return {
    ...row,
    // Runs saved before inputs existed have neither field on their nodes or in their definition.
    definition: normalize(JSON.parse(row.definition) as Workflow),
    nodes,
    error,
    options: row.options ? (JSON.parse(row.options) as WorkflowRunView['options']) : null,
  }
}

export function failureMessage(nodes: NodeState[], label: (node: NodeState) => string = (node) => node.task.replace(/\.ya?ml$/i, '')): string {
  return nodes.map((node) => `节点 ${label(node)}：${node.error?.trim() || '运行失败，未提供具体原因；请查看节点日志'}`).join('；')
}

function normalize(def: Workflow): Workflow {
  return { ...def, inputs: def.inputs ?? {}, nodes: def.nodes.map((n) => ({ ...n, inputs: n.inputs ?? {} })) }
}

const freshNode = (id: string, task: string): NodeState => ({
  id,
  task,
  status: 'pending',
  run_id: null,
  items: 0,
  errors: 0,
  error: null,
  started_at: null,
  finished_at: null,
  inputs: {},
  output: null,
  review: null,
  login: null,
})

/** The node and, when asked, every node reachable from it along the edges. */
export function reachableFrom(def: Workflow, id: string, downstream: boolean): Set<string> {
  const out = new Set<string>([id])
  if (!downstream) return out
  const todo = [id]
  while (todo.length > 0) {
    const at = todo.pop() as string
    for (const e of def.edges) {
      if (e.from === at && !out.has(e.to)) {
        out.add(e.to)
        todo.push(e.to)
      }
    }
  }
  return out
}

/**
 * Runs a workflow by queueing each node as an ordinary task run on the Manager, so concurrency,
 * the browser pool, logs and results all behave exactly as for a single task. It watches the
 * Manager's "run" events and starts downstream nodes as upstream ones finish.
 */
export class WorkflowEngine {
  private live = new Map<string, Live>()
  private byRun = new Map<string, { wf: string; node: string }>()
  private stopping = false
  private onRun = (runId: string) => this.handleRun(runId)
  private reviewTimer: NodeJS.Timeout | null = null
  private skuOwner: string | null = null

  constructor(
    private store: Store,
    private manager: Manager,
    private tasks: TaskLibrary,
    private library: WorkflowLibrary,
    private paths: Paths,
  ) {
    manager.events.on('run', this.onRun)
  }

  start(file: string, opts: StartOptions): WorkflowRunView {
    if (this.stopping) throw new HttpError(503, 'server is shutting down')
    const def = this.library.load(file)
    if (def.nodes.length === 0) throw new HttpError(422, 'workflow has no nodes')

    let params: Record<string, string>
    try {
      params = resolveValues(def.inputs, opts.inputs, 'workflow input')
    } catch (e) {
      if (e instanceof InputError) throw new HttpError(422, e.message)
      throw e
    }

    const id = newRunId(def.name)
    const nodes = new Map<string, NodeState>(def.nodes.map((n) => [n.id, freshNode(n.id, n.task)]))
    const live: Live = { id, file, def, nodes, opts, params, cancelled: false }
    this.store.insertWorkflowRun({
      id,
      workflow_file: file,
      workflow_name: def.name,
      trigger: opts.trigger,
      options: { headless: opts.headless, maxPages: opts.maxPages, maxItems: opts.maxItems, inputs: params },
      definition: def,
      nodes: [...nodes.values()],
    })
    this.live.set(id, live)
    this.watchReviews()
    this.advance(live)
    return toView(this.store.getWorkflowRun(id) as WorkflowRunRow)
  }

  /**
   * Run one node of a finished workflow run again, in place. The run is reopened with the workflow
   * and inputs it was started with (not the file as it is now), and the node reads the output its
   * upstream nodes already produced. With `downstream`, the nodes behind it run again as well.
   */
  rerunNode(id: string, nodeId: string, o: { downstream?: boolean } = {}): WorkflowRunView {
    if (this.stopping) throw new HttpError(503, 'server is shutting down')
    const row = this.store.getWorkflowRun(id)
    if (!row) throw new HttpError(404, 'workflow run not found')
    if (this.live.has(id)) throw new HttpError(409, 'the workflow run is still in progress, wait for it to finish or cancel it first')
    const view = toView(row)
    const def = view.definition
    if (!def.nodes.some((n) => n.id === nodeId)) throw new HttpError(404, `node ${nodeId} not found in this workflow run`)

    const targets = reachableFrom(def, nodeId, o.downstream === true)
    // Only the clicked node is checked here; a downstream node with a bad task fails on its own turn, same as a normal run.
    const clicked = def.nodes.find((n) => n.id === nodeId) as Workflow['nodes'][number]
    if (def.nodes.some((n) => n.task === 'sku-check.yaml') && this.tasks.exists(clicked.task)) {
      const clickedTask = this.tasks.load(clicked.task)
      if (clickedTask.steps.some((s) => s.action === 'erpList')) {
        throw new HttpError(409, '请从 SKU 数据库检查节点选择“同时重跑后面的节点”，以重新确认重复商品')
      }
    }
    const problems = this.taskProblems([clicked])
    if (problems.length > 0) throw new HttpError(422, 'node cannot run again', problems)

    const saved = new Map(view.nodes.map((n) => [n.id, n]))
    // The node starts only when its upstream nodes ended the way its connections ask for; otherwise it would just be marked skipped.
    const verdict = decide(def, nodeId, (n) => saved.get(n)?.status ?? 'pending')
    if (verdict !== 'run') {
      throw new HttpError(409, verdict === 'skip' ? `node ${nodeId} cannot run: its upstream nodes did not end the way its connections require` : `node ${nodeId} cannot run: an upstream node has not finished`)
    }
    const nodes = new Map<string, NodeState>(
      def.nodes.map((n) => {
        const old = saved.get(n.id) ?? freshNode(n.id, n.task)
        if (!targets.has(n.id)) return [n.id, old]
        const earlier = old.run_id ? [...(old.earlier ?? []), old.run_id].slice(-KEEP_EARLIER) : (old.earlier ?? [])
        return [n.id, { ...freshNode(n.id, n.task), earlier }]
      }),
    )
    const params = view.options?.inputs ?? {}
    const opts: StartOptions = {
      trigger: row.trigger,
      headless: view.options?.headless,
      maxPages: view.options?.maxPages,
      maxItems: view.options?.maxItems,
      inputs: params,
    }
    const live: Live = { id, file: row.workflow_file, def, nodes, opts, params, cancelled: false }
    this.store.reopenWorkflowRun(id, [...nodes.values()])
    this.live.set(id, live)
    this.watchReviews()
    this.advance(live)
    return toView(this.store.getWorkflowRun(id) as WorkflowRunRow)
  }

  /** Why these nodes cannot run: a missing or invalid task, an input the task does not take, or one it needs and gets no value for. */
  private taskProblems(defs: Workflow['nodes']): string[] {
    const problems: string[] = []
    for (const n of defs) {
      if (!this.tasks.exists(n.task)) problems.push(`node ${n.id}: task ${n.task} not found`)
      else {
        try {
          const t = this.tasks.load(n.task)
          for (const name of Object.keys(n.inputs)) {
            if (!Object.hasOwn(t.inputs, name)) problems.push(`node ${n.id}: task ${n.task} has no input "${name}"`)
          }
          for (const [name, spec] of Object.entries(t.inputs)) {
            if (spec.default === undefined && !Object.hasOwn(n.inputs, name)) problems.push(`node ${n.id}: input "${name}" of ${n.task} needs a value`)
          }
        } catch (e) {
          problems.push(`node ${n.id}: task ${n.task} is invalid${e instanceof HttpError && Array.isArray(e.details) ? ` (${e.details.join('; ')})` : ''}`)
        }
      }
    }
    return problems
  }

  cancel(id: string): WorkflowRunView {
    const row = this.store.getWorkflowRun(id)
    if (!row) throw new HttpError(404, 'workflow run not found')
    const live = this.live.get(id)
    if (!live) throw new HttpError(409, `workflow run is ${row.status}, nothing to cancel`)
    this.abort(live)
    return toView(this.store.getWorkflowRun(id) as WorkflowRunRow)
  }

  remove(id: string): void {
    const row = this.store.getWorkflowRun(id)
    if (!row) throw new HttpError(404, 'workflow run not found')
    if (this.live.has(id)) throw new HttpError(409, 'cancel the workflow run before deleting it')
    this.store.deleteWorkflowRun(id)
  }

  hasPending(file: string): boolean {
    return [...this.live.values()].some((l) => l.file === file)
  }

  /** Stop everything that is in flight; call before the Manager shuts down so no new node is queued. */
  shutdown(): void {
    this.stopping = true
    this.unwatchReviews()
    for (const live of [...this.live.values()]) this.abort(live)
  }

  /** Stop listening to the Manager; call after it has shut down and before the store is closed. */
  dispose(): void {
    this.manager.events.off('run', this.onRun)
    this.unwatchReviews()
  }

  /** An ozon node waits on a person while its run is still "running"; a pending node can also wait on a
   *  login. Both are rechecked on the same timer so neither needs its own loop. */
  private watchReviews(): void {
    if (this.reviewTimer || this.stopping) return
    this.reviewTimer = setInterval(() => this.pollReviews(), LOGIN_POLL_MS)
    this.reviewTimer.unref()
  }

  private unwatchReviews(): void {
    if (this.reviewTimer) clearInterval(this.reviewTimer)
    this.reviewTimer = null
  }

  private pollReviews(): void {
    if (this.live.size === 0) return this.unwatchReviews()
    for (const live of this.live.values()) {
      let changed = false
      let loginCleared = false
      for (const st of live.nodes.values()) {
        let next: ReviewBrief | null = null
        if (st.status === 'running' && st.run_id) {
          try {
            next = reviewBrief(this.manager.filesOf(st.run_id))
          } catch {
            next = null
          }
          if (!next) {
            try {
              next = annotationBrief(this.manager.filesOf(st.run_id))
            } catch {
              next = null
            }
          }
        }
        if (JSON.stringify(st.review ?? null) !== JSON.stringify(next)) {
          st.review = next
          changed = true
        }
        if (st.status === 'pending' && st.login && loginIsReady(this.paths, st.login)) {
          st.login = null
          changed = true
          loginCleared = true
        }
      }
      if (changed) this.persist(live)
      if (loginCleared || (this.skuOwner === null && [...live.nodes.values()].some((n) => n.status === 'pending' && n.task === 'sku-check.yaml'))) this.advance(live)
    }
  }

  private abort(live: Live): void {
    live.cancelled = true
    const now = new Date().toISOString()
    for (const st of live.nodes.values()) {
      if (st.status === 'pending') {
        st.status = 'cancelled'
        st.finished_at = now
        st.login = null
      } else if (st.status === 'queued' || st.status === 'running') {
        try {
          if (st.run_id) this.manager.cancel(st.run_id)
        } catch {
          /* it may have just finished; its run event will settle the node */
        }
      }
    }
    this.advance(live)
  }

  private handleRun(runId: string): void {
    const ref = this.byRun.get(runId)
    if (!ref) return
    const live = this.live.get(ref.wf)
    const st = live?.nodes.get(ref.node)
    const row = this.store.getRun(runId)
    if (!live || !st || !row) return
    const before = `${st.status}|${st.items}|${st.errors}`
    this.sync(st, row)
    if (isTerminal(st.status)) {
      this.byRun.delete(runId)
      this.capture(st)
      this.advance(live)
    } else if (before !== `${st.status}|${st.items}|${st.errors}`) {
      this.persist(live)
    }
  }

  private sync(st: NodeState, row: RunRow): void {
    st.status = row.status
    if (isTerminal(st.status)) st.review = null
    st.items = row.items
    st.errors = row.errors
    st.error = row.error
    st.started_at = row.started_at
    st.finished_at = row.finished_at
  }

  /** Start every node that is ready, skip those that can never run, and finish when nothing is left. */
  private advance(live: Live): void {
    // cancel() can finish the run from inside its own loop; later calls must not finish it twice.
    if (!this.live.has(live.id)) return
    let changed = true
    while (changed) {
      changed = false
      for (const def of live.def.nodes) {
        const st = live.nodes.get(def.id) as NodeState
        if (st.status !== 'pending' || live.cancelled) continue
        // A node already parked on a missing login is re-tried by pollReviews, not by this loop.
        if (st.login) continue
        const d = decide(live.def, def.id, (id) => (live.nodes.get(id) as NodeState).status)
        if (d === 'wait') continue
        if (d === 'skip') {
          changed = true
          st.status = 'skipped'
          st.error = '上游节点未满足执行条件，该节点未执行'
          st.finished_at = new Date().toISOString()
        } else if (this.startNode(live, st)) changed = true
      }
    }
    this.persist(live)
    if ([...live.nodes.values()].every((n) => isTerminal(n.status))) this.finish(live)
  }

  /** Starts the node's task run. Returns false without changing its status when it is parked on a missing login instead. */
  private startNode(live: Live, st: NodeState): boolean {
    try {
      const def = live.def.nodes.find((n) => n.id === st.id) as Workflow['nodes'][number]
      // A bad or missing task only fails this node; other nodes keep running and downstream decides from there.
      const problems = this.taskProblems([def])
      if (problems.length > 0) throw new Error(problems.join('; '))
      const task = this.tasks.load(st.task)
      if (task.skuCheck) {
        if (this.skuOwner && this.skuOwner !== live.id) return false
        this.skuOwner = live.id
      }
      const inputs = resolveBindings(def.inputs, { params: live.params, upstream: this.upstreamFor(live) })
      if (this.skuOwner === live.id && task.steps.some((s) => s.action === 'erpList') && inputs.source && !this.manager.filesOf(inputs.source).readItems().some((row) => /^\d+$/.test(String(row.sku ?? '')))) {
        st.status = 'skipped'
        st.error = '没有可上架的 SKU：候选未通过复核、收藏失败或已被 SKU 数据库排除'
        st.finished_at = new Date().toISOString()
        return true
      }
      if (this.skuOwner === live.id && task.steps.some((s) => s.action === 'erpList') && Object.hasOwn(inputs, 'sku') && !inputs.sku.trim()) {
        st.status = 'skipped'
        st.error = '没有可上架的 SKU：候选未通过复核、收藏失败或已被 SKU 数据库排除'
        st.finished_at = new Date().toISOString()
        return true
      }
      const need = loginNeedsOf(task)
      if (need && !loginIsReady(this.paths, need)) {
        st.login = { ...need, since: new Date().toISOString() }
        this.watchReviews()
        return false
      }
      const row = this.manager.enqueue({
        file: st.task,
        trigger: 'workflow',
        headless: live.opts.headless,
        maxPages: live.opts.maxPages,
        maxItems: live.opts.maxItems,
        inputs,
        skuSource: task.steps.some((s) => s.action === 'erpList') && this.skuOwner === live.id
          ? [...live.nodes.values()].find((n) => n.task === 'sku-check.yaml')?.run_id ?? undefined : undefined,
      })
      st.run_id = row.id
      // Show what the run really got, defaults included.
      const used = (row.options ? (JSON.parse(row.options) as { inputs?: Record<string, string> }).inputs : undefined) ?? inputs
      st.inputs = Object.fromEntries(Object.entries(used).map(([k, v]) => [k, clip(v, SHOWN_VALUE)]))
      this.byRun.set(row.id, { wf: live.id, node: st.id })
      // The run may already have started before enqueue returned.
      this.sync(st, this.store.getRun(row.id) as RunRow)
      if (isTerminal(st.status)) {
        this.byRun.delete(row.id)
        this.capture(st)
      }
      return true
    } catch (e) {
      st.status = 'failed'
      st.error = errMsg(e).split('\n')[0]
      st.finished_at = new Date().toISOString()
      return true
    }
  }

  /** What a finished node offers downstream. Items are read from disk the first time a reference needs them. */
  private upstreamFor(live: Live): (id: string) => Upstream | undefined {
    const cache = new Map<string, Row[]>()
    return (id) => {
      const st = live.nodes.get(id)
      if (!st) return undefined
      if (st.status !== 'succeeded' || !st.run_id) return { status: st.status, items: [], runId: st.run_id }
      let items = cache.get(id)
      if (!items) {
        // A deleted task run leaves no items behind; an empty list would pass for "collected nothing".
        if (!this.store.getRun(st.run_id)) throw new Error(`the task run of node ${id} was deleted, so its output is gone; run node ${id} again first`)
        items = this.manager.filesOf(st.run_id).readItems()
        cache.set(id, items)
      }
      return { status: st.status, items, runId: st.run_id }
    }
  }

  /** Keep a small preview of the node's output on the workflow run, for the console. */
  private capture(st: NodeState): void {
    if (!st.run_id) return
    try {
      st.output = previewOf(this.manager.filesOf(st.run_id).readItems())
    } catch {
      st.output = null
    }
  }

  private ordered(live: Live): NodeState[] {
    return live.def.nodes.map((n) => live.nodes.get(n.id) as NodeState)
  }

  private persist(live: Live): void {
    this.store.saveWorkflowNodes(live.id, this.ordered(live))
    this.manager.events.emit('workflow', live.id)
  }

  private finish(live: Live): void {
    if (!this.live.has(live.id)) return
    const nodes = this.ordered(live)
    const status = overallStatus(live.def, nodes, live.cancelled)
    const failed = nodes.filter((n) => n.status === 'failed' && !live.def.edges.some((e) => e.from === n.id && e.when !== 'success' && live.def.nodes.find((target) => target.id === e.to)?.task !== 'sku-record.yaml'))
    this.store.finishWorkflowRun(live.id, {
      status,
      nodes,
      error: status === 'failed' ? failureMessage(failed, (node) => {
        try { return this.tasks.load(node.task).name || node.id } catch { return node.id }
      }) : undefined,
    })
    this.live.delete(live.id)
    if (this.skuOwner === live.id) this.skuOwner = null
    for (const st of nodes) if (st.run_id) this.byRun.delete(st.run_id)
    this.manager.events.emit('workflow', live.id)
  }
}
