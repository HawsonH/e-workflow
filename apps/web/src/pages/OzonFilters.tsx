import { DEFAULT_OZON_FILTERS, FILTER_LABELS, type OzonFilters } from '../../../server/src/ozon-filters'

type Condition = OzonFilters['groups'][number]['conditions'][number]

export function OzonFiltersEditor({ value, onChange, readOnly = false }: { value: string; onChange: (value: string) => void; readOnly?: boolean }) {
  let filters: OzonFilters
  try { filters = value ? JSON.parse(value) as OzonFilters : DEFAULT_OZON_FILTERS; if (!Array.isArray(filters.groups)) throw new Error() } catch { return <span className="bad-text">筛选条件格式不正确，请在侧栏修正</span> }
  const update = (next: OzonFilters) => onChange(JSON.stringify(next))
  const groupChange = (index: number, group: OzonFilters['groups'][number]) => update({ ...filters, groups: filters.groups.map((g, i) => i === index ? group : g) })
  return <div className="ozon-filter-editor nodrag nowheel nopan">
    <label className="ozon-filter-mode">分组之间
      <select aria-label="分组之间的关系" value={filters.mode} disabled={readOnly} onChange={e => update({ ...filters, mode: e.target.value as 'and' | 'or' })}><option value="and">全部满足（与）</option><option value="or">任一满足（或）</option></select>
    </label>
    {filters.groups.map((group, gi) => <div className="ozon-filter-group" key={gi}>
      <div className="ozon-filter-mode"><b>条件组 {gi + 1}</b><select aria-label={`条件组 ${gi + 1} 的关系`} value={group.mode} disabled={readOnly} onChange={e => groupChange(gi, { ...group, mode: e.target.value as 'and' | 'or' })}><option value="and">全部满足（与）</option><option value="or">任一满足（或）</option></select>{!readOnly && <button type="button" onClick={() => update({ ...filters, groups: filters.groups.filter((_, i) => i !== gi) })}>删除组</button>}</div>
      {group.conditions.map((c, ci) => {
        const set = (next: Condition) => groupChange(gi, { ...group, conditions: group.conditions.map((item, i) => i === ci ? next : item) })
        return <div className="ozon-filter-condition" key={ci}>
          <div className="ozon-filter-mode"><select aria-label="筛选字段" value={c.field} disabled={readOnly} onChange={e => { const field = e.target.value as Condition['field']; set(field === 'newBadge' ? { field } : { field, min: 0 }) }}>{Object.entries(FILTER_LABELS).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select>{!readOnly && <button type="button" onClick={() => group.conditions.length === 1 ? update({ ...filters, groups: filters.groups.filter((_, i) => i !== gi) }) : groupChange(gi, { ...group, conditions: group.conditions.filter((_, i) => i !== ci) })}>删除</button>}</div>
          {c.field !== 'newBadge' && <div className="ozon-filter-range">{(['min', 'max'] as const).map(bound => <input key={bound} type="number" min="0" step={c.field === 'price' ? 'any' : '1'} aria-label={`${FILTER_LABELS[c.field]}${bound === 'min' ? '最小值' : '最大值'}`} placeholder={bound === 'min' ? '最小值（不限）' : '最大值（不限）'} disabled={readOnly} value={c[bound] ?? ''} onChange={e => { const next = { ...c }; if (e.target.value === '') delete next[bound]; else next[bound] = Number(e.target.value); set(next) }} />)}</div>}
        </div>
      })}
      {!readOnly && <button type="button" className="ozon-filter-add" onClick={() => groupChange(gi, { ...group, conditions: [...group.conditions, { field: 'reviews', min: 0 }] })}>＋ 添加条件</button>}
    </div>)}
    {!readOnly && <button type="button" className="ozon-filter-add" onClick={() => update({ ...filters, groups: [...filters.groups, { mode: 'and', conditions: [{ field: 'newBadge' }] }] })}>＋ 添加条件组</button>}
    {filters.groups.length === 0 && <span className="muted">未设置条件，所有商品均可进入候选。</span>}
  </div>
}
