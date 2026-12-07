import { prepareTask } from './inputs'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { computePricing, type Channel } from './pricing-calc'
import { RunFiles } from './output'
import { SAFE_NAME, type Paths } from './paths'
import type { RunEvent, RunResult } from './runner'
import type { PricingSpec, Task } from './schema'
import { errMsg } from './util'

export interface PricingRunOptions {
  files: RunFiles
  paths: Paths
  signal: AbortSignal
  /** Values for the task's declared inputs. Missing ones fall back to the defaults. */
  inputs?: Record<string, string>
  onEvent?: (e: RunEvent) => void
}

/** `cost`/`weight`/`settle`/etc. arrive as `number | string` after `${input.x}` substitution: a bound
 *  value is a string that must parse as a plain decimal number. */
function toNumber(v: number | string, field: string): number {
  if (typeof v === 'number') return v
  const t = v.trim()
  const n = Number(t)
  if (t === '' || !Number.isFinite(n)) throw new Error(`${field}不是有效的数字（收到“${v.slice(0, 40)}”）`)
  return n
}

export async function runPricingTask(task: Task, opts: PricingRunOptions): Promise<RunResult> {
  const { files, signal } = opts
  files.init()
  const log = (level: 'info' | 'warn' | 'error', message: string) => opts.onEvent?.({ type: 'log', level, message })

  const raw = prepareTask(task, opts.inputs).task.pricing
  if (!raw) throw new Error('this task has no "pricing" block')
  if (signal.aborted) return { status: 'cancelled', items: 0, pages: 0, errors: 0 }

  try {
    const spec = raw as PricingSpec
    const margin = toNumber(spec.margin, '应得毛利率')
    const commissionRate = toNumber(spec.commission, '佣金率')
    const damageRate = toNumber(spec.damage, '货损率')
    const headFee = spec.headFee !== undefined ? toNumber(spec.headFee, '固定头程费') : undefined
    const perGram = spec.perGram !== undefined ? toNumber(spec.perGram, '每克尾程价') : undefined

    if (spec.rows) {
      if (!SAFE_NAME.test(spec.rows)) throw new Error('无效的上游运行 ID')
      const upstream = new RunFiles(join(opts.paths.runs, spec.rows))
      if (!existsSync(upstream.csvPath) && !existsSync(upstream.itemsPath)) throw new Error('找不到上游订单结果')
      const rows = upstream.readItems()
      const existing = files.loadKeys()
      let count = files.readItems().length, errors = 0
      for (const [index, row] of rows.entries()) {
        if (signal.aborted) { files.finalizeCsv(); return { status: 'cancelled', items: count, pages: 0, errors } }
        const key = String(row._key ?? index)
        if (existing.has(key)) continue
        const costValue = row.cost
        const missingCost = costValue === null || costValue === undefined || String(costValue).trim() === ''
        const base = { ...row, _key: key, '产品成本': missingCost ? '' : costValue, '单品重量': row.weight ?? '', '结算价': row.settle ?? '', '渠道': spec.channel }
        if (row.status === '待核对' || row.weight == null || row.settle == null) {
          files.appendItem({ ...base, '状态': '待核对', '提示': row.reason || '价格或重量缺失', '销售价': '', '保底价': '' }); errors++
        } else if (missingCost) {
          files.appendItem({ ...base, '状态': '待补成本', '提示': '', '销售价': '', '保底价': '' })
        } else {
          try {
            const cost = toNumber(String(costValue), '产品成本')
            const weight = toNumber(String(row.weight), '单品重量')
            const settle = toNumber(String(row.settle), '结算价')
            const result = computePricing({ cost, weight, settle, channel: spec.channel as Channel, tier: spec.tier, margin, commissionRate, damageRate, headFee, perGram })
            files.appendItem({ ...base, '状态': '已计算', '提示': '', '档位': result.tier, '固定头程费': result.headFee, '每克尾程价': result.perGram, '头尾程总费用': Math.round((result.headFee + weight * result.perGram) * 100) / 100, '基础成本': result.base, '佣金': result.commission, '货损': result.damage, '利润': result.profit, '现毛利率': result.margin, '应得毛利率': margin, '销售价': result.price, '保底价': result.floor })
          } catch (e) {
            files.appendItem({ ...base, '状态': '待核对', '提示': errMsg(e).split('\n')[0], '销售价': '', '保底价': '' }); errors++
          }
        }
        count++
        opts.onEvent?.({ type: 'progress', items: count, pages: 1, errors })
      }
      files.finalizeCsv()
      return { status: 'succeeded', items: count, pages: 1, errors }
    }

    const cost = toNumber(spec.cost!, '产品成本')
    const weight = toNumber(spec.weight!, '单品重量')
    const settle = toNumber(spec.settle!, '结算价')

    const result = computePricing({
      cost,
      weight,
      settle,
      channel: spec.channel as Channel,
      tier: spec.tier,
      margin,
      commissionRate,
      damageRate,
      headFee,
      perGram,
    })

    files.appendItem({
      '产品成本': cost,
      '单品重量': weight,
      '结算价': settle,
      '渠道': spec.channel,
      '档位': result.tier,
      '固定头程费': result.headFee,
      '每克尾程价': result.perGram,
      '头尾程总费用': Math.round((result.headFee + weight * result.perGram) * 100) / 100,
      '基础成本': result.base,
      '佣金': result.commission,
      '货损': result.damage,
      '利润': result.profit,
      '现毛利率': result.margin,
      '应得毛利率': margin,
      '销售价': result.price,
      '保底价': result.floor,
      _key: 'pricing',
      _scrapedAt: new Date().toISOString(),
    })
    files.finalizeCsv()
    log('info', `已算出：利润 ${result.profit}，现毛利率 ${result.margin}，销售价 ${result.price}（档位：${result.tier}）`)
    opts.onEvent?.({ type: 'progress', items: 1, pages: 1, errors: 0 })
    return { status: 'succeeded', items: 1, pages: 1, errors: 0 }
  } catch (e) {
    const message = errMsg(e).split('\n')[0]
    log('error', message)
    files.finalizeCsv()
    return { status: 'failed', items: 0, pages: 0, errors: 1, error: message }
  }
}
