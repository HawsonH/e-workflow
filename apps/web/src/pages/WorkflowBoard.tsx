import {
  Background,
  BackgroundVariant,
  type Connection,
  Controls,
  Handle,
  MarkerType,
  type NodeProps,
  type OnEdgesChange,
  type OnNodesChange,
  Position,
  ReactFlow,
  useReactFlow,
  useUpdateNodeInternals,
  useEdges,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { ChevronDown, ChevronUp, Link2, Plus, Upload } from 'lucide-react'
import { type DragEvent, useEffect, useMemo, useState } from 'react'
import type { EdgeWhen, NodeStatus, WorkflowRun } from '../api'
import { Tip } from '../ui'
import { PickControl, usePickEnv } from './PickControls'
import { useSheetDrop } from './SheetPicker'
import { TypedField } from './TypedInput'
import { OzonFiltersEditor } from './OzonFilters'
import { fieldEdges, portBinding, type FlowEdge, type FlowNode, type NodeFace, paramNameOf, resolvedValues, toFlow, visibleInputs } from './workflowGraph'

/** Drag payload MIME for "drag a task from the side panel onto the canvas". Kept off the browser's
 *  own file-drag types so it never collides with the node face's .xlsx drop target. */
export const TASK_DRAG_MIME = 'application/x-webspider-task'

export const WHEN: Record<EdgeWhen, { label: string; hint: string; color: string }> = {
  success: { label: '成功时', hint: '成功时：上游成功后继续', color: '#1a7f4b' },
  failure: { label: '失败时', hint: '失败时：上游失败后继续', color: '#c0302b' },
  always: { label: '结束后', hint: '结束后：无论成败都继续', color: '#697386' },
}

const SETTLED = new Set<NodeStatus>(['succeeded', 'failed', 'cancelled', 'skipped'])

function fires(when: EdgeWhen, upstream: NodeStatus): boolean {
  if (when === 'success') return upstream === 'succeeded'
  if (when === 'failure') return upstream === 'failed'
  return upstream === 'succeeded' || upstream === 'failed'
}

/** Colour and label an edge by its condition. With a run, edges that did not fire are dimmed and live ones animate. */
export function styleEdge(e: FlowEdge, upstream?: NodeStatus): FlowEdge {
  if (e.id.startsWith('binding:')) return { ...e, animated: false, style: { stroke: '#b66a2a', strokeWidth: 2 }, labelStyle: { fontSize: 10, fill: '#7e491e' }, labelBgStyle: { fill: '#fff9ed', fillOpacity: 0.95 }, labelBgPadding: [4, 2], labelBgBorderRadius: 3 }
  const { label, color } = WHEN[e.data?.when ?? 'success']
  const dim = upstream !== undefined && SETTLED.has(upstream) && !fires(e.data?.when ?? 'success', upstream)
  return {
    ...e,
    label,
    animated: upstream === 'running',
    markerEnd: { type: MarkerType.ArrowClosed, color },
    style: { stroke: color, strokeWidth: e.selected ? 2.6 : 1.6, opacity: dim ? 0.3 : 1, strokeDasharray: dim ? '5 4' : undefined },
    labelStyle: { fontSize: 11, fill: color },
    labelBgStyle: { fill: '#ffffff', fillOpacity: 0.92 },
    labelBgPadding: [4, 2],
    labelBgBorderRadius: 4,
  }
}

/** An upstream reference (`{{node.first.field}}`): the text as-is, with a button that clears it so a real
 *  control can take over. Used on the node face, where a number or choice field bound this way still needs
 *  to show the reference text rather than collapse into its own control. */
/** The pinned inputs on a node face. `nodrag` keeps a click on a control from dragging or selecting the node.
 *  A field bound to a workflow input (`{{input.x}}`) shows that input's real control, not dead text: editing
 *  it writes the input's default through `face.onInput`, same as any other field. A field bound to an
 *  upstream result (not something a person types here) and a field whose `of` parent has no value yet are
 *  both left off the face; the side panel still shows and lets you clear them. */
function NodeControls({ face, values, node, task }: { face: NodeFace; values: Record<string, string>; node: string; task: string }) {
  const resolved = useMemo(() => resolvedValues(values, face.params), [values, face.params])
  const env = usePickEnv(face.infos, resolved)
  const set = (name: string, dropDependents: boolean) => (text: string) => face.onInput(name, text, dropDependents)
  let infos = face.infos
  if (task === 'ozon-seller-reprice.yaml' && (resolved.scope || face.all.find((i) => i.name === 'scope')?.default) === '选取一些') {
    const count = face.all.find((i) => i.name === 'maxItems')
    if (count && !infos.some((i) => i.name === 'maxItems')) infos = [...infos, count]
  }
  const shown = visibleInputs(infos, face.all, values, resolved)
  return (
    <div className="wf-node-ctl nodrag nowheel nopan" data-node={node}>
      {shown.map((info) => {
        const raw = values[info.name] ?? ''
        const boundTo = paramNameOf(raw)
        const value = resolved[info.name] ?? ''
        return (
          <div key={info.name} className="wf-node-field">
            <Tip text={info.description}>
              <span className="wf-node-label mono" title={info.label ?? info.name}>
                {info.label ?? info.name}
                {boundTo && <Link2 size={10} className="wf-node-link" aria-label={`来自工作流输入 ${boundTo}`} />}
              </span>
            </Tip>
            {face.readOnly && info.name === 'filters' && info.label === '选品筛选条件' ? (
              <OzonFiltersEditor value={value || info.default || ''} onChange={() => {}} readOnly />
            ) : face.readOnly ? (
              <span className="wf-node-value mono" title={value}>
                {value === '' ? (info.default !== null ? `默认：${info.default}` : '') : value}
              </span>
            ) : info.pick ? (
              <PickControl info={info} all={face.all} values={resolved} env={env} onChange={set(info.name, true)} />
            ) : (
              <TypedField info={info} value={value} onChange={set(info.name, false)} />
            )}
          </div>
        )
      })}
    </div>
  )
}

function TaskNode({ id, data, selected }: NodeProps<FlowNode>) {
  const face = data.face
  const [expanded, setExpanded] = useState(false)
  const [showOutputs, setShowOutputs] = useState(false)
  const [showInputs, setShowInputs] = useState(false)
  const updateInternals = useUpdateNodeInternals()
  const outputs = data.outputs ?? []
  const edges = useEdges<FlowEdge>()
  const linkedOutputs = edges.filter((e) => e.source === id && e.id.startsWith('binding:')).map((e) => (e.sourceHandle ?? '').slice(7))
  const shownOutputs = outputs.filter((field, i) => showOutputs || i < 8 || linkedOutputs.includes(field))
  useEffect(() => { updateInternals(id) }, [id, updateInternals, expanded, showOutputs, showInputs, outputs.length, face?.all.length, linkedOutputs.join('|')])
  const hasFace = face !== undefined && face.infos.length > 0
  const takesSheet = hasFace && face.infos.some((i) => i.pick === 'workbook')
  const drop = useSheetDrop(
    (file) => {
      const book = face?.infos.find((i) => i.pick === 'workbook')
      if (book) face?.onInput(book.name, file, true)
    },
    (t) => face?.onError(t),
  )
  const dropOn = takesSheet && !face?.readOnly
  const waiting = data.state?.review != null || data.state?.login != null
  const cls = [
    'wf-node',
    data.state?.status,
    data.missing && 'missing',
    selected && 'sel',
    waiting && 'needs-review',
    hasFace && 'wide',
    dropOn && 'droppable',
    dropOn && drop.over && 'drop-over',
  ]
    .filter(Boolean)
    .join(' ')
  const name = data.title ?? data.task
  return (
    <div className={cls} {...(dropOn ? drop.props : {})} title={dropOn ? '可以把表格文件拖到这个节点上' : undefined}>
      <Handle type="target" position={Position.Left} id="control-in" className="wf-control-handle" style={{ top: 18 }} />
      <div className="wf-node-head">
        <Tip text={data.description}>
          <b className="wf-node-name">{name}</b>
        </Tip>
        {dropOn && (
          <span className="wf-node-drop-badge" title="可以把表格文件拖到这个节点上">
            <Upload size={12} />
          </span>
        )}
      </div>
      {data.state?.login && <span className="tag warn">待登录：{data.state.login.label}</span>}
      <Handle type="source" position={Position.Right} id="control-out" className="wf-control-handle" style={{ top: 18 }} />
      <div className="wf-node-ports">
        <div className="wf-port-column">
          <span className="wf-port-heading">输入</span>
          {(face?.all ?? []).filter((info, i) => showInputs || i < 6 || !!portBinding(data.inputs[info.name] ?? '')).map((info) => <div className="wf-port-row wf-port-input" key={info.name} title={info.label ?? info.name}>
            <Handle type="target" position={Position.Left} id={'input:' + info.name} />
            <span>{info.label ?? info.name}</span>{portBinding(data.inputs[info.name] ?? '') && <Link2 size={10} />}
          </div>)}
          {(face?.all.length ?? 0) > 6 && <button className="wf-port-more nodrag" onClick={() => setShowInputs(!showInputs)}>{showInputs ? '收起输入' : '更多输入'}</button>}
        </div>
        <div className="wf-port-column wf-port-output-column">
          <span className="wf-port-heading">输出</span>
          {['runId', 'count', ...shownOutputs].map((field) => <div className="wf-port-row wf-port-output" key={field} title={field}>
            <span>{field === 'runId' ? '运行 ID' : field === 'count' ? '条数' : field}</span>
            <Handle type="source" position={Position.Right} id={'output:' + field} />
          </div>)}
          {outputs.length > 8 && <button className="wf-port-more nodrag" onClick={() => setShowOutputs(!showOutputs)}>{showOutputs ? '收起' : '更多输出'}</button>}
        </div>
      </div>
      {hasFace && <NodeControls face={expanded ? { ...face, infos: face.all } : face} values={data.inputs} node={id} task={data.task} />}
      {face && face.all.length > face.infos.length && <button className="wf-node-more nodrag" onClick={() => setExpanded(!expanded)}>{expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}{expanded ? '收起参数' : '更多参数'}</button>}
    </div>
  )
}

const nodeTypes = { task: TaskNode }
// In @xyflow/react 13 a bare number is pixels, so use a percentage.
export const FIT = { padding: '12%' as const, maxZoom: 1 }

interface BoardProps {
  nodes: FlowNode[]
  edges: FlowEdge[]
  editable: boolean
  onNodesChange?: OnNodesChange<FlowNode>
  onEdgesChange?: OnEdgesChange<FlowEdge>
  onConnect?: (c: Connection) => void
  isValidConnection?: (c: { source: string; target: string }) => boolean
  onNodeClick?: (id: string) => void
  onEdgeClick?: (id: string) => void
  onPaneClick?: () => void
  /** Present only in the editor: shows the "+" corner button and accepts a dragged task. */
  onAdd?: () => void
  onDropTask?: (task: string, position: { x: number; y: number }) => void
}

/** The React Flow canvas. It must sit inside a ReactFlowProvider. */
export function Board(p: BoardProps) {
  const { fitView, screenToFlowPosition } = useReactFlow<FlowNode, FlowEdge>()
  // The automatic first fit can run before the page layout settles; fit again once it has.
  useEffect(() => {
    const t = window.setTimeout(() => void fitView(FIT), 150)
    return () => window.clearTimeout(t)
  }, [fitView])
  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!p.onDropTask || !e.dataTransfer.types.includes(TASK_DRAG_MIME)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
  }
  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!p.onDropTask) return
    const task = e.dataTransfer.getData(TASK_DRAG_MIME)
    if (!task) return
    e.preventDefault()
    p.onDropTask(task, screenToFlowPosition({ x: e.clientX, y: e.clientY }))
  }
  return (
    <div className={`wf-canvas${p.editable ? '' : ' ro'}`} onDragOver={onDragOver} onDrop={onDrop}>
      <ReactFlow<FlowNode, FlowEdge>
        nodes={p.nodes}
        edges={p.edges}
        nodeTypes={nodeTypes}
        onNodesChange={p.onNodesChange}
        onEdgesChange={p.onEdgesChange}
        onConnect={p.onConnect}
        isValidConnection={p.isValidConnection}
        nodesDraggable={p.editable}
        nodesConnectable={p.editable}
        deleteKeyCode={p.editable ? ['Delete', 'Backspace'] : null}
        onNodeClick={(_, n) => p.onNodeClick?.(n.id)}
        onEdgeClick={(_, e) => p.onEdgeClick?.(e.id)}
        onPaneClick={p.onPaneClick}
        fitView
        fitViewOptions={FIT}
        minZoom={0.3}
        maxZoom={1.5}
        aria-label="工作流画布"
      >
        <Background variant={BackgroundVariant.Dots} gap={18} size={1.2} color="#cfd4de" />
        <Controls showInteractive={false} />
      </ReactFlow>
      {p.nodes.length === 0 && <div className="wf-hint">画布为空，点击右下角 + 添加节点</div>}
      {p.onAdd && (
        <button className="wf-add-fab" onClick={p.onAdd} title="添加节点" aria-label="添加节点">
          <Plus size={20} />
        </button>
      )}
    </div>
  )
}

