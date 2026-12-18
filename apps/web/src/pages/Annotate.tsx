import { AlertTriangle, ArrowLeft, Check, ChevronDown, ChevronUp, ExternalLink, SkipForward, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, type AnnotateRow, type AnnotateState, type AnnotateSummary, type AnnotateVerdict, type AnnotateQuote } from '../api'
import type { Shared } from '../App'
import { errorText } from '../ui'
import { priceStats, topBySales } from '../../../server/src/price-stats'

const POLL_MS = 1500

const STATUS_LABEL: Record<AnnotateRow['status'], string> = {
  searching: '搜索中',
  ready: '待标注',
  done: '已核算',
  'no-candidates': '无同款',
  skipped: '已跳过',
  failed: '搜索失败',
}

const STATUS_CLASS: Record<AnnotateRow['status'], string> = {
  searching: 'pending',
  ready: 'warn',
  done: 'succeeded',
  'no-candidates': 'idle',
  skipped: 'skipped',
  failed: 'bad',
}

function thumbUrl(runId: string, name: string | null): string | null {
  return name ? `/api/runs/${encodeURIComponent(runId)}/artifacts/downloads/${encodeURIComponent(name)}` : null
}

function rub(n: number | null): string {
  return n === null ? '-' : `₽${n.toLocaleString('ru-RU', { maximumFractionDigits: 2 })}`
}

function cny(n: number | null, rate: number): string {
  return n === null ? '-' : `≈¥${(n * rate).toFixed(2)}`
}

/** Older 1688 drafts store merchandise and shipping separately. */
function quoteCost(q: AnnotateQuote): string {
  if (!q.price.trim()) return ''
  if (!q.shipping.trim()) return q.price
  const total = Number(q.price) + Number(q.shipping)
  return Number.isFinite(total) ? String(Math.round((total + Number.EPSILON) * 100) / 100) : ''
}

/** List of priceMatch runs that have annotation data, for when this page is opened directly rather than from a workflow node. */
function RunList({ onPick }: { onPick: (id: string) => void }) {
  const [runs, setRuns] = useState<AnnotateSummary[] | null>(null)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => {
    api
      .annotateList()
      .then(setRuns)
      .catch((e) => setErr(errorText(e)))
  }, [])
  if (err) return <div className="problems">{err}</div>
  if (runs === null) return <div className="empty">加载中…</div>
  if (runs.length === 0) return <div className="empty">还没有识图比价的运行。先运行一个"识图比价"任务或工作流节点。</div>
  return (
    <div className="side" style={{ borderRight: 0 }}>
      {runs.map((r) => (
        <button key={r.id} className="row" onClick={() => onPick(r.id)}>
          <span className="name">{r.task_name || r.task_file}</span>
          <span>
            {r.stage === 'running' && r.ready > 0 && <span className="tag warn">本批待标注 {r.ready}</span>}
            {r.stage === 'finished' && <span className="tag ok">已结束</span>}
            <span className="muted" style={{ marginLeft: 8 }}>
              {r.done}/{r.total}
            </span>
          </span>
        </button>
      ))}
    </div>
  )
}

export function AnnotatePage({ arg: runId, go, toast }: Shared) {
  if (!runId) {
    return (
      <>
        <div className="bar">
          <h1>识图标注</h1>
        </div>
        <div className="content flush">
          <RunList onPick={(id) => go('annotate', id)} />
        </div>
      </>
    )
  }
  return <AnnotateRun runId={runId} go={go} toast={toast} />
}

