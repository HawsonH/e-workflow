import { Edit2, History, Search, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { api, fmtTime, type SkuListing } from '../api'
import type { Shared } from '../App'
import { Dialog, errorText } from '../ui'

export function SkuPage({ go, toast }: Shared) {
  const [query, setQuery] = useState('')
  const [shop, setShop] = useState('')
  const [rows, setRows] = useState<SkuListing[]>([])
  const [editing, setEditing] = useState<SkuListing | null>(null)
  const [newShop, setNewShop] = useState('')
  const [history, setHistory] = useState<{ action: string; data: string; at: string }[] | null>(null)
  const load = useCallback(() => { api.skus(query, shop).then(setRows).catch((e) => toast(errorText(e), true)) }, [query, shop, toast])
  useEffect(() => { const timer = window.setTimeout(load, 250); return () => window.clearTimeout(timer) }, [load])
  const save = async () => {
    if (!editing) return
    try {
      await api.updateSku(editing.sku, { shop: editing.shop, newShop, title: editing.title, url: editing.url, price: editing.price, strikePrice: editing.strike_price })
      setEditing(null); load(); toast('已保存')
    } catch (e) { toast(errorText(e), true) }
  }
  const remove = async (row: SkuListing) => {
    if (!window.confirm('删除 SKU ' + row.sku + ' 在店铺 ' + row.shop + ' 的记录？')) return
    try { await api.deleteSku(row.sku, row.shop); load(); toast('已删除') } catch (e) { toast(errorText(e), true) }
  }
  return <>
    <div className="bar"><h1>SKU 数据库</h1><span className="muted">{rows.length} 条记录</span></div>
    <div className="bar"><Search size={16} /><input className="field" placeholder="搜索 SKU 或商品名" value={query} onChange={(e) => setQuery(e.target.value)} /><input className="field" placeholder="筛选店铺" value={shop} onChange={(e) => setShop(e.target.value)} /></div>
    <div className="content" style={{ display: 'block', overflow: 'auto', padding: 16 }}>
      {rows.length === 0 ? <div className="empty">没有匹配的 SKU 记录</div> : <table className="grid"><thead><tr><th>SKU</th><th>商品</th><th>店铺</th><th>售价</th><th>划线价</th><th>状态</th><th>首次调价</th><th>出单调价</th><th>记录时间</th><th>操作</th></tr></thead><tbody>{rows.map((r) => <tr key={r.sku + ':' + r.shop}>
        <td className="mono">{r.sku}</td><td>{/^https?:\/\//i.test(r.url) ? <a href={r.url} target="_blank" rel="noreferrer">{r.title || r.sku}</a> : r.title || '-'}</td><td>{r.shop}</td><td>{r.price || '-'}</td><td>{r.strike_price || '-'}</td><td>{r.status}</td><td>{r.initial_stage === 'done' ? '已完成' : r.initial_stage === 'pending' ? '待核对' : '未完成'}</td><td>{r.order_stage === 'done' ? '已完成' : r.order_stage === 'pending' ? '待核对' : '未完成'}</td><td>{fmtTime(r.recorded_at)}</td><td><button className="btn icon" title="查看记录历史" onClick={() => void api.skuHistory(r.sku, r.shop).then(setHistory).catch((e) => toast(errorText(e), true))}><History size={14} /></button><button className="btn icon" title="查看来源运行" onClick={() => go('runs', r.source_run)}><Search size={14} /></button><button className="btn icon" title="编辑" onClick={() => { setEditing({ ...r }); setNewShop(r.shop) }}><Edit2 size={14} /></button><button className="btn icon danger" title="删除" onClick={() => void remove(r)}><Trash2 size={14} /></button></td>
      </tr>)}</tbody></table>}
    </div>
    {editing && <Dialog title={'编辑 SKU ' + editing.sku} onClose={() => setEditing(null)} actions={<><button className="btn" onClick={() => setEditing(null)}>取消</button><button className="btn primary" onClick={() => void save()}>保存</button></>}>
      <label>商品名称<input className="field" value={editing.title} onChange={(e) => setEditing({ ...editing, title: e.target.value })} /></label>
      <label>店铺<input className="field" value={newShop} onChange={(e) => setNewShop(e.target.value)} /></label>
      <label>商品链接<input className="field" value={editing.url} onChange={(e) => setEditing({ ...editing, url: e.target.value })} /></label>
      <label>售价<input className="field" value={editing.price} onChange={(e) => setEditing({ ...editing, price: e.target.value })} /></label>
      <label>划线价<input className="field" value={editing.strike_price} onChange={(e) => setEditing({ ...editing, strike_price: e.target.value })} /></label>
    </Dialog>}
    {history && <Dialog title="记录历史" onClose={() => setHistory(null)} actions={<button className="btn" onClick={() => setHistory(null)}>关闭</button>}>{history.map((event, i) => <div key={i}><strong>{fmtTime(event.at)}</strong>　{event.action === 'import' ? '上架记录' : event.action === 'initial_reprice' ? '首次调价' : event.action === 'order_reprice' ? '出单调价' : event.action === 'edit' ? '编辑' : '删除'}<div className="muted">{event.data}</div></div>)}</Dialog>}
  </>
}