/** Read-only view of one workflow run: the definition as it was when the run started, coloured by node status. */
export function RunBoard({
  run,
  sel,
  onSelect,
  taskMeta,
  faceOf,
}: {
  run: WorkflowRun
  sel: string | null
  onSelect: (id: string | null) => void
  /** The node face's name and hover description for a task, from the task list. */
  taskMeta?: (task: string) => { title?: string; description?: string | null; outputs?: string[] }
  /** The read-only node face for a node of this run, built from its task's inputs. */
  faceOf?: (nodeId: string, task: string, quick: string[] | undefined, inputs: Record<string, string>) => NodeFace | undefined
}) {
  // The snapshot never changes for a given run, so measured sizes live here and only the status overlay is refreshed.
  const [base, setBase] = useState<FlowNode[]>(() => toFlow(run.definition).nodes)
  const byId = useMemo(() => new Map(run.nodes.map((n) => [n.id, n])), [run.nodes])
  const nodes = useMemo<FlowNode[]>(
    () =>
      base.map((n) => {
        // What the node really ran with, not what the definition says: defaults and bound values are filled in.
        const inputs = byId.get(n.id)?.run_id ? (byId.get(n.id)?.inputs ?? n.data.inputs) : n.data.inputs
        return {
          ...n,
          selected: n.id === sel,
          data: {
            ...n.data,
            inputs,
            ...taskMeta?.(n.data.task),
            state: byId.get(n.id),
            face: faceOf?.(n.id, n.data.task, n.data.quick, inputs),
          },
        }
      }),
    [base, sel, byId, taskMeta, faceOf],
  )
  const edges = useMemo(
    () => { const graph = toFlow(run.definition); return [...graph.edges, ...fieldEdges(graph.nodes, graph.edges)].map((e) => styleEdge(e, byId.get(e.source)?.status)) },
    [run.definition, byId],
  )
  return (
    <Board
      nodes={nodes}
      edges={edges}
      editable={false}
      onNodesChange={(c) => setBase((b) => c.applyTo(b))}
      onNodeClick={onSelect}
      onEdgeClick={() => undefined}
      onPaneClick={() => onSelect(null)}
    />
  )
}
