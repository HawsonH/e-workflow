import { Pin, PinOff, Plus, Trash2, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { InputInfo, InputSpec, InputSpecs, InputType, PickKind, TaskInfo } from '../api'
import { refText } from '../../../server/src/bindings'
import { MAX_OPTIONS, typedProblem } from '../../../server/src/input-types'
import { FieldHead, PickControl, type PickEnv, usePickEnv } from './PickControls'
import { withoutDependents } from './SheetPicker'
import { isTyped, TypedField, valueProblem } from './TypedInput'
import { setParamDefault } from './workflowGraph'

const NAME_OK = /^[A-Za-z]\w{0,39}$/

interface Source {
  node: string
  fields: string[]
}

/** The references a node can insert: the count and each field of every upstream node, then the workflow inputs. */
function choices(sources: Source[], params: string[]): { label: string; value: string }[] {
  const out: { label: string; value: string }[] = []
  for (const s of sources) {
    out.push({ label: `${s.node} 的条数`, value: refText(s.node, 'count') })
    for (const f of s.fields) {
      out.push({ label: `${s.node} 第一条的 ${f}`, value: refText(s.node, 'first', f) })
      out.push({ label: `${s.node} 全部的 ${f}`, value: refText(s.node, 'all', f) })
    }
  }
  for (const p of params) out.push({ label: `工作流输入 ${p}`, value: refText('input', 'param', p) })
  return out
}

/** One row per input the node's task declares. An empty text means "use the task's default". */
export function InputsEditor({
  task,
  values,
  sources,
  params,
  onChange,
  pinned,
  onPin,
}: {
  task: TaskInfo | undefined
  values: Record<string, string>
  sources: Source[]
  params: string[]
  onChange: (v: Record<string, string>) => void
  /** Names of the inputs shown on the node itself, and the switch that pins or unpins one. */
  pinned?: string[]
  onPin?: (name: string) => void
}) {
  const declared = task?.inputs ?? []
  const stray = Object.keys(values).filter((k) => !declared.some((d) => d.name === k))
  const opts = choices(sources, params)
  const env = usePickEnv(declared, values)
  const set = (name: string, text: string, dropDependents = false) => {
    // A choice made from another one (a tab of a workbook, columns of a tab, a warehouse of a shop) means nothing once that one changes.
    const next = dropDependents ? withoutDependents(name, declared, values) : { ...values }
    if (text === '') delete next[name]
    else next[name] = text
    onChange(next)
  }
  if (!task) return null
  if (declared.length === 0 && stray.length === 0) {
    return <div className="muted">这个任务没有输入。在任务 YAML 里用 inputs 声明后，这里就能给它传值。</div>
  }
  return (
    <div className="wf-inputs">
      {declared.map((d) => (
        <InputRow
          key={d.name}
          info={d}
          all={declared}
          values={values}
          opts={opts}
          env={env}
          onChange={(t) => set(d.name, t)}
          onPick={(t) => set(d.name, t, true)}
          pinned={pinned?.includes(d.name)}
          onPin={onPin ? () => onPin(d.name) : undefined}
        />
      ))}
      {stray.map((name) => (
        <div key={name} className="wf-input stray">
          <span className="bad-text">任务没有输入 {name}</span>
          <button className="btn sm icon" title="移除这一项" aria-label={`移除 ${name}`} onClick={() => set(name, '')}>
            <X size={13} />
          </button>
        </div>
      ))}
    </div>
  )
}

function InputRow({
  info,
  all,
  values,
  opts,
  env,
  onChange,
  onPick,
  pinned,
  onPin,
}: {
  info: InputInfo
  all: InputInfo[]
  values: Record<string, string>
  opts: { label: string; value: string }[]
  env: PickEnv
  onChange: (t: string) => void
  onPick: (t: string) => void
  pinned?: boolean
  onPin?: () => void
}) {
  const value = values[info.name] ?? ''
  return (
    <div className="wf-input">
      <label>
        <span className="wf-input-head">
          <FieldHead info={info} />
          {onPin && (
            <button
              type="button"
              className={`btn sm icon${pinned ? ' primary' : ''}`}
              title={pinned ? '已显示在节点上，点击取消' : '固定到节点：在画布上直接修改这个值'}
              aria-label={pinned ? `取消固定 ${info.name}` : `固定 ${info.name} 到节点`}
              aria-pressed={!!pinned}
              onClick={(e) => {
                e.preventDefault()
                onPin()
              }}
            >
              {pinned ? <Pin size={13} /> : <PinOff size={13} />}
            </button>
          )}
        </span>
        <TypedField info={info} value={value} onChange={onChange} />
      </label>
      <PickControl info={info} all={all} values={values} env={env} onChange={onPick} />
      {opts.length > 0 && (
        <select
          className="field"
          value=""
          aria-label={`为 ${info.name} 插入引用`}
          // A number, choice or switch takes the reference as its whole value; text gets it appended.
          onChange={(e) => e.target.value && onChange(isTyped(info) ? e.target.value : value + e.target.value)}
        >
          <option value="">插入上游结果…</option>
          {opts.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      )}
    </div>
  )
}

const TYPE_NAMES: Record<InputType, string> = { text: '文本', number: '数字', choice: '选项', boolean: '开关', image: '图片' }

const PICK_NAMES: Record<PickKind, string> = {
  workbook: '表格文件',
  worksheet: '工作表',
  columns: '列',
  column: '列',
  filters: '筛选',
  rows: '行',
  terms: '关键词',
  shop: '店铺',
  warehouse: '仓库',
  sellerShop: '卖家后台店铺',
}

/** The declaration as the same shape a task's input has, so the same controls can show it. */
export function infoOf(name: string, s: InputSpec): InputInfo {
  return {
    name,
    label: s.label ?? null,
    description: s.description ?? null,
    default: s.default ?? null,
    // A `rows` pick with no default still means "all rows", so it is never blocking.
    required: s.default === undefined && s.type !== 'boolean' && s.pick !== 'rows',
    ...(s.pick ? { pick: s.pick } : {}),
    ...(s.of ? { of: s.of } : {}),
    ...(s.type ? { type: s.type } : {}),
    ...(s.options ? { options: s.options } : {}),
    ...(s.min !== undefined ? { min: s.min } : {}),
    ...(s.max !== undefined ? { max: s.max } : {}),
    ...(s.step !== undefined ? { step: s.step } : {}),
  }
}

/** The workflow inputs that block "运行" from starting right away with the saved defaults: a required one
 *  with no default, or one whose default fails `valueProblem` (e.g. a `rows` pick saved as `[]`). Empty
 *  means the run can launch immediately with no dialog. */
export function missingStartInputs(specs: InputSpecs): InputInfo[] {
  const infos = Object.entries(specs).map(([n, s]) => infoOf(n, s))
  return infos.filter((i) => (i.required && (i.default ?? '').trim() === '') || valueProblem(i, i.default ?? '') !== null)
}

/** Keep only the fields a type uses, and drop a default that no longer fits. */
function withType(s: InputSpec, type: InputType): InputSpec {
  const next: InputSpec = { ...s }
  delete next.type
  delete next.options
  delete next.min
  delete next.max
  delete next.step
  if (type === 'text') return next
  next.type = type
  if (type === 'choice') next.options = s.options ?? []
  if (next.default !== undefined && typedProblem(next, next.default) !== null) delete next.default
  return next
}

/** Numbers from a text box: empty means "not set". */
const numberOf = (t: string): number | undefined => (t.trim() === '' || !Number.isFinite(Number(t)) ? undefined : Number(t))

/** One line per option; blank lines and repeats are dropped. */
const optionsOf = (t: string): string[] => [...new Set(t.split('\n').map((l) => l.trim()).filter((l) => l !== ''))].slice(0, MAX_OPTIONS)

/** The workflow's own inputs: values that are asked for when a run starts. */
export function ParamsEditor({ value, onChange }: { value: InputSpecs; onChange: (v: InputSpecs) => void }) {
  const [draft, setDraft] = useState('')
  const names = Object.keys(value)
  // Inputs that are a choice of something (shop, warehouse, spreadsheet...) are edited with the same controls the start dialog has.
  // What they edit is the default, so the controls are given no default of their own: it is the value being chosen.
  const picks: InputInfo[] = names.map((n) => ({ ...infoOf(n, value[n]), default: null }))
  const defaults: Record<string, string> = {}
  for (const n of names) {
    const d = value[n].default
    if (d !== undefined) defaults[n] = d
  }
  const env = usePickEnv(picks, defaults)
  const taken = Object.hasOwn(value, draft)
  const ok = NAME_OK.test(draft) && !taken
  const add = () => {
    if (!ok) return
    onChange({ ...value, [draft]: {} })
    setDraft('')
  }
  const replace = (name: string, s: InputSpec) => onChange({ ...value, [name]: s })
  const patch = (name: string, p: Partial<InputSpec>) => {
    const s: InputSpec = { ...value[name], ...p }
    for (const k of Object.keys(s) as (keyof InputSpec)[]) if (s[k] === undefined || s[k] === '') delete s[k]
    replace(name, s)
  }
  const drop = (name: string) => {
    const next = { ...value }
    delete next[name]
    onChange(next)
  }
  // A default chosen from another one (a warehouse of a shop, a tab of a workbook) means nothing once that one changes.
  // "No warehouse" fits every shop, so it stays. The node face edits the same defaults the same way.
  const setDefault = (name: string, text: string) => onChange(setParamDefault(value, name, text))
  return (
    <div className="wf-inputs">
      {names.length === 0 && <div className="muted">运行前需要填的值。节点输入里用 {'{{input.名称}}'} 引用。</div>}
      {names.map((name) => (
        <ParamRow
          key={name}
          name={name}
          spec={value[name]}
          picks={picks}
          defaults={defaults}
          env={env}
          onPatch={(p) => patch(name, p)}
          onPick={(t) => setDefault(name, t)}
          onType={(t) => replace(name, withType(value[name], t))}
          onDrop={() => drop(name)}
        />
      ))}
      <div className="wf-row">
        <input
          className="field mono"
          value={draft}
          placeholder="新输入的名称"
          aria-label="新输入的名称"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && add()}
        />
        <button className="btn sm icon" title="添加输入" aria-label="添加输入" disabled={!ok} onClick={add}>
          <Plus size={14} />
        </button>
      </div>
      {draft !== '' && !ok && <div className="bad-text">{taken ? '已有同名输入' : '以字母开头，只用字母、数字、下划线'}</div>}
    </div>
  )
}

function ParamRow({
  name,
  spec,
  picks,
  defaults,
  env,
  onPatch,
  onPick,
  onType,
  onDrop,
}: {
  name: string
  spec: InputSpec
  picks: InputInfo[]
  defaults: Record<string, string>
  env: PickEnv
  onPatch: (p: Partial<InputSpec>) => void
  onPick: (t: string) => void
  onType: (t: InputType) => void
  onDrop: () => void
}) {
  const type: InputType = spec.type ?? 'text'
  const info = infoOf(name, spec)
  const pickInfo = picks.find((p) => p.name === name)
  // A choice or a switch in the middle of being edited can have a default that does not fit yet; show it instead of hiding it.
  const defaultBad = spec.default !== undefined ? valueProblem(info, spec.default) : null
  return (
    <div className="wf-input">
      <span className="wf-row">
        <b className="mono">{name}</b>
        {spec.pick && <span className="tag">{PICK_NAMES[spec.pick]}</span>}
        {type !== 'boolean' && spec.default === undefined && <span className="muted">运行时必填</span>}
        {spec.pick === undefined && (
          <select className="field type-select" value={type} aria-label={`${name} 的类型`} onChange={(e) => onType(e.target.value as InputType)}>
            {(Object.keys(TYPE_NAMES) as InputType[]).map((t) => (
              <option key={t} value={t}>
                {TYPE_NAMES[t]}
              </option>
            ))}
          </select>
        )}
        <button className="btn sm icon danger" title="删除这个输入" aria-label={`删除输入 ${name}`} onClick={onDrop}>
          <Trash2 size={13} />
        </button>
      </span>
      {spec.pick && pickInfo && (
        <>
          <PickControl info={pickInfo} all={picks} values={defaults} env={env} onChange={onPick} />
          {spec.of && (defaults[spec.of] ?? '') === '' && <span className="muted">先给 {spec.of} 选默认值；不选就留空，运行时再选</span>}
        </>
      )}
      {type === 'choice' && (
        <textarea
          className="field mono options-box"
          rows={3}
          // Kept as typed so that Enter can start a new line; the list is read when the text changes.
          defaultValue={(spec.options ?? []).join('\n')}
          placeholder="每行一个选项"
          aria-label={`${name} 的选项`}
          onChange={(e) => onPatch({ options: optionsOf(e.target.value) })}
        />
      )}
      {type === 'number' && (
        <span className="wf-row">
          <input className="field mono" inputMode="decimal" defaultValue={spec.min ?? ''} placeholder="最小值" aria-label={`${name} 的最小值`} onChange={(e) => onPatch({ min: numberOf(e.target.value) })} />
          <input className="field mono" inputMode="decimal" defaultValue={spec.max ?? ''} placeholder="最大值" aria-label={`${name} 的最大值`} onChange={(e) => onPatch({ max: numberOf(e.target.value) })} />
          <input className="field mono" inputMode="decimal" defaultValue={spec.step ?? ''} placeholder="步长" aria-label={`${name} 的步长`} onChange={(e) => onPatch({ step: numberOf(e.target.value) })} />
        </span>
      )}
      {spec.pick ? null : type === 'boolean' ? (
        <TypedField info={info} value={spec.default ?? ''} onChange={(t) => onPatch({ default: t })} label={`${name} 的默认值`} />
      ) : type === 'choice' ? (
        <>
          <select className="field" value={spec.default ?? ''} aria-label={`${name} 的默认值`} onChange={(e) => onPatch({ default: e.target.value })}>
            <option value="">无默认值（运行时必选）</option>
            {spec.default !== undefined && !(spec.options ?? []).includes(spec.default) && <option value={spec.default}>{spec.default}（不在选项里）</option>}
            {(spec.options ?? []).map((o) => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
          </select>
          {(spec.options ?? []).length === 0 && <span className="bad-text">至少要有一个选项</span>}
        </>
      ) : (
        <>
          <input
            className={`field mono${defaultBad ? ' invalid' : ''}`}
            type={type === 'number' ? 'number' : 'text'}
            step={type === 'number' ? (spec.step ?? 'any') : undefined}
            value={spec.default ?? ''}
            placeholder="默认值（留空则运行时必填）"
            aria-label={`${name} 的默认值`}
            onChange={(e) => onPatch({ default: e.target.value })}
          />
          {defaultBad && <span className="bad-text">默认值：{defaultBad}</span>}
        </>
      )}
    </div>
  )
}

