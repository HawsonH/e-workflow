import { type Connection, type OnEdgesChange, type OnNodesChange, ReactFlowProvider, useReactFlow } from '@xyflow/react'
import { ExternalLink, History, LayoutGrid, PanelLeft, PanelRight, Pencil, Pin, PinOff, Play, Plus, RotateCcw, Save, Square, Trash2, X } from 'lucide-react'
import { type MutableRefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, ApiError, type EdgeWhen, fmtDuration, fmtTime, type InputInfo, type InputSpecs, isActive, type NodeState, type TaskInfo, type WorkflowInfo, type WorkflowRun } from '../api'
import type { Shared } from '../App'
import { Dialog, errorText, StatusTag } from '../ui'
import { useEvents } from '../useEvents'
import { LAST_WORKFLOW_KEY, recall, remember, WF_LEFT_OPEN_KEY, WF_RIGHT_OPEN_KEY } from '../memory'
import { ReviewPanel, timeLeft } from './ReviewPanel'
import { Board, FIT, RunBoard, styleEdge, TASK_DRAG_MIME, WHEN } from './WorkflowBoard'
import { InputsEditor, missingStartInputs, ParamsEditor } from './WorkflowInputs'
import { valueProblem } from './TypedInput'
import { autoLayout, bindingProblems, canConnect, edgeId, fieldEdges, portBinding, type FlowEdge, type FlowNode, freeSlot, fromFlow, type NodeFace, nodeIdFor, paramNameOf, quickInputs, setParamDefault, type TaskNodeData, toFlow, togglePinned, upstreamIds, withInput } from './workflowGraph'
import { refText } from '../../../server/src/bindings'
import { withoutDependents } from './SheetPicker'

const NAME_OK = /^[\w\u4e00-\u9fa5][\w.\u4e00-\u9fa5-]{0,79}$/
const SWITCH_WARNING = '当前工作流有未保存的修改，仍要切换吗？'

export function WorkflowsPage({ go, toast, arg: file, refreshRuns }: Shared) {
  const [list, setList] = useState<WorkflowInfo[]>([])
  const [listed, setListed] = useState(false)
  const [tasks, setTasks] = useState<TaskInfo[]>([])
  const [allRuns, setAllRuns] = useState<WorkflowRun[]>([])
  const [retainedRuns, setRetainedRuns] = useState<string[]>(() => {
    try { const ids: unknown = JSON.parse(recall('webspider.openWorkflowRuns') ?? '[]'); return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [] } catch { return [] }
  })
  const [openRun, setOpenRun] = useState<{ file: string; id: string; request: number } | null>(null)
  const [creating, setCreating] = useState(false)
  const [leftOpen, setLeftOpen] = useState(() => recall(WF_LEFT_OPEN_KEY) !== '0')
  const dirtyRef = useRef(false)

  const reload = useCallback(async () => {
    try {
      setList(await api.workflows())
      setListed(true)
    } catch (e) {
      toast(errorText(e), true)
    }
  }, [toast])

  useEffect(() => {
    void reload()
    api.tasks().then(setTasks).catch(() => undefined)
  }, [reload])
  const reloadActive = useCallback(() => {
    api.workflowRuns(undefined, 200).then((runs) => {
      setAllRuns(runs)
      setRetainedRuns((old) => [...new Set([...old, ...runs.filter((run) => isActive(run.status)).map((run) => run.id)])])
    }).catch(() => undefined)
  }, [])
  useEffect(() => { remember('webspider.openWorkflowRuns', JSON.stringify(retainedRuns)) }, [retainedRuns])
  useEffect(reloadActive, [reloadActive])
  useEvents({ onWorkflow: reloadActive, onReconnect: reloadActive })

  // Coming back with no workflow chosen reopens the one that was open last; a file that is gone is forgotten.
  useEffect(() => {
    if (!listed) return
    if (file !== null) {
      if (list.some((w) => w.file === file)) remember(LAST_WORKFLOW_KEY, file)
      return
    }
    const last = recall(LAST_WORKFLOW_KEY)
    if (last === null) return
    if (list.some((w) => w.file === last)) location.replace(`#/workflows/${encodeURIComponent(last)}`)
    else remember(LAST_WORKFLOW_KEY, null)
  }, [listed, list, file])

  const leave = () => !dirtyRef.current || window.confirm(SWITCH_WARNING)
  const visibleRuns = allRuns.filter((run) => isActive(run.status))

  const create = async (base: string) => {
    const f = `${base}.json`
    if (list.some((w) => w.file.toLowerCase() === f.toLowerCase())) return toast(`${f} 已存在`, true)
    try {
      await api.saveWorkflow(f, { name: base, inputs: {}, nodes: [], edges: [] })
      setCreating(false)
      await reload()
      go('workflows', f)
    } catch (e) {
      toast(errorText(e), true)
    }
  }

  const toggleLeft = () => {
    const next = !leftOpen
    setLeftOpen(next)
    remember(WF_LEFT_OPEN_KEY, next ? '1' : '0')
  }

  return (
    <>
      <div className="bar">
        <button className="btn icon" onClick={toggleLeft} title={leftOpen ? '收起工作流列表' : '展开工作流列表'} aria-label="切换工作流列表">
          <PanelLeft size={15} />
        </button>
        <h1>工作流</h1>
        <span className="grow" />
        <button className="btn" onClick={() => leave() && setCreating(true)}>
          <Plus size={15} /> 新建工作流
        </button>
      </div>
      <div className="content flush">
        <div className={`split${leftOpen || file === null ? '' : ' collapsed'}`}>
          <div className="side" hidden={!leftOpen && file !== null}>
            {visibleRuns.length > 0 && <div className="wf-active-list">
              <div className="wf-active-heading">工作流运行 <span>{visibleRuns.length}</span></div>
              {visibleRuns.map((run) => <button key={run.id} className="wf-active-run" onClick={() => { if (run.workflow_file !== file && !leave()) return; setOpenRun((prev) => ({ file: run.workflow_file, id: run.id, request: (prev?.request ?? 0) + 1 })); if (run.workflow_file !== file) go('workflows', run.workflow_file) }}>
                <span className={`wf-active-dot ${run.status}`} />
                <span className="wf-active-name">{run.workflow_name}<small>{fmtTime(run.created_at)}</small></span>
                <StatusTag status={run.status} />
              </button>)}
            </div>}
            {list.length === 0 && <div className="empty">还没有工作流，点击“新建工作流”。</div>}
            {list.map((w) => (
              <button
                key={w.file}
                className="row"
                aria-current={w.file === file}
                onClick={() => w.file !== file && leave() && go('workflows', w.file)}
              >
                <span className="name">{w.name ?? w.file}</span>
                {w.valid ? <span className="tag">{w.nodes} 个节点</span> : <span className="tag bad">有误</span>}
              </button>
            ))}
          </div>
          {file === null ? (
            <div className="empty">选择左侧工作流进行编辑，或新建一个。</div>
          ) : (
            <ReactFlowProvider key={file}>
              <Canvas
                file={file}
                tasks={tasks}
                dirtyRef={dirtyRef}
                go={go}
                toast={toast}
                refreshRuns={refreshRuns}
                onChanged={() => void reload()}
                openRunId={openRun?.file === file ? openRun.id : null}
                openRunRequest={openRun?.file === file ? openRun.request : 0}
                onExitRun={(id) => setRetainedRuns((old) => old.filter((item) => item !== id))}
                onStartedRun={(run) => { setAllRuns((old) => [run, ...old.filter((item) => item.id !== run.id)]); setRetainedRuns((old) => [...new Set([...old, run.id])]) }}
              />
            </ReactFlowProvider>
          )}
        </div>
      </div>
      {creating && <NewWorkflow onCancel={() => setCreating(false)} onCreate={(n) => void create(n)} />}
    </>
  )
}

