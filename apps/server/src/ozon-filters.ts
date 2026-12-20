import { z } from 'zod'

const condition = z.object({ field: z.enum(['newBadge', 'listedDays', 'sellerCount', 'price', 'reviews', 'sales']), min: z.number().nonnegative().optional(), max: z.number().nonnegative().optional() }).strict().superRefine((c, ctx) => {
  if (c.field !== 'newBadge' && c.min === undefined && c.max === undefined) ctx.addIssue({ code: 'custom', message: '请填写最小值或最大值' })
  if (c.min !== undefined && c.max !== undefined && c.min > c.max) ctx.addIssue({ code: 'custom', message: '最小值不能大于最大值' })
})
const filtersSchema = z.object({ mode: z.enum(['and', 'or']), groups: z.array(z.object({ mode: z.enum(['and', 'or']), conditions: z.array(condition).min(1).max(20) }).strict()).max(10) }).strict()
export type OzonFilters = z.infer<typeof filtersSchema>
export const DEFAULT_OZON_FILTERS: OzonFilters = { mode: 'and', groups: [{ mode: 'or', conditions: [{ field: 'newBadge' }, { field: 'sales', min: 200 }] }] }
export const FILTER_LABELS: Record<OzonFilters['groups'][number]['conditions'][number]['field'], string> = { newBadge: '绿色新品标', listedDays: '上架天数', sellerCount: '跟卖人数', price: '价格（₽）', reviews: '评论数量', sales: '月销量' }
export function parseOzonFilters(value: string): OzonFilters {
  try { return filtersSchema.parse(JSON.parse(value)) }
  catch { throw new Error('选品筛选条件格式不正确：请检查分组及数值范围') }
}
export function evaluateOzonFilters(filters: OzonFilters, values: Record<keyof typeof FILTER_LABELS, number | boolean | null>): { matched: boolean; reasons: string[]; missing: string[] } {
  const missing = new Set<string>()
  const reasons: string[] = []
  const groups = filters.groups.map((group) => {
    const results = group.conditions.map((c) => {
      const v = values[c.field]
      if (v === null) { missing.add(FILTER_LABELS[c.field]); return false }
      const ok = typeof v === 'boolean' ? v : (c.min === undefined || v >= c.min) && (c.max === undefined || v <= c.max)
      if (ok) reasons.push(`${FILTER_LABELS[c.field]}${typeof v === 'number' ? `(${v})` : ''}`)
      return ok
    })
    return group.mode === 'and' ? results.every(Boolean) : results.some(Boolean)
  })
  return { matched: groups.length === 0 || (filters.mode === 'and' ? groups.every(Boolean) : groups.some(Boolean)), reasons, missing: [...missing] }
}
