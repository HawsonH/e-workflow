import { useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { api, type ColumnInfo, type ErpShop, type InputInfo, type SellerShopCache, type SheetRowInfo } from '../api'
import { errorText, Tip } from '../ui'
import { bookOf, isRef, sheetOf, useSheetFiles, valueOf, WorkbookSelect, WorksheetSelect, type SheetsState } from './SheetPicker'
import { NO_WAREHOUSE } from './workflowGraph'
import { formatRowsValue, parseRowsValue } from './rowsValue'
import { MAX_INPUT_LENGTH } from '../../../server/src/bindings'

export { NO_WAREHOUSE }

interface ShopsState {
  /** null while the first fetch is in flight; [] once it resolved to no shops; the error otherwise. */
  shops: ErpShop[] | null
  error: string | null
}

/** The 毛子ERP shops, fetched once and shared by every `shop`/`warehouse` picker on the same screen. */
function useErpShops(enabled: boolean): ShopsState {
  const [state, setState] = useState<ShopsState>({ shops: null, error: null })
  useEffect(() => {
    if (!enabled) return
    let live = true
    api.erpShops().then(
      (shops) => live && setState({ shops, error: null }),
      (e) => live && setState({ shops: null, error: errorText(e) }),
    )
    return () => {
      live = false
    }
  }, [enabled])
  return state
}

interface SellerShopsState {
  /** null while the first fetch is in flight; the cache (possibly with an empty shops list) otherwise. */
  cache: SellerShopCache | null
  error: string | null
  /** True while a refresh run (login + re-read the switcher) is in flight. */
  refreshing: boolean
  refreshRunId: string | null
}

/** The seller.ozon.ru shops cached by the last `ozonSeller` run, shared by every `sellerShop` picker on
 *  the same screen. There is no live API to call directly (unlike 毛子ERP's own shop endpoint), so this
 *  only reads the cache; `refresh` starts a real login+scan run and polls until it writes a new one. */
function useSellerShops(enabled: boolean): SellerShopsState & { refresh: () => void } {
  const [cache, setCache] = useState<SellerShopCache | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [refreshRunId, setRefreshRunId] = useState<string | null>(null)
  const load = () =>
    api.sellerShops().then(
      (c) => {
        setCache(c)
        setError(null)
      },
      (e) => setError(errorText(e)),
    )
  useEffect(() => {
    if (!enabled) return
    void load()
  }, [enabled])
  const refresh = () => {
    setRefreshing(true)
    setError(null)
    api.refreshSellerShops().then(async ({ runId }) => {
      setRefreshRunId(runId)
      // Track this exact read-only task, not merely a changed cache timestamp.
      const deadline = Date.now() + 10 * 60_000
      for (;;) {
        const run = await api.run(runId)
        if (run.status === 'succeeded') {
          const next = await api.sellerShops()
          if (next?.shops.length) { setCache(next); setError(null); setRefreshRunId(null) }
          else setError('店铺列表刷新完成，但没有读取到店铺。请在 Lotmi 后台确认店铺切换菜单可见后重试。')
          setRefreshing(false)
          return
        }
        if (run.status === 'failed' || run.status === 'cancelled') {
          setRefreshing(false)
          setError(`刷新店铺列表${run.status === 'cancelled' ? '已取消' : '失败'}：${run.error || '请在实时画面完成 Lotmi 登录或验证码后重试。'}（可在“实时画面”查看运行 ${runId}）`)
          return
        }
        if (Date.now() > deadline) {
          setRefreshing(false)
          setError(`刷新店铺列表仍在等待。请在“实时画面”打开运行 ${runId}，完成登录或验证码。`)
          return
        }
        await new Promise((resolve) => window.setTimeout(resolve, 1500))
      }
    }).catch((e) => { setRefreshing(false); setError(errorText(e)); setRefreshRunId(null) })
  }
  return { cache, error, refreshing, refreshRunId, refresh }
}

interface ColumnsState {
  columns: ColumnInfo[] | null
  error: string | null
}

/** The columns of one worksheet, read again whenever the workbook or the worksheet value changes. */
function useSheetColumns(file: string, sheet: string): ColumnsState {
  const [res, setRes] = useState<{ key: string; columns: ColumnInfo[] | null; error: string | null }>({ key: '', columns: null, error: null })
  const key = `${file}\n${sheet}`
  const skip = file === '' || sheet === '' || isRef(file) || isRef(sheet)
  useEffect(() => {
    if (skip) return
    let live = true
    api.sheetColumns(file, sheet).then(
      (r) => live && setRes({ key, columns: r.columns, error: null }),
      (e) => live && setRes({ key, columns: null, error: errorText(e) }),
    )
    return () => {
      live = false
    }
  }, [file, sheet, key, skip])
  return skip || res.key !== key ? { columns: null, error: null } : res
}

/** Everything a `pick` control needs beyond the input's own value: the lists it offers and whether they are ready. */
export interface PickEnv {
  shops: ShopsState
  sheets: SheetsState
  /** The columns of the worksheet input named `worksheetInputName`, if that is the one task worksheet input there is. */
  columnsOf: (worksheetInputName: string) => ColumnsState
  /** The seller.ozon.ru shops cached by the last run, plus a way to start a refresh run. */
  sellerShops: SellerShopsState & { refresh: () => void }
}

/**
 * Loads only the lists the given inputs actually need, shared by every pick control reading `infos`.
 * A task declares at most one `worksheet` input in practice, so only the first one's columns are fetched;
 * that keeps this a fixed, rules-of-hooks-safe number of hook calls across renders.
 */
export function usePickEnv(infos: InputInfo[], values: Record<string, string>): PickEnv {
  const wantsShops = infos.some((i) => i.pick === 'shop' || i.pick === 'warehouse')
  const shops = useErpShops(wantsShops)
  const wantsSellerShops = infos.some((i) => i.pick === 'sellerShop')
  const sellerShops = useSellerShops(wantsSellerShops)
  const wantsSheets = infos.some((i) => i.pick === 'workbook')
  const sheets = useSheetFiles(wantsSheets)
  const worksheetInput = infos.find((i) => i.pick === 'worksheet')
  const book = worksheetInput ? bookOf(worksheetInput, infos, values) : ''
  const sheet = worksheetInput ? valueOf(worksheetInput.name, infos, values) : ''
  const columns = useSheetColumns(book, sheet)
  return {
    shops,
    sheets,
    columnsOf: (worksheetInputName) => (worksheetInput?.name === worksheetInputName ? columns : { columns: null, error: null }),
    sellerShops,
  }
}

/** Label plus its hover hint, shared by every field whether or not it has a `pick`. */
export function FieldHead({ info }: { info: InputInfo }) {
  return (
    <Tip text={info.description}>
      <span className="field-label">
        {info.label ?? info.name}
        {info.required && <span className="bad-text"> *</span>}
      </span>
    </Tip>
  )
}

function ShopSelect({ info, value, env, onChange }: { info: InputInfo; value: string; env: PickEnv; onChange: (v: string) => void }) {
  if (env.shops.error) return <span className="bad-text">{env.shops.error}</span>
  if (env.shops.shops === null) return <span className="muted">读取店铺…</span>
  return (
    <select className="field" value={value} aria-label={`选择 ${info.name} 的店铺`} onChange={(e) => onChange(e.target.value)}>
      <option value="">{info.default !== null ? `默认：${info.default}` : '选择店铺…'}</option>
      {env.shops.shops.map((s) => (
        <option key={s.name} value={s.name}>
          {s.name}
        </option>
      ))}
    </select>
  )
}

/** The shops of the seller.ozon.ru account, read off the switcher by the last refresh run. A run is the
 *  only way to read them (there is no public API), so this shows the cache and offers a refresh button
 *  that starts a login+scan run and polls until a newer cache lands. */
function SellerShopSelect({ info, value, env, onChange }: { info: InputInfo; value: string; env: PickEnv; onChange: (v: string) => void }) {
  const { cache, error, refreshing, refreshRunId, refresh } = env.sellerShops
  const shops = cache?.shops ?? []
  const stale = value !== '' && !shops.includes(value)
  return (
    <div className="wf-row-card" style={{ gap: 8, alignItems: 'center' }}>
      {error && <span className="bad-text">{error}{refreshRunId && <>（<a href={`#/live/${encodeURIComponent(refreshRunId)}`}>打开实时画面</a>）</>}</span>}
      <select
        className="field"
        value={value}
        aria-label={`选择 ${info.name} 的店铺`}
        disabled={refreshing || shops.length === 0}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="">{shops.length === 0 ? '还没有店铺列表，先点"刷新店铺列表"' : '选择店铺…'}</option>
        {stale && <option value={value}>已失效：{value}</option>}
        {shops.map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </select>
      <button type="button" className="btn sm" disabled={refreshing} onClick={refresh} title="打开 Seller 后台读取店铺列表，需要已登录的浏览器配置">
        <RefreshCw size={13} /> {refreshing ? '刷新中…' : '刷新店铺列表'}
      </button>
      {cache?.current && !value && <span className="muted">上次运行选中的店铺：{cache.current}</span>}
      {refreshing && <span className="muted">正在登录 Seller 后台读取店铺，通常需要 20~60 秒。</span>}
      {stale && <span className="bad-text">已保存的店铺不在最新列表中，请重新选择后保存工作流。</span>}
    </div>
  )
}

function WarehouseSelect({
  info,
  value,
  all,
  values,
  env,
  onChange,
}: {
  info: InputInfo
  value: string
  all: InputInfo[]
  values: Record<string, string>
  env: PickEnv
  onChange: (v: string) => void
}) {
  const shopInput = all.find((i) => i.name === info.of)
  const shopName = shopInput ? (values[shopInput.name] ?? '') : ''
  if (shopName === '' || isRef(shopName)) return <span className="muted">先选择店铺</span>
  if (env.shops.error) return <span className="bad-text">{env.shops.error}</span>
  const shop = env.shops.shops?.find((s) => s.name === shopName)
  if (env.shops.shops !== null && !shop) return <span className="muted">读取仓库…</span>
  return (
    <select className="field" value={value} aria-label={`选择 ${info.name} 的仓库`} onChange={(e) => onChange(e.target.value)}>
      <option value="">{info.default !== null ? `默认：${info.default}` : '不限仓库'}</option>
      <option value={NO_WAREHOUSE}>不限仓库</option>
      {shop?.warehouses.map((w) => (
        <option key={w} value={w}>
          {w}
        </option>
      ))}
    </select>
  )
}

/** Every header name, JSON-encoded, exactly what `resolveSheetSpec` expects a `columns` value to be. */
function ColumnsPick({ info, value, all, values, env, onChange }: { info: InputInfo; value: string; all: InputInfo[]; values: Record<string, string>; env: PickEnv; onChange: (v: string) => void }) {
  const worksheet = all.find((i) => i.name === info.of)
  const col = worksheet ? env.columnsOf(worksheet.name) : { columns: null, error: null }
  const book = worksheet ? bookOf(worksheet, all, values) : ''
  const sheet = worksheet ? sheetOf(worksheet, all, values) : ''
  if (book === '' || sheet === '') return <span className="muted">先选择分表</span>
  if (col.error) return <span className="bad-text">{col.error}</span>
  if (col.columns === null) return <span className="muted">读取列…</span>
  let picked: string[] = []
  try {
    const parsed: unknown = JSON.parse(value || '[]')
    if (Array.isArray(parsed)) picked = parsed.filter((x): x is string => typeof x === 'string')
  } catch {
    picked = []
  }
  const toggle = (name: string) => {
    const next = picked.includes(name) ? picked.filter((n) => n !== name) : [...picked, name]
    onChange(next.length === 0 ? '' : JSON.stringify(next))
  }
  return (
    <div className="wf-row-card">
      {col.columns.length === 0 && <span className="muted">这张分表没有可取词的列</span>}
      {col.columns.map((c) => (
        <label key={c.name} className="check-row">
          <input type="checkbox" checked={picked.includes(c.name)} onChange={() => toggle(c.name)} />
          <span>
            {c.name} <span className="muted">（{c.filled} 行有值）</span>
          </span>
        </label>
      ))}
    </div>
  )
}

function TermsPick({ info, value, all, values, onChange }: { info: InputInfo; value: string; all: InputInfo[]; values: Record<string, string>; onChange: (v: string) => void }) {
  const parent = all.find((i) => i.name === info.of)
  const book = bookOf(info, all, values)
  const sheet = sheetOf(info, all, values)
  const columnsText = valueOf(parent?.name, all, values)
  const key = JSON.stringify([book, sheet, columnsText])
  const [result, setResult] = useState<{ key: string; terms: string[]; error: string | null } | null>(null)
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState('')
  useEffect(() => {
    let columns: unknown
    try { columns = JSON.parse(columnsText) } catch { columns = null }
    if (!book || !sheet || isRef(book) || isRef(sheet) || !Array.isArray(columns) || !columns.length || !columns.every((c) => typeof c === 'string')) return
    let active = true
    api.sheetTerms({ file: book, sheet, columns }).then(
      (r) => { if (active) setResult({ key, terms: r.terms, error: null }) },
      (e) => { if (active) setResult({ key, terms: [], error: errorText(e) }) },
    )
    return () => { active = false }
  }, [key, book, sheet, columnsText])
  if (!book || !sheet || !columnsText) return <span className="muted">先选择表格、分表和取词列</span>
  if (columnsText === '[]') return <span className="muted">先选择取词列</span>
  if (!result || result.key !== key) return <span className="muted">读取关键词…</span>
  if (result.error) return <span className="bad-text">{result.error}</span>
  let picked: string[] = []
  if (value !== 'all') {
    try { const parsed: unknown = JSON.parse(value); if (Array.isArray(parsed)) picked = parsed.filter((v): v is string => typeof v === 'string') } catch { /* invalid input */ }
  }
  const allSelected = value === 'all' || value === ''
  const selected = new Set(picked)
  const shown = result.terms.filter((term) => term.toLowerCase().includes(query.trim().toLowerCase()))
  const visible = shown.slice(0, 300)
  const choose = (terms: string[]) => onChange(JSON.stringify(terms))
  return <div className="wf-rows-pick">
    <div className="wf-rows-toolbar">
      <button type="button" className="btn sm" onClick={() => onChange('all')}>全部关键词</button>
      <button type="button" className="btn sm" onClick={() => choose([])}>清空</button>
      <input className="field sm" aria-label="搜索关键词" placeholder="搜索关键词" value={query} onChange={(e) => setQuery(e.target.value)} />
      <input className="field sm" style={{ width: 56 }} aria-label="前 N 个关键词" placeholder="N" value={limit} onChange={(e) => setLimit(e.target.value)} />
      <button type="button" className="btn sm" disabled={!Number.isInteger(Number(limit)) || Number(limit) <= 0} onClick={() => choose(result.terms.slice(0, Number(limit)))}>前 N 个</button>
      <span className="muted">已选 {allSelected ? result.terms.length : selected.size} / {result.terms.length} 个</span>
    </div>
    {!allSelected && picked.length === 0 && <span className="bad-text">至少选择一个关键词</span>}
    {!allSelected && value.length > MAX_INPUT_LENGTH && <span className="bad-text">所选关键词过多，请减少选择，或改用全部关键词</span>}
    {shown.length > visible.length && <span className="muted">显示前 {visible.length} 个匹配项，可通过搜索缩小范围</span>}
    <div className="wf-rows-list">{visible.map((term) => <label className="check-row" key={term}><input type="checkbox" checked={allSelected || selected.has(term)} onChange={() => { const next = new Set(allSelected ? result.terms : selected); if (next.has(term)) next.delete(term); else next.add(term); choose([...next]) }} /><span>{term}</span></label>)}</div>
  </div>
}

const COLUMN_LETTER = /^[A-Za-z]{1,2}$/
/** Header names whose column a `column` pick tags "推荐" for, matched loosely against the field it's for. */
const COLUMN_HINTS: Record<string, RegExp> = {
  name: /名称|品名|标题|name/i,
  cost: /进货|成本|售价|单价|价格|price|cost/i,
  image: /图|image|photo|pic/i,
}

/** One header name or column letter of a worksheet, for `nameColumn`/`costColumn`/`imageColumn`-style inputs.
 *  Offers the detected headers first (flagging likely matches), with a column-letter fallback for sheets
 *  that have none, or whose header text the detector could not match. */
function ColumnPick({ info, value, all, values, env, onChange }: { info: InputInfo; value: string; all: InputInfo[]; values: Record<string, string>; env: PickEnv; onChange: (v: string) => void }) {
  const worksheet = all.find((i) => i.name === info.of)
  const col = worksheet ? env.columnsOf(worksheet.name) : { columns: null, error: null }
  const book = worksheet ? bookOf(worksheet, all, values) : ''
  const sheet = worksheet ? sheetOf(worksheet, all, values) : ''
  const hint = COLUMN_HINTS[info.name] ?? null
  const byLetter = value !== '' && COLUMN_LETTER.test(value)
  const [letterMode, setLetterMode] = useState(false)
  if (book === '' || sheet === '') return <span className="muted">先选择分表</span>
  if (!isRef(book) && !env.sheets.files.some((f) => f.file === book)) return <span className="muted">请先选择或上传表格</span>
  if (col.error) return <span className="bad-text">{col.error}</span>
  if (col.columns === null) return <span className="muted">读取列…</span>
  const noHeader = col.columns.length === 0
  const showLetter = noHeader || letterMode || byLetter
  const unmatched = value !== '' && !showLetter && !col.columns.some((c) => c.name === value)
  return (
    <div className="wf-col-pick">
      {!noHeader && (
        <select
          className="field"
          value={showLetter ? '__letter__' : value}
          aria-label={`选择 ${info.name} 的列`}
          onChange={(e) => {
            if (e.target.value === '__letter__') {
              setLetterMode(true)
              return
            }
            setLetterMode(false)
            onChange(e.target.value)
          }}
        >
          <option value="">选择列…</option>
          {unmatched && <option value={value}>未找到：{value}</option>}
          {col.columns.map((c) => (
            <option key={c.name} value={c.name}>
              {c.name}（{c.filled} 行有值）{hint?.test(c.name) ? ' 推荐' : ''}
            </option>
          ))}
          <option value="__letter__">按列字母…</option>
        </select>
      )}
      {showLetter && (
        <input
          className="field sm mono wf-col-letter"
          value={byLetter || letterMode ? value : ''}
          placeholder="如 A、G"
          maxLength={2}
          aria-label={`${info.name} 的列字母`}
          onChange={(e) => onChange(e.target.value.toUpperCase())}
        />
      )}
      {showLetter && value !== '' && !COLUMN_LETTER.test(value) && <span className="bad-text">列字母应为 1~2 个英文字母，如 A、G</span>}
      {noHeader && <span className="muted">这张分表没有识别到表头，请填列字母</span>}
      {unmatched && <span className="bad-text">表格中没有“{value}”列，请手动选择</span>}
    </div>
  )
}

/** A column -> kept values map, JSON-encoded as `resolveSheetSpec` expects a `where` value to be. */
function FiltersPick({ info, value, all, values, env, onChange }: { info: InputInfo; value: string; all: InputInfo[]; values: Record<string, string>; env: PickEnv; onChange: (v: string) => void }) {
  const worksheet = all.find((i) => i.name === info.of)
  const col = worksheet ? env.columnsOf(worksheet.name) : { columns: null, error: null }
  const book = worksheet ? bookOf(worksheet, all, values) : ''
  const sheet = worksheet ? sheetOf(worksheet, all, values) : ''
  if (book === '' || sheet === '') return <span className="muted">先选择分表</span>
  if (col.error) return <span className="bad-text">{col.error}</span>
  if (col.columns === null) return <span className="muted">读取列…</span>
  let where: Record<string, string[]> = {}
  try {
    const parsed: unknown = JSON.parse(value || '{}')
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) where = parsed as Record<string, string[]>
  } catch {
    where = {}
  }
  const filterable = col.columns.filter((c) => c.values !== null && c.values.length > 0)
  const toggle = (column: string, v: string) => {
    const kept = new Set(where[column] ?? [])
    if (kept.has(v)) kept.delete(v)
    else kept.add(v)
    const next = { ...where }
    if (kept.size === 0) delete next[column]
    else next[column] = [...kept]
    onChange(Object.keys(next).length === 0 ? '' : JSON.stringify(next))
  }
  if (filterable.length === 0) return <span className="muted">这张分表没有可筛选的列（都是自由文本或条数太多）</span>
  return (
    <div className="wf-row-card">
      {filterable.map((c) => (
        <div key={c.name} className="wf-input">
          <span className="field-label">{c.name}</span>
          {c.values?.map((v) => (
            <label key={v.value} className="check-row">
              <input type="checkbox" checked={(where[c.name] ?? []).includes(v.value)} onChange={() => toggle(c.name, v.value)} />
              <span>
                {v.value} <span className="muted">（{v.count}）</span>
              </span>
            </label>
          ))}
        </div>
      ))}
    </div>
  )
}

const ROWS_LIST_MAX = 220

/** The data rows of a worksheet, read only once "指定行" is picked. */
function useRowsList(book: string, sheet: string, cols: { name?: string; cost?: string; image?: string; imageOnly?: boolean }): {
  rows: SheetRowInfo[] | null
  truncated: boolean
  error: string | null
} {
  const key = `${book}\n${sheet}\n${cols.name ?? ''}\n${cols.cost ?? ''}\n${cols.image ?? ''}\n${cols.imageOnly ?? false}`
  const [res, setRes] = useState<{ key: string; rows: SheetRowInfo[] | null; truncated: boolean; error: string | null }>({
    key: '',
    rows: null,
    truncated: false,
    error: null,
  })
  const skip = book === '' || sheet === '' || isRef(book) || isRef(sheet)
  useEffect(() => {
    if (skip) return
    let live = true
    api.sheetRows(book, sheet, cols).then(
      (r) => live && setRes({ key, rows: r.rows, truncated: r.truncated, error: null }),
      (e) => live && setRes({ key, rows: null, truncated: false, error: errorText(e) }),
    )
    return () => {
      live = false
    }
    // cols is a fresh object each render; key already captures its contents.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book, sheet, key, skip])
  return skip || res.key !== key ? { rows: null, truncated: false, error: null } : res
}

/** A column input's value for `api.sheetRows`: a plain name, or undefined when it is empty or a reference
 *  (a letter like "A" is also a plain value the server already accepts). */
function colValueOf(all: InputInfo[], values: Record<string, string>, name: string): string | undefined {
  const v = valueOf(all.find((i) => i.name === name)?.name, all, values)
  return v === '' || isRef(v) ? undefined : v
}

/** "全部行" or "指定行": a row picker backed by the worksheet's real rows, so a selection is a row list
 *  (`[2,5,9]`) rather than free text. Reads the sheet's rows only once "指定行" is chosen. */
function RowsPick({ info, all, values, env, onChange }: { info: InputInfo; all: InputInfo[]; values: Record<string, string>; env: PickEnv; onChange: (v: string) => void }) {
  const value = valueOf(info.name, all, values)
  const picked = parseRowsValue(value)
  const worksheet = all.find((i) => i.name === info.of)
  const book = worksheet ? bookOf(worksheet, all, values) : ''
  const sheet = worksheet ? sheetOf(worksheet, all, values) : ''
  const cols = {
    name: colValueOf(all, values, 'nameCol'),
    cost: colValueOf(all, values, 'costCol'),
    image: colValueOf(all, values, 'imageCol'),
    imageOnly: !all.some((i) => i.name === 'nameCol' || i.name === 'costCol'),
  }
  const [mode, setMode] = useState<'all' | 'rows'>(picked === 'all' ? 'all' : 'rows')
  const colsReady = (cols.imageOnly || (cols.name !== undefined && cols.cost !== undefined)) && cols.image !== undefined
  const list = useRowsList(mode === 'rows' && colsReady ? book : '', mode === 'rows' && colsReady ? sheet : '', cols)
  const [limit, setLimit] = useState('')
  const setMany = (rows: number[]) => onChange(formatRowsValue(rows))
  const toggleRow = (row: number) => {
    const set = new Set(picked === 'all' ? [] : picked)
    if (set.has(row)) set.delete(row)
    else set.add(row)
    setMany([...set])
  }
  const switchTo = (next: 'all' | 'rows') => {
    setMode(next)
    onChange(next === 'all' ? formatRowsValue('all') : formatRowsValue(picked === 'all' ? [] : picked))
  }
  if (book === '' || sheet === '') return <span className="muted">先选择分表</span>
  const selected = picked === 'all' ? 0 : picked.length
  return (
    <div className="wf-rows-pick">
      <div className="seg" role="group" aria-label="要采集的行">
        <button type="button" className={`seg-btn${mode === 'all' ? ' active' : ''}`} onClick={() => switchTo('all')}>
          全部行
        </button>
        <button type="button" className={`seg-btn${mode === 'rows' ? ' active' : ''}`} onClick={() => switchTo('rows')}>
          指定行
        </button>
      </div>
      {mode === 'rows' && (
        <>
          {!colsReady && <span className="muted">{cols.imageOnly ? '先选择图片列' : '先选择名称列、进货价列、图片列'}</span>}
          {colsReady && list.error && <span className="bad-text">{list.error}</span>}
          {colsReady && !list.error && list.rows === null && <span className="muted">读取行…</span>}
          {list.rows !== null && (
            <>
              <div className="wf-rows-toolbar">
                <span className="muted">
                  已选 {selected} / 共 {list.rows.length} 行{list.truncated ? '（只列出前 2000 行）' : ''}
                </span>
                <button type="button" className="btn sm" onClick={() => setMany(list.rows!.filter((r) => r.hasImage).map((r) => r.row))}>
                  全选
                </button>
                <button type="button" className="btn sm" onClick={() => setMany([])}>
                  清空
                </button>
                <input
                  className="field sm mono"
                  style={{ width: 56 }}
                  inputMode="numeric"
                  value={limit}
                  placeholder="N"
                  aria-label="前 N 行"
                  onChange={(e) => setLimit(e.target.value)}
                />
                <button
                  type="button"
                  className="btn sm"
                  disabled={!Number.isInteger(Number(limit)) || Number(limit) <= 0}
                  onClick={() => setMany(list.rows!.filter((r) => r.hasImage).slice(0, Number(limit)).map((r) => r.row))}
                >
                  前 N 行
                </button>
              </div>
              <div className="wf-rows-list">
                {list.rows.map((r) => (
                  <label key={r.row} className={`check-row${r.hasImage ? '' : ' disabled'}`} title={r.hasImage ? undefined : '没有图片，这一行会被跳过'}>
                    <input type="checkbox" disabled={!r.hasImage} checked={picked !== 'all' && picked.includes(r.row)} onChange={() => toggleRow(r.row)} />
                    <span className="wf-rows-row-no mono">#{r.row}</span>
                    <span className="wf-rows-name" title={r.name}>
                      {r.name}
                    </span>
                    <span className="muted mono">{r.cost}</span>
                    {!r.hasImage && <span className="tag">无图</span>}
                  </label>
                ))}
              </div>
              {selected === 0 && <span className="bad-text">至少选 1 行</span>}
            </>
          )}
        </>
      )}
    </div>
  )
}

/** Dispatches to the right control for `info.pick`. Renders nothing for an input that is not a pick. */
export function PickControl({
  info,
  all,
  values,
  env,
  onChange,
}: {
  info: InputInfo
  all: InputInfo[]
  values: Record<string, string>
  env: PickEnv
  onChange: (v: string) => void
}) {
  const value = values[info.name] ?? ''
  switch (info.pick) {
    case 'workbook':
      return <WorkbookSelect info={info} value={value} sheets={env.sheets} onChange={onChange} />
    case 'worksheet':
      return <WorksheetSelect info={info} value={value} book={bookOf(info, all, values)} sheets={env.sheets} onChange={onChange} />
    case 'columns':
      return <ColumnsPick info={info} value={value} all={all} values={values} env={env} onChange={onChange} />
    case 'column':
      return <ColumnPick info={info} value={valueOf(info.name, all, values)} all={all} values={values} env={env} onChange={onChange} />
    case 'filters':
      return <FiltersPick info={info} value={value} all={all} values={values} env={env} onChange={onChange} />
    case 'rows':
      return <RowsPick info={info} all={all} values={values} env={env} onChange={onChange} />
    case 'terms':
      return <TermsPick info={info} value={valueOf(info.name, all, values)} all={all} values={values} onChange={onChange} />
    case 'shop':
      return <ShopSelect info={info} value={value} env={env} onChange={onChange} />
    case 'sellerShop':
      return <SellerShopSelect info={info} value={value} env={env} onChange={onChange} />
    case 'warehouse':
      return <WarehouseSelect info={info} value={value} all={all} values={values} env={env} onChange={onChange} />
    default:
      return null
  }
}
