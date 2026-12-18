import { KeyRound, Play, Plus, Save, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, type InputInfo, type Profile, type TaskInfo } from '../api'
import type { Shared } from '../App'
import {
  ALI1688_DETAIL_TEMPLATE,
  ALI1688_PRICE_MATCH_TEMPLATE,
  ALI1688_IMAGE_TEMPLATE,
  Dialog,
  errorText,
  OZON_IMAGE_TEMPLATE,
  OZON_SELLER_TEMPLATE,
  OZON_TEMPLATE,
  PLUGIN_TEMPLATE,
  PRICE_MATCH_TEMPLATE,
  PRICING_TEMPLATE,
  SHEET_IMAGES_TEMPLATE,
  SHEET_TEMPLATE,
  TEMPLATE,
} from '../ui'
import { normalizeTyped } from '../../../server/src/input-types'
import { LoginDialog } from './LoginDialog'
import { FieldHead, PickControl, usePickEnv } from './PickControls'
import { withoutDependents } from './SheetPicker'
import { TypedField, valueProblem } from './TypedInput'

const NAME_OK = /^[\w\u4e00-\u9fa5][\w.\u4e00-\u9fa5-]{0,79}$/

type TaskKind =
  | 'browser'
  | 'sheet'
  | 'ozon'
  | 'ozonImage'
  | 'pluginCall'
  | 'sheetImages'
  | 'priceMatch'
  | 'ali1688PriceMatch'
  | 'sheetMerge'
  | 'skuCheck'
  | 'skuRecord'
  | 'ali1688Image'
  | 'ali1688Detail'
  | 'ozonSeller'
  | 'pricing'
  | 'lotmiOrders'
  | 'orderCost'