function NewWorkflow({ onCancel, onCreate }: { onCancel: () => void; onCreate: (base: string) => void }) {
  const [name, setName] = useState('')
  const base = name.trim().replace(/\.json$/i, '')
  const valid = NAME_OK.test(base)
  return (
    <Dialog
      title="新建工作流"
      onClose={onCancel}
      actions={
        <>
          <button className="btn" onClick={onCancel}>
            取消
          </button>
          <button className="btn primary" disabled={!valid} onClick={() => onCreate(base)}>
            创建
          </button>
        </>
      }
    >
      <label>
        名称（保存为 workflows 目录下的 .json）
        <input
          className="field"
          autoFocus
          value={name}
          placeholder="例如 daily-crawl"
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && valid && onCreate(base)}
        />
      </label>
    </Dialog>
  )
}

interface CanvasProps {
  file: string
  tasks: TaskInfo[]
  dirtyRef: MutableRefObject<boolean>
  go: Shared['go']
  toast: Shared['toast']
  refreshRuns: Shared['refreshRuns']
  onChanged: () => void
  openRunId: string | null
  openRunRequest: number
  onExitRun: (id: string) => void
  onStartedRun: (run: WorkflowRun) => void
}

function Canvas({ file, tasks, dirtyRef, go, toast, refreshRuns, onChanged, openRunId, openRunRequest, onExitRun, onStartedRun }: CanvasProps) {
  const { fitView } = useReactFlow<FlowNode, FlowEdge>()
  const [loaded, setLoaded] = useState(false)
  const [loadErrors, setLoadErrors] = useState<string[] | null>(null)
  const [name, setName] = useState('')
  const [params, setParams] = useState<InputSpecs>({})
  const [nodes, setNodes] = useState<FlowNode[]>([])
  const [edges, setEdges] = useState<FlowEdge[]>([])
  const [saved, setSaved] = useState('')
  const [runs, setRuns] = useState<WorkflowRun[]>([])
  const [viewId, setViewId] = useState<string | null>(null)
  const [viewSel, setViewSel] = useState<string | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [reviewNode, setReviewNode] = useState<string | null>(null)
  const [rightOpen, setRightOpen] = useState(() => recall(WF_RIGHT_OPEN_KEY) !== '0')
  const [taskSearch, setTaskSearch] = useState('')
  const [starting, setStarting] = useState(false)
  const startLock = useRef(false)
  const [selectedBinding, setSelectedBinding] = useState<string | null>(null)
  const seq = useRef(0)

  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const [r, rs] = await Promise.all([api.workflow(file), api.workflowRuns(file, 200)])
        if (!alive) return
        const flow = toFlow(r.workflow)
        setName(r.workflow.name)
        setParams(r.workflow.inputs ?? {})
        setNodes(flow.nodes)
        setEdges(flow.edges)
        setSaved(JSON.stringify(fromFlow(r.workflow.name, r.workflow.inputs ?? {}, flow.nodes, flow.edges)))
        setRuns(rs)
        const remembered = recall(`webspider.workflowView.${file}`)
        const selected = rs.find((x) => x.id === openRunId) ?? (remembered ? rs.find((x) => x.id === remembered) : undefined) ?? (remembered === 'edit' ? undefined : rs.find((x) => isActive(x.status)))
        if (selected) setViewId(selected.id)
        setLoaded(true)
      } catch (e) {
        if (alive) setLoadErrors(e instanceof ApiError && e.details?.length ? [e.message, ...e.details] : [errorText(e)])
      }
    })()
    return () => {
      alive = false
    }
  }, [file])

  useEffect(() => { if (openRunId) { setViewId(openRunId); setViewSel(null) } }, [openRunId, openRunRequest])
  useEffect(() => { if (loaded) remember(`webspider.workflowView.${file}`, viewId ?? 'edit') }, [file, loaded, viewId])

  const reloadRuns = useCallback(async () => {
    const mine = ++seq.current
    try {
      const rs = await api.workflowRuns(file, 200)
      if (mine === seq.current) setRuns(rs)
    } catch {
      // The next event or reconnect refreshes again.
    }
  }, [file])
  useEvents({ onWorkflow: () => void reloadRuns(), onReconnect: () => void reloadRuns() })

  const taskInfo = useMemo(() => new Map(tasks.map((t) => [t.file, t])), [tasks])
  const listingTasks = useMemo(() => new Set(tasks.filter((t) => t.listing).map((t) => t.file)), [tasks])
  const taskMeta = useCallback(
    (task: string) => ({ title: taskInfo.get(task)?.name ?? task, description: taskInfo.get(task)?.description ?? null, outputs: taskInfo.get(task)?.outputs ?? [] }),
    [taskInfo],
  )
  const toggleRight = () => {
    setRightOpen((o) => {
      remember(WF_RIGHT_OPEN_KEY, o ? '0' : '1')
      return !o
    })
  }
  const def = useMemo(() => fromFlow(name.trim(), params, nodes, edges), [name, params, nodes, edges])
  /** One input changed from a node face or the side panel; the inputs chosen from it are cleared with it. */
  const setNodeInput = useCallback((id: string, declared: InputInfo[], name: string, text: string, dropDependents: boolean) => {
    setNodes((ns) =>
      ns.map((n) =>
        n.id === id
          ? { ...n, data: { ...n.data, inputs: withInput(n.data.inputs, name, text, dropDependents ? withoutDependents(name, declared, n.data.inputs) : n.data.inputs) } }
          : n,
      ),
    )
  }, [])
  /** What a node face shows: the pinned inputs of its task. Read-only when looking at a run. */
  const faceFor = useCallback(
    (id: string, task: string, quick: string[] | undefined, inputs: Record<string, string>, readOnly: boolean): NodeFace | undefined => {
      const declared = taskInfo.get(task)?.inputs ?? []
      const infos = quickInputs(declared, quick, inputs)
      return {
        infos,
        all: declared,
        params,
        readOnly,
        onInput: (n, text, dropDependents) => {
          // A field bound to a workflow input (`{{input.x}}`) keeps the binding: editing it changes that
          // input's default instead of the node's own stored value.
          const bound = paramNameOf(inputs[n] ?? '')
          if (bound) setParams((ps) => setParamDefault(ps, bound, text))
          else setNodeInput(id, declared, n, text, dropDependents)
        },
        onError: (t) => toast(t, true),
      }
    },
    [taskInfo, params, setParams, setNodeInput, toast],
  )
  const runFace = useCallback(
    (id: string, task: string, quick: string[] | undefined, inputs: Record<string, string>) => faceFor(id, task, quick, inputs, true),
    [faceFor],
  )
  const dirty = loaded && JSON.stringify(def) !== saved
  useEffect(() => {
    dirtyRef.current = dirty
    return () => {
      dirtyRef.current = false
    }
  }, [dirty, dirtyRef])

  const nameProblem = def.name === '' ? '请填写工作流名称' : def.name.length > 80 ? '名称最长 80 个字符' : /[\\/]/.test(def.name) ? '名称不能包含斜杠' : null
  // Errors block "运行": the workflow cannot even be wired up (bad name, no nodes, a dangling reference).
  // Warnings do not: a node's own task may be missing or misconfigured, but that only fails that node when its turn comes; the rest of the workflow still runs.
  const { errors, warnings } = useMemo(() => {
    const errs: string[] = []
    const warns: string[] = []
    if (nameProblem) errs.push(nameProblem)
    if (nodes.length === 0) errs.push('还没有节点，从右侧选择任务添加')
    const known = new Set(nodes.map((n) => n.id))
    for (const n of nodes) {
      const t = taskInfo.get(n.data.task)
      if (!t) warns.push(`节点 ${n.id}：任务 ${n.data.task} 不存在，运行到它时会失败`)
      else if (!t.valid) warns.push(`节点 ${n.id}：任务 ${n.data.task} 配置有误${t.errors[0] ? `（${t.errors[0]}）` : ''}，运行到它时会失败`)
      else {
        for (const d of t.inputs) {
          if (d.required && (n.data.inputs[d.name] ?? '').trim() === '') warns.push(`节点 ${n.id}：输入 ${d.name} 必填，运行到它时会失败`)
          const wrong = valueProblem(d, n.data.inputs[d.name] ?? '')
          if (wrong) warns.push(`节点 ${n.id}：输入 ${d.name}：${wrong}，运行到它时会失败`)
        }
      }
      errs.push(...bindingProblems({ id: n.id, inputs: n.data.inputs }, upstreamIds(edges, n.id), known, params))
    }
    return { errors: errs, warnings: warns }
  }, [nameProblem, nodes, edges, taskInfo, params])
  const problems = useMemo(() => [...errors, ...warnings], [errors, warnings])

  const shownNodes = useMemo(
    () =>
      nodes.map((n) => ({
        ...n,
        data: {
          ...n.data,
          missing: !taskInfo.has(n.data.task),
          ...taskMeta(n.data.task),
          face: faceFor(n.id, n.data.task, n.data.quick, n.data.inputs, false),
        },
      })),
    [nodes, taskInfo, taskMeta, faceFor],
  )
  const shownEdges = useMemo(() => [...edges, ...fieldEdges(nodes, edges)].map((e) => styleEdge(e)), [edges, nodes])

  const fitSoon = useCallback(() => {
    window.setTimeout(() => void fitView({ ...FIT, duration: 200 }), 40)
  }, [fitView])

  const onNodesChange = useCallback<OnNodesChange<FlowNode>>((c) => setNodes((ns) => c.applyTo(ns)), [])
  const onEdgesChange = useCallback<OnEdgesChange<FlowEdge>>((c) => setEdges((es) => c.applyTo(es)), [])
  const onConnect = useCallback((c: Connection) => {
    const source = c.sourceHandle ?? '', target = c.targetHandle ?? ''
    const pairExists = edges.some((e) => e.source === c.source && e.target === c.target)
    if (!pairExists && !canConnect(edges, c.source, c.target)) return
    if (source.startsWith('output:') && target.startsWith('input:')) {
      const output = source.slice(7), input = target.slice(6)
      const value = output === 'runId' || output === 'count' ? refText(c.source, output) : refText(c.source, 'all', output)
      setNodes((ns) => ns.map((n) => n.id === c.target ? { ...n, data: { ...n.data, inputs: { ...n.data.inputs, [input]: value } } } : n))
    } else if (source !== 'control-out' || target !== 'control-in' || pairExists) return
    if (!pairExists) setEdges((es) => [...es, { id: edgeId(c.source, c.target), source: c.source, target: c.target, sourceHandle: 'control-out', targetHandle: 'control-in', data: { when: 'success' } }])
  }, [edges])
  const isValidConnection = useCallback((c: { source: string; target: string; sourceHandle?: string | null; targetHandle?: string | null }) => {
    const validPorts = (c.sourceHandle === 'control-out' && c.targetHandle === 'control-in') || (!!c.sourceHandle?.startsWith('output:') && !!c.targetHandle?.startsWith('input:'))
    return validPorts && (edges.some((e) => e.source === c.source && e.target === c.target) || canConnect(edges, c.source, c.target))
  }, [edges])

  const addNode = (task: string, position?: { x: number; y: number }) => {
    const id = nodeIdFor(task, new Set(nodes.map((n) => n.id)))
    // A click selects the new node so its properties show right away; a drag-drop leaves selection alone
    // so the side panel keeps showing "添加节点" for dropping more tasks in a row.
    const dropped = position !== undefined
    const node: FlowNode = { id, type: 'task', position: position ?? freeSlot(nodes), data: { task, join: 'all', inputs: {} }, selected: !dropped }
    setNodes((ns) => [...(dropped ? ns : ns.map((n) => ({ ...n, selected: false }))), node])
    setEdges((es) => es.map((e) => ({ ...e, selected: false })))
    fitSoon()
  }
  const patchNode = (id: string, d: Partial<TaskNodeData>) =>
    setNodes((ns) => ns.map((n) => (n.id === id ? { ...n, data: { ...n.data, ...d } } : n)))
  const patchEdge = (id: string, when: EdgeWhen) => setEdges((es) => es.map((e) => (e.id === id ? { ...e, data: { when } } : e)))
  const removeNode = (id: string) => {
    setNodes((ns) => ns.filter((n) => n.id !== id))
    setEdges((es) => es.filter((e) => e.source !== id && e.target !== id))
  }
  const removeEdge = (id: string) => setEdges((es) => es.filter((e) => e.id !== id))
  const onDropTask = (task: string, position: { x: number; y: number }) => addNode(task, position)
  /** The "+" corner button: open the right panel and show "添加节点" (clearing any current selection). */
  const openAddPanel = () => {
    setRightOpen(true)
    setNodes((ns) => ns.map((n) => ({ ...n, selected: false })))
    setEdges((es) => es.map((e) => ({ ...e, selected: false })))
  }

  const save = async (): Promise<boolean> => {
    try {
      await api.saveWorkflow(file, def)
      setSaved(JSON.stringify(def))
      toast('已保存')
      onChanged()
      return true
    } catch (e) {
      toast(errorText(e), true)
      return false
    }
  }

  const start = async () => {
    if (startLock.current) return
    startLock.current = true
    setStarting(true)
    try {
    // Launch right away with whatever is already set on the node faces and the workflow's own defaults.
    // A required input with no default yet is a reason to stop, not a dialog: point at the node to fix instead.
    const missing = missingStartInputs(params)
    if (missing.length > 0) {
      toast(`还没有默认值：${missing.map((i) => i.name).join('、')}。在左侧“工作流的输入”里补上默认值再运行`, true)
      return
    }
    if (dirty && !(await save())) return
    await launch({})
    } finally {
      startLock.current = false
      setStarting(false)
    }
  }

  const launch = async (inputs: Record<string, string>) => {
    try {
      const r = await api.startWorkflowRun({ file, inputs })
      onStartedRun(r)
      seq.current++
      setRuns((rs) => [r, ...rs.filter((x) => x.id !== r.id)])
      setViewId(r.id)
      setViewSel(null)
      refreshRuns()
    } catch (e) {
      toast(errorText(e), true)
    }
  }

  const cancel = async (id: string) => {
    try {
      const r = await api.cancelWorkflowRun(id)
      setRuns((rs) => rs.map((x) => (x.id === r.id ? r : x)))
    } catch (e) {
      toast(errorText(e), true)
    }
  }

  const removeRun = async (r: WorkflowRun) => {
    if (!window.confirm(`删除这次工作流运行记录？\n${r.id}\n各节点的任务运行记录会保留。`)) return
    try {
      await api.deleteWorkflowRun(r.id)
      if (viewId === r.id) setViewId(null)
      void reloadRuns()
    } catch (e) {
      toast(errorText(e), true)
    }
  }

  const rerun = async (run: WorkflowRun, node: string, downstream: boolean) => {
    try {
      const r = await api.rerunWorkflowNode(run.id, node, downstream)
      onStartedRun(r)
      seq.current++
      setRuns((rs) => rs.map((x) => (x.id === r.id ? r : x)))
      setViewId(r.id)
      setViewSel(node)
      refreshRuns()
    } catch (e) {
      toast(errorText(e), true)
    }
  }

  const removeWorkflow = async () => {
    if (!window.confirm(`删除工作流 ${file}？运行记录会保留。`)) return
    try {
      await api.deleteWorkflow(file)
      dirtyRef.current = false
      remember(LAST_WORKFLOW_KEY, null)
      onChanged()
      go('workflows')
    } catch (e) {
      toast(errorText(e), true)
    }
  }

  if (loadErrors) {
    return (
      <div className="editor">
        <div className="bar">
          <strong className="mono">{file}</strong>
          <span className="grow" />
          <button className="btn danger" onClick={() => void removeWorkflow()}>
            <Trash2 size={15} /> 删除此文件
          </button>
        </div>
        <div className="problems" style={{ maxHeight: 'none', flex: 1 }}>
          {loadErrors.map((m, i) => (
            <div key={i}>{m}</div>
          ))}
        </div>
      </div>
    )
  }
  if (!loaded) return <div className="empty">加载中…</div>

  const viewRun = viewId ? runs.find((r) => r.id === viewId) : undefined
  const running = viewRun ? isActive(viewRun.status) : false
  const selNodes = nodes.filter((n) => n.selected)
  const selEdges = edges.filter((e) => e.selected)
  const selNode = selNodes.length === 1 && selEdges.length === 0 ? selNodes[0] : undefined
  const selEdge = selEdges.length === 1 && selNodes.length === 0 ? selEdges[0] : undefined
  const selectedDataEdge = selectedBinding ? fieldEdges(nodes, edges).find((e) => e.id === selectedBinding) : undefined
  const runNode = viewRun && viewSel ? viewRun.nodes.find((n) => n.id === viewSel) : undefined
  const waiting = viewRun ? viewRun.nodes.filter((n) => n.review) : []
  const waitingReview = waiting.filter((n) => n.review?.kind !== 'annotate')
  const waitingAnnotate = waiting.filter((n) => n.review?.kind === 'annotate')
  const reviewing = viewRun && reviewNode ? viewRun.nodes.find((n) => n.id === reviewNode && n.run_id) : undefined
  const sources = (id: string) =>
    upstreamIds(edges, id).map((u) => {
      const n = nodes.find((x) => x.id === u)
      return { node: u, fields: (n ? taskInfo.get(n.data.task)?.outputs : undefined) ?? [] }
    })

  return (
    <div
      className="editor"
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 's') {
          e.preventDefault()
          if (!viewRun && dirty && !nameProblem) void save()
        }
      }}
    >
      <div className="bar wf-bar">
        {viewRun ? (
          <>
            <strong>{viewRun.workflow_name}</strong>
            <StatusTag status={viewRun.status} />
            <span className="muted">{fmtTime(viewRun.created_at)}</span>
            <span className="grow" />
            {waitingAnnotate.length > 0 && (
              <button
                className="btn warn"
                onClick={() => waitingAnnotate[0].run_id && go('annotate', waitingAnnotate[0].run_id)}
                title="有行在等你标注同款"
              >
                本批待标注 {waitingAnnotate.reduce((s, n) => s + (n.review?.pending ?? 0), 0)} 行 / 共{' '}
                {waitingAnnotate.reduce((s, n) => s + (n.review?.total ?? 0), 0)} 个商品
              </button>
            )}
            {waitingReview.length > 0 && (
              <button className="btn warn" onClick={() => setReviewNode(waitingReview[0].id)} title="有商品在等你决定">
                待复核 {waitingReview.reduce((s, n) => s + (n.review?.pending ?? 0), 0)} 条
              </button>
            )}
            {running && (
              <button className="btn danger" onClick={() => void cancel(viewRun.id)}>
                <Square size={14} /> 取消运行
              </button>
            )}
            <button className="btn" onClick={() => { if (!running) onExitRun(viewRun.id); setViewId(null); setViewSel(null) }}>
              <Pencil size={15} /> {running ? '返回编辑' : '退出运行视图'}
            </button>
            <button className="btn" onClick={() => setHistoryOpen(true)}>
              <History size={15} /> 历史运行
            </button>
            <button className="btn icon" onClick={toggleRight} title={rightOpen ? '收起侧栏' : '展开侧栏'} aria-label={rightOpen ? '收起侧栏' : '展开侧栏'}>
              <PanelRight size={15} />
            </button>
          </>
        ) : (
          <>
            <input className="field wf-name" aria-label="工作流名称" value={name} onChange={(e) => setName(e.target.value)} />
            <span className="mono muted wf-file">{file}</span>
            {dirty && <span className="tag warn">未保存</span>}
            <span className="grow" />
            <button
              className="btn"
              onClick={() => {
                setNodes((ns) => autoLayout(ns, edges))
                fitSoon()
              }}
              disabled={nodes.length === 0}
              title="按连线方向自动排列"
            >
              <LayoutGrid size={15} /> 整理
            </button>
            <button className="btn icon danger" onClick={() => void removeWorkflow()} title="删除工作流" aria-label="删除工作流">
              <Trash2 size={15} />
            </button>
            <button className="btn" onClick={() => void save()} disabled={!dirty || nameProblem !== null}>
              <Save size={15} /> 保存
            </button>
            <button className="btn" onClick={() => setHistoryOpen(true)} title="查看这个工作流的历史运行">
              <History size={15} /> 历史运行
              {runs.some((r) => isActive(r.status)) && <span className="tag warn">进行中</span>}
            </button>
          <button className="btn primary" onClick={() => void start()} disabled={starting || errors.length > 0}>
              <Play size={15} /> {starting ? '正在启动…' : '运行'}
            </button>
            <button className="btn icon" onClick={toggleRight} title={rightOpen ? '收起侧栏' : '展开侧栏'} aria-label={rightOpen ? '收起侧栏' : '展开侧栏'}>
              <PanelRight size={15} />
            </button>
          </>
        )}
      </div>

      <div className={`wf-body${rightOpen ? '' : ' right-collapsed'}`}>
        {viewRun ? (
          <RunBoard
            key={viewRun.id}
            run={viewRun}
            sel={viewSel}
            onSelect={(id) => {
              setViewSel(id)
              setRightOpen(true)
              // A yellow node asks for a person: clicking it opens the review, or the annotate page for a priceMatch node.
              const review = id ? viewRun.nodes.find((n) => n.id === id)?.review : null
              if (review?.kind === 'annotate') {
                const runId = viewRun.nodes.find((n) => n.id === id)?.run_id
                if (runId) go('annotate', runId)
              } else if (id && review) setReviewNode(id)
            }}
            taskMeta={taskMeta}
            faceOf={runFace}
          />
        ) : (
          <Board
            nodes={shownNodes}
            edges={shownEdges}
            editable
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            isValidConnection={isValidConnection}
            onEdgeClick={(id) => { setSelectedBinding(id.startsWith('binding:') ? id : null); setNodes((ns) => ns.map((n) => ({ ...n, selected: false }))); setRightOpen(true) }}
            onNodeClick={() => { setSelectedBinding(null); setRightOpen(true) }}
            onPaneClick={() => setSelectedBinding(null)}
            onAdd={openAddPanel}
            onDropTask={onDropTask}
          />
        )}
        <aside className="wf-side" aria-label="工作流侧栏" hidden={!rightOpen}>
          {viewRun ? (
            <section className="wf-sec">
              <h3>节点详情</h3>
              {runNode ? (
                <>
                  {runNode.review?.kind === 'annotate' ? (
                    <button className="btn warn" onClick={() => runNode.run_id && go('annotate', runNode.run_id)}>
                      打开标注（本批待标注 {runNode.review.pending} 行 / 共 {runNode.review.total} 个商品）
                    </button>
                  ) : runNode.review && (
                    <button className="btn warn" onClick={() => setReviewNode(runNode.id)}>
                      打开复核（{runNode.review.pending} 条待决定）
                    </button>
                  )}
                  <RunNodeDetail node={runNode} go={go} />
                  <RerunControl
                    run={viewRun}
                    node={runNode}
                    listing={listingTasks.has(runNode.task)}
                    downstreamCount={downstreamOf(viewRun, runNode.id).length}
                    onRerun={(downstream) => void rerun(viewRun, runNode.id, downstream)}
                    go={go}
                  />
                </>
              ) : (
                <div className="muted">点击画布中的节点查看结果。</div>
              )}
            </section>
          ) : (
            <>
              {!selNode && !selEdge && !selectedDataEdge && (
                <>
                  <section className="wf-sec">
                    <h3>添加节点</h3>
                    <input className="field" aria-label="搜索节点" placeholder="搜索节点或任务" value={taskSearch} onChange={(e) => setTaskSearch(e.target.value)} />
                    {tasks.length === 0 ? (
                      <div className="muted">tasks 目录里还没有任务。</div>
                    ) : (
                      <div className="wf-picks">
                        {tasks.filter((t) => (t.name + ' ' + t.file + ' ' + (t.description ?? '')).toLowerCase().includes(taskSearch.toLowerCase())).map((t) => (
                          <button
                            key={t.file}
                            className="wf-pick"
                            draggable
                            onDragStart={(e) => e.dataTransfer.setData(TASK_DRAG_MIME, t.file)}
                            onClick={() => addNode(t.file)}
                            title={`添加 ${t.file}，也可拖拽到画布`}
                          >
                            <Plus size={14} />
                            <span className="wf-pick-text">
                              <span className="wf-pick-name">{t.name ?? t.file}</span>
                              <span className="muted mono">{t.file}</span>
                            </span>
                            {!t.valid && <span className="tag bad">有误</span>}
                          </button>
                        ))}
                      </div>
                    )}
                  </section>
                  <section className="wf-sec">
                    <h3>工作流输入</h3>
                    <ParamsEditor value={params} onChange={setParams} />
                  </section>
                </>
              )}
              {(selNode || selEdge || selectedDataEdge) && (
                <section className="wf-sec">
                  <h3>{selNode ? '节点属性' : '连线属性'}</h3>
                {selectedDataEdge && !selNode ? (() => {
                  const input = selectedDataEdge.targetHandle?.slice(6) ?? ''
                  const value = nodes.find((n) => n.id === selectedDataEdge.target)?.data.inputs[input] ?? ''
                  const binding = portBinding(value)
                  if (!binding) return null
                  return <div className="wf-form">
                    <div>{binding.node} · {binding.field || binding.mode} → {selectedDataEdge.target} · {input}</div>
                    {(binding.mode === 'all' || binding.mode === 'first') && <label>取值方式<select className="field" value={binding.mode} onChange={(e) => setNodes((ns) => ns.map((n) => n.id === selectedDataEdge.target ? { ...n, data: { ...n.data, inputs: { ...n.data.inputs, [input]: refText(binding.node, e.target.value as 'all' | 'first', binding.field) } } } : n))}><option value="all">全部（逗号分隔文本）</option><option value="first">第一条</option></select></label>}
                    <button className="btn danger" onClick={() => { setNodes((ns) => ns.map((n) => n.id === selectedDataEdge.target ? { ...n, data: { ...n.data, inputs: withInput(n.data.inputs, input, '') } } : n)); setSelectedBinding(null) }}><Trash2 size={15} /> 解除数据绑定</button>
                  </div>
                })() : null}
                {selNode ? (
                  <div className="wf-form">
                    <div className="mono">{selNode.id}</div>
                    <label>
                      任务
                      <select className="field" value={selNode.data.task} onChange={(e) => patchNode(selNode.id, { task: e.target.value })}>
                        {!taskInfo.has(selNode.data.task) && <option value={selNode.data.task}>{selNode.data.task}（不存在）</option>}
                        {tasks.map((t) => (
                          <option key={t.file} value={t.file}>
                            {t.name ?? t.file}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      开始条件
                      <select className="field" value={selNode.data.join} onChange={(e) => patchNode(selNode.id, { join: e.target.value as 'all' | 'any' })}>
                        <option value="all">等所有连线都满足</option>
                        <option value="any">任意一条满足即可</option>
                      </select>
                    </label>
                    <div className="wf-subhead">输入</div>
                    <InputsEditor
                      task={taskInfo.get(selNode.data.task)}
                      values={selNode.data.inputs}
                      sources={sources(selNode.id)}
                      params={Object.keys(params)}
                      onChange={(v) => patchNode(selNode.id, { inputs: v })}
                      pinned={quickInputs(taskInfo.get(selNode.data.task)?.inputs ?? [], selNode.data.quick, selNode.data.inputs).map((d) => d.name)}
                      onPin={(name) =>
                        patchNode(selNode.id, {
                          quick: togglePinned(taskInfo.get(selNode.data.task)?.inputs ?? [], selNode.data.quick, name, selNode.data.inputs),
                        })
                      }
                    />
                    {(taskInfo.get(selNode.data.task)?.outputs.length ?? 0) > 0 && (
                      <div className="muted">
                        输出字段：<span className="mono">{taskInfo.get(selNode.data.task)?.outputs.join('、')}</span>
                      </div>
                    )}
                    <button className="btn danger" onClick={() => removeNode(selNode.id)}>
                      <Trash2 size={15} /> 删除节点
                    </button>
                  </div>
                ) : selEdge ? (
                  <div className="wf-form">
                    <div className="mono">
                      {selEdge.source} → {selEdge.target}
                    </div>
                    <label>
                      触发条件
                      <select className="field" value={selEdge.data?.when ?? 'success'} onChange={(e) => patchEdge(selEdge.id, e.target.value as EdgeWhen)}>
                        {(Object.keys(WHEN) as EdgeWhen[]).map((w) => (
                          <option key={w} value={w}>
                            {WHEN[w].hint}
                          </option>
                        ))}
                      </select>
                    </label>
                    <button className="btn danger" onClick={() => removeEdge(selEdge.id)}>
                      <Trash2 size={15} /> 删除连线
                    </button>
                  </div>
                ) : null}
                </section>
              )}
            </>
          )}
        </aside>
      </div>

      {viewRun ? (
        viewRun.error ? (
          <div className="problems">
            <div>{viewRun.error}</div>
          </div>
        ) : !running ? <div className="wf-complete-notice" role="status">{viewRun.status === 'succeeded' ? '运行已完成，节点结果会保留在画布上。' : '运行已结束，节点结果会保留在画布上。'} 点击“退出运行视图”返回编辑。</div> : null
      ) : (
        <div className={`problems${errors.length > 0 ? '' : warnings.length > 0 ? ' warn' : ' good'}`}>
          {problems.length === 0 ? <div>可以运行</div> : problems.map((p, i) => <div key={i}>{p}</div>)}
        </div>
      )}
      {historyOpen && (
        <HistoryDialog
          runs={runs}
          current={viewId}
          onPick={(id) => {
            setViewId(id)
            setViewSel(null)
            setHistoryOpen(false)
          }}
          onRemove={(r) => void removeRun(r)}
          onClose={() => setHistoryOpen(false)}
        />
      )}
      {reviewing?.run_id && (
        <Dialog
          title={`复核 ${reviewing.id}`}
          wide
          onClose={() => setReviewNode(null)}
          actions={
            <button className="btn" onClick={() => setReviewNode(null)}>
              关闭
            </button>
          }
        >
          <ReviewPanel runId={reviewing.run_id} />
        </Dialog>
      )}
    </div>
  )
}

const HINT: Partial<Record<NodeState['status'], string>> = {
  pending: '等待上游节点结束。',
  skipped: '上游结果不满足连线条件，这个节点没有执行。',
}

/** Ids of the nodes behind `id` in a run's own definition, in definition order. */
function downstreamOf(run: WorkflowRun, id: string): string[] {
  const seen = new Set<string>([id])
  const todo = [id]
  while (todo.length > 0) {
    const at = todo.pop() as string
    for (const e of run.definition.edges) {
      if (e.from === at && !seen.has(e.to)) {
        seen.add(e.to)
        todo.push(e.to)
      }
    }
  }
  return run.definition.nodes.map((n) => n.id).filter((n) => n !== id && seen.has(n))
}

/**
 * Rerun one node of a finished run, using the inputs the run was started with and the output its upstream
 * nodes already produced. Nodes that list products for real ask for a clear confirmation first.
 */
function RerunControl({
  run,
  node,
  listing,
  downstreamCount,
  onRerun,
  go,
}: {
  run: WorkflowRun
  node: NodeState
  listing: boolean
  downstreamCount: number
  onRerun: (downstream: boolean) => void
  go: Shared['go']
}) {
  const [downstream, setDownstream] = useState(false)
  const busy = isActive(run.status)
  const reason = busy ? '工作流还在运行，结束或取消后才能重跑节点。' : node.status === 'pending' ? '这个节点还没有执行过。' : ''
  const confirmRerun = () => {
    const what = downstream && downstreamCount > 0 ? `节点 ${node.id} 和它后面的 ${downstreamCount} 个节点` : `节点 ${node.id}`
    const warn = listing
      ? `\n\n注意：${node.id} 会真实提交毛子ERP上架，无法撤回。已上架的 SKU 会被识别并跳过，不会重复提交。`
      : ''
    if (!window.confirm(`重新运行${what}？\n沿用这次运行的参数和上游节点已有的输出。${warn}`)) return
    onRerun(downstream)
  }
  return (
    <div className="wf-data">
      <div className="wf-subhead">重跑</div>
      {downstreamCount > 0 && (
        <label className="pick-opt">
          <input type="checkbox" checked={downstream} disabled={busy} onChange={(e) => setDownstream(e.target.checked)} />
          <span>同时重跑后面的 {downstreamCount} 个节点</span>
        </label>
      )}
      <button className={`btn${listing ? ' danger' : ''}`} disabled={!!reason} title={reason || undefined} onClick={confirmRerun}>
        <RotateCcw size={15} /> 重跑此节点
      </button>
      {reason && <div className="muted">{reason}</div>}
      {!reason && listing && <div className="warn-text">这个节点会真实上架，重跑前会再确认一次。</div>}
      {(node.earlier?.length ?? 0) > 0 && (
        <div className="wf-earlier">
          <div className="muted">之前的运行（{node.earlier?.length}）</div>
          {[...(node.earlier ?? [])].reverse().map((id) => (
            <button key={id} className="btn sm" onClick={() => go('runs', id)} title="查看这次旧运行的结果与日志">
              <ExternalLink size={13} /> <span className="mono">{id}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/** Every run of this workflow, newest first. A run waiting on a person is marked so it can be found from the editor. */
function HistoryDialog({
  runs,
  current,
  onPick,
  onRemove,
  onClose,
}: {
  runs: WorkflowRun[]
  current: string | null
  onPick: (id: string) => void
  onRemove: (r: WorkflowRun) => void
  onClose: () => void
}) {
  const now = Date.now()
  return (
    <Dialog
      title="历史运行"
      onClose={onClose}
      actions={
        <button className="btn" onClick={onClose}>
          关闭
        </button>
      }
    >
      {runs.length === 0 ? (
        <div className="muted">还没有运行过。</div>
      ) : (
        <div className="wf-runs history">
          {runs.map((r) => {
            const pending = r.nodes.reduce((s, n) => s + (n.review?.pending ?? 0), 0)
            const left = timeLeft(r.nodes.find((n) => n.review)?.review?.deadline, now)
            return (
              <div key={r.id} className="wf-run" aria-current={r.id === current ? 'true' : undefined}>
                <button className="wf-run-main" onClick={() => onPick(r.id)}>
                  <StatusTag status={r.status} />
                  <span className="muted">{fmtTime(r.created_at)}</span>
                  <span className="muted">{fmtDuration(r.started_at ?? r.created_at, r.finished_at)}</span>
                  {pending > 0 && <span className="tag warn">待复核 {pending}{left ? `，剩余 ${left}` : ''}</span>}
                </button>
                <button
                  className="btn sm icon danger"
                  disabled={isActive(r.status)}
                  onClick={() => onRemove(r)}
                  title="删除这条记录"
                  aria-label="删除这条记录"
                >
                  <Trash2 size={13} />
                </button>
              </div>
            )
          })}
        </div>
      )}
    </Dialog>
  )
}

function RunNodeDetail({ node, go }: { node: NodeState; go: Shared['go'] }) {
  const given = Object.entries(node.inputs ?? {})
  const out = node.output
  return (
    <div className="wf-form">
      <div className="wf-result">
        <span className="mono">{node.id}</span>
        <StatusTag status={node.status} />
      </div>
      <div className="muted mono">{node.task}</div>
      {HINT[node.status] && <div className="muted">{HINT[node.status]}</div>}
      {node.run_id && (
        <div className="wf-facts">
          <span>
            <b>{node.items}</b> 条数据
          </span>
          <span className={node.errors > 0 ? 'bad-text' : undefined}>
            <b>{node.errors}</b> 个错误
          </span>
          <span>
            用时 <b>{fmtDuration(node.started_at, node.finished_at)}</b>
          </span>
        </div>
      )}
      {node.error && <div className="bad-text wf-error">{node.error}</div>}
      {given.length > 0 && (
        <div className="wf-data">
          <div className="wf-subhead">输入</div>
          {given.map(([k, v]) => (
            <div key={k} className="wf-kv">
              <span className="mono muted">{k}</span>
              <span className="wf-val">{v}</span>
            </div>
          ))}
        </div>
      )}
      {out && (
        <div className="wf-data">
          <div className="wf-subhead">输出 · {out.count} 条</div>
          {out.count === 0 && <div className="muted">没有收集到数据。</div>}
          {out.rows.map((row, i) => (
            <div key={i} className="wf-row-card">
              {Object.entries(row).map(([k, v]) => (
                <div key={k} className="wf-kv">
                  <span className="mono muted">{k}</span>
                  <span className="wf-val">{Array.isArray(v) ? v.join(', ') : (v ?? '')}</span>
                </div>
              ))}
            </div>
          ))}
          {out.count > out.rows.length && <div className="muted">只显示前 {out.rows.length} 条，完整数据在任务运行结果里。</div>}
        </div>
      )}
      {node.run_id && (
        node.task === 'sheet-merge.yaml' && node.status === 'succeeded' && typeof out?.rows[0]?.file === 'string' && (
          <a className="btn primary" href={'/api/runs/' + encodeURIComponent(node.run_id) + '/artifacts/downloads/' + encodeURIComponent(out.rows[0].file)}>
            <ExternalLink size={15} /> 下载整合表格
          </a>
        )
      )}
      {node.run_id && (
        <button className="btn" onClick={() => go('runs', node.run_id as string)}>
          <ExternalLink size={15} /> 查看结果与日志
        </button>
      )}
    </div>
  )
}
