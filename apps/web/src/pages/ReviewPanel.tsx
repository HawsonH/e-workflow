import { Heart, X } from 'lucide-react'
import { type MouseEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, type ReviewCandidate, type ReviewState } from '../api'
import { errorText, StatusTag } from '../ui'

const REASON_SEP = '、'
/** Favoriting this many at once asks first, since each one is a real click on the live site. */
const CONFIRM_FAVORITES = 20
const POLL_MS = 4000

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    const t = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(t)
  }, [active])
  return now
}

/** m:ss until the deadline, or "已超时" once it has passed. */
export function timeLeft(deadline: string | null | undefined, now: number): string | null {
  if (!deadline) return null
  const ms = Date.parse(deadline) - now
  if (Number.isNaN(ms)) return null
  if (ms <= 0) return '已超时'
  const s = Math.ceil(ms / 1000)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

interface Props {
  runId: string
  /** Show the candidates without the means to decide, for a run whose review belongs to the workflow page. */
  readOnly?: boolean
  /** Called after every load with how many candidates are still waiting. */
  onPending?: (n: number) => void
}

/**
 * The ozon run's human review: every candidate the scan found, to approve (favorite) or skip.
 * Tick rows (the header ticks them all, shift-click ticks a range) and decide them together.
 * A decision is sent at once; the run starts favoriting after the last candidate is decided.
 */
export function ReviewPanel({ runId, readOnly = false, onPending }: Props) {
  const [state, setState] = useState<ReviewState | null | undefined>(undefined)
  const [err, setErr] = useState<string | null>(null)
  const [sel, setSel] = useState<Set<string>>(new Set())
  const [query, setQuery] = useState('')
  const [term, setTerm] = useState('')
  const [onlyPending, setOnlyPending] = useState(false)
  const [busy, setBusy] = useState(false)
  const last = useRef<number | null>(null)
  const head = useRef<HTMLInputElement>(null)
  const awaiting = state?.status === 'awaiting'
  const now = useNow(awaiting && !!state?.deadline)
  const reprice = state?.action === 'reprice'
  const duplicate = state?.action === 'skuDuplicate'

  const apply = useCallback(
    (s: ReviewState | null) => {
      setState(s)
      setErr(null)
      onPending?.(s?.status === 'awaiting' ? s.candidates.filter((c) => c.decision === 'pending').length : 0)
    },
    [onPending],
  )
  const load = useCallback(() => {
    api
      .review(runId)
      .then(apply)
      .catch((e) => setErr(errorText(e)))
  }, [runId, apply])
  useEffect(load, [load])
  // While a person is expected, look again for the run moving on (it reads review.json itself every 2 seconds).
  useEffect(() => {
    if (!awaiting) return
    const t = window.setInterval(load, POLL_MS)
    return () => window.clearInterval(t)
  }, [awaiting, load])

  const candidates = state?.candidates ?? []
  const terms = useMemo(() => {
    const m = new Map<string, number>()
    for (const c of candidates) m.set(c.term, (m.get(c.term) ?? 0) + 1)
    return [...m].sort((a, b) => a[0].localeCompare(b[0]))
  }, [candidates])

  const q = query.trim().toLowerCase()
  const shown = candidates.filter(
    (c) =>
      (term === '' || c.term === term) &&
      (q === '' || c.sku.toLowerCase().includes(q) || (c.title ?? '').toLowerCase().includes(q) || c.term.toLowerCase().includes(q)),
  )
  const pendingShown = shown.filter((c) => c.decision === 'pending')
  const decidedShown = onlyPending ? [] : shown.filter((c) => c.decision !== 'pending')
  const pendingAll = candidates.filter((c) => c.decision === 'pending')
  const hiddenPending = pendingAll.length - pendingShown.length
  // A decided candidate can no longer be ticked, so only count the ones still waiting.
  const ticked = pendingAll.filter((c) => sel.has(c.key))
  const tickedShown = pendingShown.filter((c) => sel.has(c.key))
  const canDecide = awaiting && !readOnly

  useEffect(() => {
    if (head.current) head.current.indeterminate = tickedShown.length > 0 && tickedShown.length < pendingShown.length
  })

  const toggleAll = () => {
    const next = new Set(sel)
    if (tickedShown.length === pendingShown.length) for (const c of pendingShown) next.delete(c.key)
    else for (const c of pendingShown) next.add(c.key)
    setSel(next)
  }
  const invert = () => {
    const next = new Set(sel)
    for (const c of pendingShown) {
      if (next.has(c.key)) next.delete(c.key)
      else next.add(c.key)
    }
    setSel(next)
  }
  const clickRow = (e: MouseEvent, i: number) => {
    if (!canDecide) return
    const key = pendingShown[i].key
    const next = new Set(sel)
    if (e.shiftKey && last.current !== null && last.current < pendingShown.length) {
      // A range follows the state of the row it was started from.
      const on = sel.has(pendingShown[last.current].key) || !sel.has(key)
      const [a, b] = [Math.min(last.current, i), Math.max(last.current, i)]
      for (let k = a; k <= b; k++) {
        if (on) next.add(pendingShown[k].key)
        else next.delete(pendingShown[k].key)
      }
      window.getSelection()?.removeAllRanges()
    } else if (next.has(key)) next.delete(key)
    else next.add(key)
    last.current = i
    setSel(next)
  }

  const decide = async (list: ReviewCandidate[], d: 'approved' | 'skipped', confirmSkipAll = false) => {
    if (list.length === 0) return
    if (d === 'approved' && list.length > CONFIRM_FAVORITES && !window.confirm(duplicate ? '确定继续上架所选重复商品？' : reprice ? `确定批准这 ${list.length} 个商品改价？确认后会逐个在 Ozon 卖家后台填写新价格并保存。` : `确定批准这 ${list.length} 个商品？确认后会在 Ozon 上逐个点击插件的收藏心形或商品采集按钮。`)) return
    if (d === 'skipped' && confirmSkipAll && list.length > 1 && !window.confirm(`确定跳过剩余全部 ${list.length} 个候选商品？`)) return
    setBusy(true)
    try {
      apply(await api.submitReview(runId, Object.fromEntries(list.map((c) => [c.key, d]))))
      const gone = new Set(list.map((c) => c.key))
      setSel((s) => new Set([...s].filter((k) => !gone.has(k))))
      last.current = null
    } catch (e) {
      setErr(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  if (err && !state) return <div className="problems">{err}</div>
  if (state === undefined) return <div className="empty">加载中…</div>
  if (state === null) return <div className="empty">这次运行不是 Ozon 选品任务，没有复核数据。</div>

  const left = awaiting ? timeLeft(state.deadline, now) : null
  const row = (c: ReviewCandidate, i: number, decided: boolean) => {
    const on = !decided && sel.has(c.key)
    return (
      <tr
        key={c.key}
        className={`rv-row${on ? ' on' : ''}${decided ? ' done' : ''}`}
        onClick={decided ? undefined : (e) => clickRow(e, i)}
        aria-selected={decided ? undefined : on}
      >
        {canDecide && (
          <td className="rv-check">
            {!decided && <input type="checkbox" checked={on} onChange={() => undefined} aria-label={`选择 ${c.sku}`} />}
          </td>
        )}
        <td className="mono">{c.sourceImage && <img src={api.artifactUrl(runId, { kind: 'screenshots', name: c.sourceImage })} alt={`来源图片 ${c.term}`} style={{ width: 60, height: 60, objectFit: 'contain', display: 'block' }} />}{c.term}</td>
        <td className="mono">{c.sku}</td>
        <td title={c.title ?? ''} className="rv-title">
          {c.imageUrl && <img src={c.imageUrl} alt="候选商品" referrerPolicy="no-referrer" style={{ width: 60, height: 60, objectFit: 'contain', display: 'block' }} />}
          {c.url ? (
            <a href={c.url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
              {c.title ?? c.sku}
            </a>
          ) : (
            (c.title ?? c.sku)
          )}
          {c.isNew && <span className="tag ok rv-new">新品</span>}
        </td>
        {!reprice && !duplicate && <td className="num">{c.sales ?? '-'}</td>}
        {!reprice && !duplicate && <td>{c.listedAt ?? '-'}</td>}
        <td>{c.reasons.join(REASON_SEP)}</td>
        <td>{decided ? <StatusTag status={c.decision === 'approved' ? 'succeeded' : 'skipped'} /> : <span className="muted">待决定</span>}</td>
      </tr>
    )
  }

  return (
    <div className="review">
      <div className="review-bar">
        {state.maxPerImage && <span>每张图片最多批准 {state.maxPerImage} 个</span>}
        <input className="field" value={query} placeholder="搜索 SKU、标题、检索词" aria-label="搜索候选商品" onChange={(e) => setQuery(e.target.value)} />
        <select className="field" value={term} aria-label="按检索词筛选" onChange={(e) => setTerm(e.target.value)}>
          <option value="">全部检索词（{terms.length}）</option>
          {terms.map(([t, n]) => (
            <option key={t} value={t}>
              {t}（{n}）
            </option>
          ))}
        </select>
        <label className="review-only">
          <input type="checkbox" checked={onlyPending} onChange={(e) => setOnlyPending(e.target.checked)} /> 只看待决定
        </label>
        {(q || term || onlyPending) && <button className="btn sm" onClick={() => { setQuery(''); setTerm(''); setOnlyPending(false) }}>清除筛选</button>}
        <span className="grow" />
        {left && <span className={`tag${left === '已超时' ? ' bad' : ' warn'}`} title="超时后未决定的商品按跳过处理">剩余 {left}</span>}
      </div>
      {state.status === 'collecting' && <div className="empty">还在检索和扫描商品卡片，候选商品会陆续出现在这里。</div>}
      {state.status !== 'collecting' && candidates.length === 0 && <div className="empty">没有符合规则的候选商品。</div>}
      {candidates.length > 0 && (
        <div className="review-scroll">
          <table className="grid">
            <thead>
              <tr>
                {canDecide && (
                  <th className="rv-check">
                    <input
                      ref={head}
                      type="checkbox"
                      checked={pendingShown.length > 0 && tickedShown.length === pendingShown.length}
                      disabled={pendingShown.length === 0}
                      onChange={toggleAll}
                      aria-label="全选当前列表"
                      title="全选当前列表"
                    />
                  </th>
                )}
                <th>{reprice || duplicate ? '目标店铺' : state.maxPerImage ? '来源图片' : '检索词'}</th>
                <th>SKU</th>
                <th>商品</th>
                {!reprice && !duplicate && <th className="num">月销量</th>}
                {!reprice && !duplicate && <th>上架时间</th>}
                <th>{duplicate ? '已有记录' : reprice ? '改价方案' : '命中规则'}</th>
                <th>决定</th>
              </tr>
            </thead>
            <tbody>
              {pendingShown.map((c, i) => row(c, i, false))}
              {decidedShown.map((c, i) => row(c, i, true))}
            </tbody>
          </table>
          {shown.length === 0 && <div className="empty">没有符合筛选的商品。</div>}
        </div>
      )}
      {canDecide && pendingAll.length > 0 && (
        <div className="statusline review-foot">
          <span>
            共 {pendingAll.length} 个待决定，当前显示 {pendingShown.length} 个{hiddenPending > 0 && <strong>，另有 {hiddenPending} 个被筛选隐藏</strong>}；已选 <b>{ticked.length}</b> 个。按住 Shift 点击可连选。
          </span>
          <span className="grow" />
          <button className="btn sm" disabled={busy || pendingShown.length === 0} onClick={invert}>
            反选
          </button>
          <button className="btn sm" disabled={busy || ticked.length === 0} onClick={() => setSel(new Set())}>
            清除选择
          </button>
          <button className="btn sm danger" disabled={busy} onClick={() => void decide(pendingAll, 'skipped', true)} title="把剩下所有待决定的都跳过">
            跳过全部待决定（{pendingAll.length}）
          </button>
          <button className="btn sm" disabled={busy || ticked.length === 0} onClick={() => void decide(ticked, 'skipped')}>
            <X size={13} /> 跳过所选
          </button>
          <button className="btn sm primary" disabled={busy || ticked.length === 0} onClick={() => void decide(ticked, 'approved')}>
            <Heart size={13} /> {duplicate ? '继续上架所选' : reprice ? '批准所选改价' : '批准所选'}
          </button>
        </div>
      )}
      {awaiting && !readOnly && pendingAll.length === 0 && (
        <div className="statusline">{duplicate ? '已确认，工作流继续运行。' : reprice ? '全部已决定，任务正在按决定去 Ozon 卖家后台写入新价格。' : '全部已决定，任务正在按决定去 Ozon 收藏或采集。'}</div>
      )}
      {err && <div className="problems">{err}</div>}
    </div>
  )
}