export function TasksPage({ go, toast, refreshRuns }: Shared) {
  const [tasks, setTasks] = useState<TaskInfo[]>([])
  const [file, setFile] = useState<string | null>(null)
  const [text, setText] = useState('')
  const [saved, setSaved] = useState('')
  const [problems, setProblems] = useState<string[] | null>(null)
  const [inputs, setInputs] = useState<InputInfo[]>([])
  const [kind, setKind] = useState<TaskKind>('browser')
  const [dialog, setDialog] = useState<'new' | 'login' | 'run' | null>(null)
  const [profiles, setProfiles] = useState<Profile[]>([])
  const seq = useRef(0)

  const reload = useCallback(async () => {
    try {
      setTasks(await api.tasks())
    } catch (e) {
      toast(errorText(e), true)
    }
  }, [toast])

  useEffect(() => {
    void reload()
    api.profiles().then(setProfiles).catch(() => undefined)
  }, [reload])

  const dirty = file !== null && text !== saved

  const open = async (f: string) => {
    if (dirty && !window.confirm('当前任务有未保存的修改，仍要切换吗？')) return
    try {
      const r = await api.task(f)
      setFile(f)
      setText(r.content)
      setSaved(r.content)
      setProblems(null)
      setInputs(tasks.find((t) => t.file === f)?.inputs ?? [])
      setKind(tasks.find((t) => t.file === f)?.kind ?? 'browser')
    } catch (e) {
      toast(errorText(e), true)
    }
  }

  // Validate shortly after typing stops; ignore answers that arrive out of order.
  useEffect(() => {
    if (file === null) return
    const mine = ++seq.current
    const t = window.setTimeout(() => {
      api
        .validate(text)
        .then((r) => {
          if (mine !== seq.current) return
          setProblems(r.valid ? [] : r.errors)
          // Keep the last good list while the text is briefly invalid, so the run dialog still knows the inputs.
          if (r.valid) {
            setInputs(r.inputs ?? [])
            setKind(r.kind ?? 'browser')
          }
        })
        .catch(() => undefined)
    }, 350)
    return () => window.clearTimeout(t)
  }, [text, file])

  const save = async () => {
    if (file === null) return
    try {
      await api.saveTask(file, text)
      setSaved(text)
      toast('已保存')
      void reload()
    } catch (e) {
      toast(errorText(e), true)
    }
  }

  const remove = async () => {
    if (file === null || !window.confirm(`删除任务 ${file}？此操作不可恢复。`)) return
    try {
      await api.deleteTask(file)
      setFile(null)
      setText('')
      setSaved('')
      setProblems(null)
      void reload()
    } catch (e) {
      toast(errorText(e), true)
    }
  }

  const create = async (name: string, type: TaskKind) => {
    const f = /\.ya?ml$/i.test(name) ? name : `${name}.yaml`
    if (tasks.some((t) => t.file === f)) return toast(`${f} 已存在`, true)
    const template =
      type === 'sheet'
        ? SHEET_TEMPLATE
        : type === 'ozon'
          ? OZON_TEMPLATE
          : type === 'ozonImage'
            ? OZON_IMAGE_TEMPLATE
            : type === 'pluginCall'
              ? PLUGIN_TEMPLATE
              : type === 'sheetImages'
                ? SHEET_IMAGES_TEMPLATE
                : type === 'priceMatch'
                  ? PRICE_MATCH_TEMPLATE
                  : type === 'ali1688PriceMatch'
                    ? ALI1688_PRICE_MATCH_TEMPLATE
                  : type === 'ali1688Image'
                    ? ALI1688_IMAGE_TEMPLATE
                    : type === 'ali1688Detail'
                      ? ALI1688_DETAIL_TEMPLATE
                      : type === 'ozonSeller'
                        ? OZON_SELLER_TEMPLATE
                        : type === 'pricing'
                          ? PRICING_TEMPLATE
                          : TEMPLATE
    try {
      await api.saveTask(f, template)
      setDialog(null)
      await reload()
      setFile(f)
      setText(template)
      setSaved(template)
      setInputs([])
      setKind(type)
    } catch (e) {
      toast(errorText(e), true)
    }
  }

  const start = async (o: RunStart) => {
    if (file === null) return
    try {
      if (dirty) await save()
      const run = await api.startRun({ file, ...o })
      setDialog(null)
      refreshRuns()
      go('runs', run.id)
    } catch (e) {
      toast(errorText(e), true)
    }
  }

  const selected = useMemo(() => tasks.find((t) => t.file === file), [tasks, file])
  const ok = problems !== null && problems.length === 0

  return (
    <>
      <div className="bar">
        <h1>任务</h1>
        <span className="grow" />
        <button className="btn" onClick={() => setDialog('login')} title="打开浏览器登录并保存登录态">
          <KeyRound size={15} /> 登录站点
        </button>
        <button className="btn" onClick={() => setDialog('new')}>
          <Plus size={15} /> 新建任务
        </button>
      </div>
      <div className="content flush">
        <div className="split">
          <div className="side">
            {tasks.length === 0 && <div className="empty">还没有任务，点击“新建任务”。</div>}
            {tasks.map((t) => (
              <button key={t.file} className="row" aria-current={t.file === file} onClick={() => void open(t.file)}>
                <span className="name">{t.name ?? t.file}</span>
                <span>
                  {t.kind === 'sheet' && <span className="tag" title="读取表格文件，不打开浏览器">表格</span>}{' '}
                  {t.kind === 'ozon' && <span className="tag" title="Ozon 选品：持久化浏览器 + 真实插件">Ozon</span>}{' '}
                  {t.kind === 'ozonImage' && <span className="tag" title="Ozon 识图：上传图片并打开结果页">识图</span>}{' '}
                  {t.kind === 'pluginCall' && <span className="tag" title="插件调用：调用大白鹅插件的功能">插件</span>}{' '}
                  {t.kind === 'sheetImages' && <span className="tag" title="表格图片清洗：提取表格里每行的名称、进货价和图片">图片清洗</span>}{' '}
                  {t.kind === 'priceMatch' && <span className="tag" title="识图比价：逐行识图、等待人工标注同款、计算价格">识图比价</span>}{' '}
                  {t.kind === 'ali1688PriceMatch' && <span className="tag">1688 比价</span>}{' '}
                  {t.kind === 'sheetMerge' && <span className="tag">表格整合</span>}{' '}
                  {t.kind === 'skuCheck' && <span className="tag">SKU 检查</span>}{' '}
                  {t.kind === 'skuRecord' && <span className="tag">SKU 记录</span>}{' '}
                  {t.kind === 'ali1688Image' && <span className="tag" title="1688 识图搜索：上传图片并打开结果页">1688识图</span>}{' '}
                  {t.kind === 'ali1688Detail' && <span className="tag" title="1688 商品信息爬取：读取商品详情和SKU信息">1688爬取</span>}{' '}
                  {t.kind === 'ozonSeller' && <span className="tag" title="卖家后台竞价改价：登录 seller.ozon.ru，按价格指数筛查并改价">卖家改价</span>}{' '}
                  {t.kind === 'pricing' && <span className="tag" title="定价：按运费档位和佣金/货损/毛利率算出利润、销售价">定价</span>}{' '}
                  <span className={`tag ${t.valid ? 'ok' : 'bad'}`}>{t.valid ? '有效' : '有误'}</span>
                </span>
              </button>
            ))}
          </div>
          {file === null ? (
            <div className="empty">选择左侧任务进行编辑，或新建一个。</div>
          ) : (
            <div className="editor">
              <div className="bar">
                <strong className="mono">{file}</strong>
                {dirty && <span className="tag warn">未保存</span>}
                {selected?.site && <span className="muted">{selected.site}</span>}
                <span className="grow" />
                <button className="btn icon danger" onClick={() => void remove()} title="删除任务" aria-label="删除任务">
                  <Trash2 size={15} />
                </button>
                <button className="btn" onClick={() => void save()} disabled={!dirty || !ok}>
                  <Save size={15} /> 保存
                </button>
                <button className="btn primary" onClick={() => setDialog('run')} disabled={!ok}>
                  <Play size={15} /> 运行
                </button>
              </div>
              <textarea
                value={text}
                spellCheck={false}
                aria-label="任务 YAML"
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === 's') {
                    e.preventDefault()
                    if (dirty && ok) void save()
                  }
                }}
              />
              {problems !== null && (
                <div className={`problems${ok ? ' good' : ''}`}>
                  {ok ? <div>校验通过</div> : problems.map((p, i) => <div key={i}>{p}</div>)}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {dialog === 'new' && <NewTask onCancel={() => setDialog(null)} onCreate={(n, t) => void create(n, t)} />}
      {dialog === 'run' && (
        <RunOptions
          inputs={inputs}
          kind={kind}
          defaultHeadless={selected?.headless ?? true}
          onCancel={() => setDialog(null)}
          onStart={(o) => void start(o)}
        />
      )}
      {dialog === 'login' && (
        <LoginDialog
          profiles={profiles}
          onCancel={() => setDialog(null)}
          onOpened={(id) => {
            setDialog(null)
            go('live', id)
          }}
          toast={toast}
        />
      )}
    </>
  )
}

function NewTask({ onCancel, onCreate }: { onCancel: () => void; onCreate: (name: string, type: TaskKind) => void }) {
  const [name, setName] = useState('')
  const [type, setType] = useState<TaskKind>('browser')
  const base = name.replace(/\.ya?ml$/i, '')
  const valid = NAME_OK.test(base)
  return (
    <Dialog
      title="新建任务"
      onClose={onCancel}
      actions={
        <>
          <button className="btn" onClick={onCancel}>
            取消
          </button>
          <button className="btn primary" disabled={!valid} onClick={() => onCreate(name.trim(), type)}>
            创建
          </button>
        </>
      }
    >
      <div className="tabs" role="tablist" aria-label="任务类型" style={{ padding: 0 }}>
        <button role="tab" aria-selected={type === 'browser'} onClick={() => setType('browser')}>
          网页采集
        </button>
        <button role="tab" aria-selected={type === 'sheet'} onClick={() => setType('sheet')}>
          表格取词
        </button>
        <button role="tab" aria-selected={type === 'ozon'} onClick={() => setType('ozon')}>
          Ozon 选品
        </button>
        <button role="tab" aria-selected={type === 'ozonImage'} onClick={() => setType('ozonImage')}>
          Ozon 识图
        </button>
        <button role="tab" aria-selected={type === 'sheetImages'} onClick={() => setType('sheetImages')}>
          表格图片清洗
        </button>
        <button role="tab" aria-selected={type === 'priceMatch'} onClick={() => setType('priceMatch')}>
          识图比价
        </button>
        <button role="tab" aria-selected={type === 'ali1688PriceMatch'} onClick={() => setType('ali1688PriceMatch')}>
          1688 识图算成本
        </button>
        <button role="tab" aria-selected={type === 'ali1688Image'} onClick={() => setType('ali1688Image')}>
          1688 识图搜索
        </button>
        <button role="tab" aria-selected={type === 'ali1688Detail'} onClick={() => setType('ali1688Detail')}>
          1688 商品信息爬取
        </button>
        <button role="tab" aria-selected={type === 'ozonSeller'} onClick={() => setType('ozonSeller')}>
          卖家改价
        </button>
        <button role="tab" aria-selected={type === 'pluginCall'} onClick={() => setType('pluginCall')}>
          插件调用
        </button>
        <button role="tab" aria-selected={type === 'pricing'} onClick={() => setType('pricing')}>
          定价
        </button>
      </div>
      <label>
        文件名（保存为 tasks 目录下的 .yaml）
        <input
          className="field"
          autoFocus
          value={name}
          placeholder="例如 shop-list"
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && valid && onCreate(name.trim(), type)}
        />
      </label>
    </Dialog>
  )
}