function AnnotateRun({ runId, go, toast }: { runId: string; go: Shared['go']; toast: Shared['toast'] }) {
  const [state, setState] = useState<AnnotateState | null | undefined>(undefined)
  const [err, setErr] = useState<string | null>(null)
  const [selRow, setSelRow] = useState<string | null>(null)
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const [quotes, setQuotes] = useState<Record<string, AnnotateQuote>>({})
  const [editingQuote, setEditingQuote] = useState<string | null>(null)
  const pendingQuote = useRef<{ row: string; id: string } | null>(null)
  const clickTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const cancelClick = (id: string) => { const timer = clickTimers.current.get(id); if (timer) clearTimeout(timer); clickTimers.current.delete(id) }
  const cancelAllClicks = () => { for (const timer of clickTimers.current.values()) clearTimeout(timer); clickTimers.current.clear() }
  const quoteRef = useRef<Record<string, AnnotateQuote>>({})
  const saveChain = useRef<Promise<void>>(Promise.resolve())
  const localDrafts = useRef<Record<string, Record<string, AnnotateQuote>>>({})
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  // Candidate ids whose downloaded thumbnail failed to load (e.g. it was already cleaned up after a
  // decision, or the runner never cached it). Falls back to the ozon imageUrl for those.
  const [brokenThumbs, setBrokenThumbs] = useState<Set<string>>(new Set())

  const load = useCallback(() => {
    api
      .annotate(runId)
      .then((s) => {
        setState({ ...s, drafts: { ...s.drafts, ...localDrafts.current } })
        setErr(null)
      })
      .catch((e) => {
        setState(null)
        setErr(errorText(e))
      })
  }, [runId])
  useEffect(load, [load])
  useEffect(() => {
    const t = window.setInterval(load, POLL_MS)
    return () => window.clearInterval(t)
  }, [load])

  const rows = state?.rows ?? []
  // The row list a person works through: rows ready for a decision first, then everything else in original order.
  const ordered = useMemo(() => {
    const ready = rows.filter((r) => r.status === 'ready' && !state?.decisions[r.key])
    const rest = rows.filter((r) => !(r.status === 'ready' && !state?.decisions[r.key]))
    return [...ready, ...rest]
  }, [rows, state])

  // Keep the selection on a real row; default to the first row still needing a decision.
  useEffect(() => {
    if (ordered.length === 0) return
    if (selRow && ordered.some((r) => r.key === selRow)) return
    setSelRow(ordered[0].key)
  }, [ordered, selRow])

  const current = ordered.find((r) => r.key === selRow) ?? null
  const currentDecided = current ? state?.decisions[current.key] : undefined
  const canDecide = current?.status === 'ready' && !currentDecided

  useEffect(() => {
    const resumeQuote = () => {
      const pending = pendingQuote.current
      if (!pending || document.visibilityState !== 'visible') return
      pendingQuote.current = null
      if (state?.platform === '1688' && canDecide && current?.key === pending.row && !quoteRef.current[pending.id]?.price.trim()) {
        setEditingQuote(pending.id)
      }
    }
    window.addEventListener('focus', resumeQuote)
    document.addEventListener('visibilitychange', resumeQuote)
    return () => { window.removeEventListener('focus', resumeQuote); document.removeEventListener('visibilitychange', resumeQuote) }
  }, [state?.platform, canDecide, current?.key])

  useEffect(() => {
    cancelAllClicks()
    pendingQuote.current = null
    const draft = selRow && state?.platform === '1688' ? state.drafts?.[selRow] ?? {} : {}
    quoteRef.current = draft
    setQuotes(draft)
    setChecked(new Set(Object.entries(draft).filter(([, q]) => q.selected !== false).map(([id]) => id)))
    setEditingQuote(null)
  }, [selRow, state?.platform])
  useEffect(() => () => cancelAllClicks(), [])
  useEffect(() => setBrokenThumbs(new Set()), [selRow])

  // A big view of one picture, opened by double-clicking the original or a candidate. The rotation is the same as the small one.
  const [zoom, setZoom] = useState<{ src: string; rotation: number; caption: string } | null>(null)

  const toggleCard = (id: string) => {
    if (!canDecide) return
    if (state?.platform === '1688' && current) {
      const next = { ...quoteRef.current }
      const selected = !checked.has(id)
      next[id] = { ...(next[id] ?? { price: '', shipping: '0' }), selected }
      saveQuoteDraft(current.key, next)
      setChecked((prev) => { const updated = new Set(prev); if (selected) updated.add(id); else updated.delete(id); return updated })
      return
    }
    setChecked((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const saveQuoteDraft = (row: string, next: Record<string, AnnotateQuote>) => {
    quoteRef.current = next
    setQuotes(next)
    localDrafts.current[row] = next
    setState((prev) => prev ? { ...prev, drafts: { ...prev.drafts, [row]: next } } : prev)
    saveChain.current = saveChain.current.catch(() => undefined).then(() => api.saveAnnotateDraft(runId, row, next).then(() => undefined))
    void saveChain.current.catch((e) => toast('保存报价失败：' + errorText(e), true))
  }

  const decide = useCallback(
    async (verdict: AnnotateVerdict) => {
      if (!current || !canDecide || busyRef.current) return
      if (verdict === 'same' && checked.size === 0) {
        toast('选"同款"前先勾选至少 1 张候选商品', true)
        return
      }
      busyRef.current = true
      setBusy(true)
      try {
        if (state?.platform === '1688') await saveChain.current
        if (state?.platform === '1688' && verdict === 'same') {
          const selected = [...checked].map((id) => quoteRef.current[id]).filter(Boolean)
          if (selected.some((q) => q.price.trim() && (!Number.isFinite(Number(q.price)) || Number(q.price) <= 0 || !q.shipping.trim() || !Number.isFinite(Number(q.shipping)) || Number(q.shipping) < 0))) throw new Error('请填写大于 0 的有效单件成本（含运费）')
          if (!selected.some((q) => q.price.trim())) throw new Error('请至少填写一份单件成本')
        }
        await api.decideAnnotate(runId, current.key, verdict, verdict === 'same' ? [...checked] : undefined)
        load()
        // Move to the next row awaiting a decision.
        const idx = ordered.findIndex((r) => r.key === current.key)
        const next = ordered.slice(idx + 1).find((r) => r.status === 'ready' && !state?.decisions[r.key])
        if (next) setSelRow(next.key)
      } catch (e) {
        toast(errorText(e), true)
      } finally {
        busyRef.current = false
        setBusy(false)
      }
    },
    [current, canDecide, checked, runId, load, ordered, state, toast],
  )

  const moveSel = useCallback(
    (delta: number) => {
      if (ordered.length === 0) return
      const idx = Math.max(0, ordered.findIndex((r) => r.key === selRow))
      const next = ordered[(idx + delta + ordered.length) % ordered.length]
      if (next) setSelRow(next.key)
    },
    [ordered, selRow],
  )

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return
      if (zoom) {
        if (e.key === 'Escape' || e.key === ' ' || e.key === 'Enter') {
          e.preventDefault()
          setZoom(null)
        }
        return
      }
      if (e.key === 'Enter') {
        e.preventDefault()
        void decide('same')
      } else if (e.key.toLowerCase() === 'n') {
        void decide('none')
      } else if (e.key.toLowerCase() === 's') {
        void decide('skip')
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
        e.preventDefault()
        moveSel(1)
      } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
        e.preventDefault()
        moveSel(-1)
      } else if (/^[1-9]$/.test(e.key)) {
        const n = Number(e.key) - 1
        const id = current?.candidates[n]?.id
        if (id) toggleCard(id)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [decide, moveSel, current, zoom, checked])

  const finish = async () => {
    if (!window.confirm('结束并导出会收尾这次运行，还没轮到的行不会再处理。确定结束吗？')) return
    try {
      if (state?.platform === '1688') await saveChain.current
      await api.finishAnnotate(runId)
      toast('已请求结束，运行将很快导出结果')
      load()
    } catch (e) {
      toast(errorText(e), true)
    }
  }

  if (err && state === null) return <div className="problems">{err}</div>
  if (state === undefined) return <div className="empty">加载中…</div>
  if (state === null) return <div className="empty">没有找到这次运行的标注数据。</div>

  const doneCount = rows.filter((r) => r.status !== 'ready' && r.status !== 'searching').length
  const readyCount = rows.filter((r) => r.status === 'ready' && !state.decisions[r.key]).length
  // Runs started before totalRows existed have no total; say so rather than show the searched count as the total.
  const totalKnown = state.totalRows !== undefined
  const totalCount = Math.max(state.totalRows ?? rows.length, rows.length)
  const salesAbove = state.params.salesAbove
  const rate = state.params.rubToCny

  const selectedCandidates = canDecide
    ? (current?.candidates.filter((c) => checked.has(c.id)) ?? [])
    : currentDecided?.verdict === 'same'
      ? (current?.candidates.filter((c) => currentDecided.cardIds.includes(c.id)) ?? [])
      : []
  const previewPrices = selectedCandidates.map((c) => c.price).filter((price): price is number => price !== null)
  const preview = priceStats(previewPrices, state.params.outlierFactor, state.params.warnRatio)
  const ranked = topBySales(selectedCandidates)
  const ali = state.platform === '1688'
  const displayQuotes = canDecide ? quotes : currentDecided?.quotes ?? {}
  const validCosts = selectedCandidates.map((c) => displayQuotes[c.id]).filter((q): q is AnnotateQuote => !!q && !!q.price.trim() && !!q.shipping.trim() && Number.isFinite(Number(q.price)) && Number(q.price) > 0 && Number.isFinite(Number(q.shipping)) && Number(q.shipping) >= 0).map((q) => Number(q.price) + Number(q.shipping))

  return (
    <>
      <div className="bar">
        <button className="btn icon" onClick={() => go('annotate')} title="返回运行列表" aria-label="返回运行列表">
          <ArrowLeft size={15} />
        </button>
        <h1>{ali ? '1688 成本标注' : '识图标注'}</h1>
        <span className="tag">
          {totalKnown ? `已处理 ${doneCount} / 共 ${totalCount} 个商品` : `已处理 ${doneCount} / 已搜 ${rows.length} 行`}
        </span>
        {readyCount > 0 && <span className="tag warn">本批待标注 {readyCount} 行</span>}
        {totalKnown && state.stage === 'running' && rows.length < totalCount && (
          <span className="tag">
            已搜 {rows.length} / {totalCount}
          </span>
        )}
        {state.stage === 'finished' && <span className="tag ok">运行已结束</span>}
        <span className="grow" />
        {state.stage === 'running' && !state.finish && (
          <button className="btn danger" onClick={() => void finish()}>
            结束并导出
          </button>
        )}
      </div>
      <div className="content flush annotate-body">
        <div className="side annotate-rows">
          {rows.length === 0 && <div className="empty">还没有行，等待运行开始识图…</div>}
          {ordered.map((r) => {
            const decision = state.decisions[r.key]
            const label = decision ? (decision.verdict === 'same' ? '已核算' : decision.verdict === 'none' ? '无同款' : '已跳过') : STATUS_LABEL[r.status]
            const cls = decision ? (decision.verdict === 'same' ? 'succeeded' : decision.verdict === 'none' ? 'idle' : 'skipped') : STATUS_CLASS[r.status]
            return (
              <button key={r.key} className="row" aria-current={r.key === selRow} onClick={() => setSelRow(r.key)}>
                <span className="name" title={r.name}>
                  {r.name || `${r.sheet}!${r.row}`}
                </span>
                <span className={`tag ${cls}`}>{label}</span>
              </button>
            )
          })}
        </div>
        <div className="annotate-main">
          {!current ? (
            <div className="empty">选择左侧的行进行标注。</div>
          ) : (
            <>
              <div className="annotate-head">
                <div
                  className={`annotate-photo rot-${current.rotation} zoomable`}
                  title="双击放大"
                  onDoubleClick={() => {
                    const src = thumbUrl(runId, current.image)
                    if (src) setZoom({ src, rotation: current.rotation, caption: current.name })
                  }}
                >
                  <img src={thumbUrl(runId, current.image) ?? undefined} alt={current.name} />
                </div>
                <div className="annotate-info">
                  <div className="annotate-name">{current.name || '(无名称)'}</div>
                  <div className="muted">
                    {current.sheet} 第 {current.row} 行
                  </div>
                  <div className="annotate-cost">进货价：{current.cost || '-'}</div>
                  {current.searchUrl && (
                    <a href={current.searchUrl} target="_blank" rel="noreferrer" className="annotate-search-link">
                      {ali ? '1688' : 'Ozon'} 识图结果页 <ExternalLink size={11} />
                    </a>
                  )}
                  {current.error && (
                    <div className="tag bad" title={current.error}>
                      <AlertTriangle size={12} /> {current.error}
                    </div>
                  )}
                  {ali && current.status === 'searching' && current.error && <button className="btn warn" onClick={() => go('live', runId)}>打开实时画面处理</button>}
                  {currentDecided && <div className="muted annotate-locked">标注已提交，不能修改。</div>}
                </div>
              </div>

              {current.candidates.length === 0 ? (
                <div className="empty">这一行没有可供选择的候选商品。请确认“无同款”，或选择“跳过”。</div>
              ) : (
                <div className="annotate-grid">
                  {current.candidates.map((c, i) => {
                    const on = canDecide ? checked.has(c.id) : (currentDecided?.cardIds.includes(c.id) ?? false)
                    const thumb = brokenThumbs.has(c.id) ? null : thumbUrl(runId, c.thumb)
                    const src = thumb ?? c.imageUrl ?? undefined
                    return (
                      <div
                        key={c.id}
                        className={`annotate-card${on ? ' on' : ''}${!canDecide ? ' locked' : ''}`}
                        onClick={(event) => {
                          if (event.detail > 1) return
                          if (!ali) { toggleCard(c.id); return }
                          cancelClick(c.id)
                          clickTimers.current.set(c.id, setTimeout(() => { clickTimers.current.delete(c.id); toggleCard(c.id) }, 250))
                        }}
                        onDoubleClick={() => { cancelClick(c.id); if (!ali && src) setZoom({ src, rotation: 0, caption: c.title ?? c.id }) }}
                        role="checkbox"
                        aria-checked={on}
                        aria-label={`选择商品：${c.title ?? c.id}`}
                        tabIndex={0}
                        onKeyDown={(event) => { if (event.target === event.currentTarget && (event.key === ' ' || event.key === 'Enter')) { event.preventDefault(); event.stopPropagation(); toggleCard(c.id) } }}
                      >
                        <span className="annotate-card-num">{i + 1}</span>
                        {src && (
                          <img
                            src={src}
                            alt=""
                            title="双击放大"
                            onDoubleClick={(e) => { e.stopPropagation(); cancelClick(c.id); setZoom({ src, rotation: 0, caption: c.title ?? c.id }) }}
                            onError={() => {
                              if (thumb) setBrokenThumbs((prev) => new Set(prev).add(c.id))
                            }}
                          />
                        )}
                        <div className="annotate-card-body">
                          {ali && editingQuote === c.id && canDecide ? (
                            <label className="ali-card-editor" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
                              单件成本（含运费）¥
                              <input autoFocus type="number" min="0.01" step="0.01" aria-label={`${c.title ?? c.id} 的单件成本`} value={quoteCost(quotes[c.id] ?? { price: '', shipping: '0' })}
                                onChange={(e) => { const value = e.target.value; saveQuoteDraft(current.key, { ...quoteRef.current, [c.id]: { price: value, shipping: '0', selected: value.trim() ? true : (quoteRef.current[c.id]?.selected ?? false) } }); if (value.trim()) setChecked((prev) => new Set(prev).add(c.id)) }}
                                onBlur={() => setEditingQuote(null)}
                                onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); setEditingQuote(null) } }} />
                            </label>
                          ) : (
                            <span className={`annotate-card-price${ali && canDecide ? ' ali-editable-price' : ''}`} title={ali && canDecide ? '双击输入或修改单件成本' : undefined}
                              onDoubleClick={ali && canDecide ? (e) => { e.stopPropagation(); cancelClick(c.id); setEditingQuote(c.id) } : undefined}>
                              {ali ? (displayQuotes[c.id] && quoteCost(displayQuotes[c.id]) ? `成本价 ¥${quoteCost(displayQuotes[c.id])}` : '未标注成本价') : <>{rub(c.price)} <span className="muted">{cny(c.price, rate)}</span></>}
                            </span>
                          )}
                          <span className="muted">月销 {c.sales ?? '-'}</span>
                          {!ali && <span className="muted">跟卖人数 {c.sellerCount ?? '暂无数据'}</span>}
                          {c.listedAt && <span className="muted">上架时间 {c.listedAt}</span>}
                          {c.url && (
                            <a href={c.url} target="_blank" rel="noreferrer" onClick={(e) => { e.stopPropagation(); pendingQuote.current = ali && canDecide && !quoteRef.current[c.id]?.price.trim() ? { row: current.key, id: c.id } : null }} onDoubleClick={(e) => e.stopPropagation()} className="annotate-card-link">
                              {c.title ?? c.id} <ExternalLink size={11} />
                            </a>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}

              {ali ? <div className="annotate-preview statusline"><span>有效报价 {validCosts.length}</span><span>平均成本 {validCosts.length ? '¥' + (validCosts.reduce((a, b) => a + b, 0) / validCosts.length).toFixed(2) : '-'}</span></div> : <div className="annotate-preview statusline">
                <span>最低价 {rub(preview.min)}</span>
                <span>销量前三价 {ranked.length ? ranked.map((c) => rub(c.price)).join(' / ') : '-'}</span>
                <span>前三月销 {ranked.length ? ranked.map((c) => c.sales).join(' / ') : '-'}</span>
                <span>平均价 {rub(preview.mean)}</span>
                {preview.warnings.map((w, i) => (
                  <span key={i} className="tag warn">
                    {w}
                  </span>
                ))}
              </div>}

              {canDecide && (
                <div className="annotate-actions">
                  <button className="btn" onClick={() => moveSel(-1)} title="上一行">
                    <ChevronUp size={14} /> 上一行
                  </button>
                  <button className="btn" onClick={() => moveSel(1)} title="下一行">
                    <ChevronDown size={14} /> 下一行
                  </button>
                  <span className="grow" />
                  <button className="btn" disabled={busy} onClick={() => void decide('skip')} title="S">
                    <SkipForward size={14} /> 跳过（S）
                  </button>
                  <button className="btn" disabled={busy} onClick={() => void decide('none')} title="N">
                    <X size={14} /> 无同款（N）
                  </button>
                  <button className="btn primary" disabled={busy || checked.size === 0} onClick={() => void decide('same')} title="Enter">
                    <Check size={14} /> {ali ? '确认成本' : '确认同款'}（Enter）
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>
      {zoom && (
        <div className="annotate-zoom" role="dialog" aria-label="大图预览" onClick={() => setZoom(null)}>
          <img className={`rot-${zoom.rotation}`} src={zoom.src} alt={zoom.caption} />
          <div className="annotate-zoom-caption">{zoom.caption}（点击空白处或按 Esc 关闭）</div>
        </div>
      )}
    </>
  )
}