type RunStart = { headless: boolean; maxPages?: number; maxItems?: number; inputs?: Record<string, string> }

function RunOptions({
  inputs,
  kind,
  defaultHeadless,
  onCancel,
  onStart,
}: {
  inputs: InputInfo[]
  kind: TaskKind
  /** The task file's own `headless` default; the checkbox starts in sync with it (e.g. a task that already sets `headless: false` opens pre-checked). */
  defaultHeadless: boolean
  onCancel: () => void
  onStart: (o: RunStart) => void
}) {
  const [headed, setHeaded] = useState(!defaultHeadless)
  const [pages, setPages] = useState('')
  const [items, setItems] = useState('')
  const [vals, setVals] = useState<Record<string, string>>({})
  const env = usePickEnv(inputs, vals)
  const isSheet = kind === 'sheet'
  const isOzon = kind === 'ozon'
  const isOzonImage = kind === 'ozonImage'
  const isPluginCall = kind === 'pluginCall'
  const isSheetImages = kind === 'sheetImages'
  const isPriceMatch = kind === 'priceMatch'
  const isAli1688Image = kind === 'ali1688Image'
  const isAli1688Detail = kind === 'ali1688Detail'
  const isOzonSeller = kind === 'ozonSeller'
  const isPricing = kind === 'pricing'
  // None of these kinds take maxPages/maxItems or a run-dialog headless toggle: a sheet/sheetImages/pricing
  // task never opens a browser, and an ozon/ozonImage/pluginCall/priceMatch/ali1688Image/ali1688Detail/
  // ozonSeller task's own `headless` field in the task file governs its window instead.
  const plain =
    isSheet || isOzon || isOzonImage || isPluginCall || isSheetImages || isPriceMatch || kind === 'ali1688PriceMatch' || kind === 'sheetMerge' || kind === 'skuCheck' || kind === 'skuRecord' || kind === 'lotmiOrders' || kind === 'orderCost' || isAli1688Image || isAli1688Detail || isOzonSeller || isPricing
  const posInt = (s: string) => (s.trim() === '' ? undefined : Number(s))
  const bad = (s: string) => s.trim() !== '' && !(Number.isInteger(Number(s)) && Number(s) > 0)
  const missing = inputs.filter((i) => i.required && (vals[i.name] ?? '').trim() === '')
  const wrong = inputs.filter((i) => valueProblem(i, vals[i.name] ?? '') !== null)
  const given = Object.fromEntries(inputs.filter((i) => (vals[i.name] ?? '') !== '').map((i) => [i.name, normalizeTyped(i, vals[i.name])]))
  // A choice made from another one (a tab of a workbook, columns of a tab, a warehouse of a shop) is cleared when that one changes.
  const setVal = (name: string, text: string) => setVals({ ...withoutDependents(name, inputs, vals), [name]: text })
  return (
    <Dialog
      title="运行任务"
      onClose={onCancel}
      actions={
        <>
          <button className="btn" onClick={onCancel}>
            取消
          </button>
          <button
            className="btn primary"
            disabled={(!plain && (bad(pages) || bad(items))) || missing.length > 0 || wrong.length > 0}
            onClick={() =>
              onStart(
                plain
                  ? { headless: true, inputs: given }
                  : { headless: !headed, maxPages: posInt(pages), maxItems: posInt(items), inputs: given },
              )
            }
          >
            <Play size={15} /> 开始
          </button>
        </>
      }
    >
      {isOzon && <div className="muted">Ozon 选品会打开一个可见的浏览器窗口（插件需要），不支持无界面运行。</div>}
      {isOzonImage && <div className="muted">Ozon 识图会打开一个可见的浏览器窗口，不支持无界面运行。</div>}
      {isPluginCall && <div className="muted">插件调用会打开一个可见的浏览器窗口（插件需要），不支持无界面运行。</div>}
      {isPriceMatch && <div className="muted">识图比价会打开一个可见的浏览器窗口，运行时请到“识图标注”页面逐行标注同款。</div>}
      {isAli1688Image && <div className="muted">1688 识图搜索会打开一个可见的浏览器窗口，遇到安全验证时请在窗口里手动完成。</div>}
      {isAli1688Detail && <div className="muted">1688 商品信息爬取会打开一个可见的浏览器窗口，遇到安全验证时请在窗口里手动完成。</div>}
      {isOzonSeller && <div className="muted">卖家后台竞价改价会打开一个可见的浏览器窗口，遇到登录或安全验证时请在窗口里手动完成。</div>}
      {!plain && (
        <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <input type="checkbox" checked={headed} onChange={(e) => setHeaded(e.target.checked)} />
          显示浏览器窗口（调试用）
        </label>
      )}
      {inputs.map((i) =>
        i.pick ? (
          // Not a <label>: the controls hold check boxes of their own.
          <div key={i.name} className="field-row">
            <FieldHead info={i} />
            <PickControl info={i} all={inputs} values={vals} env={env} onChange={(v) => setVal(i.name, v)} />
          </div>
        ) : (
          <label key={i.name}>
            <FieldHead info={i} />
            <TypedField info={i} value={vals[i.name] ?? ''} mono={false} onChange={(t) => setVal(i.name, t)} />
          </label>
        ),
      )}
      {!plain && (
        <>
          <label>
            最多翻页数（留空使用任务文件设置）
            <input className="field" inputMode="numeric" value={pages} onChange={(e) => setPages(e.target.value)} />
          </label>
          <label>
            最多条目数
            <input className="field" inputMode="numeric" value={items} onChange={(e) => setItems(e.target.value)} />
          </label>
        </>
      )}
    </Dialog>
  )
}
