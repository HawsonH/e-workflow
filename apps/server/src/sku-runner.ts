import { join } from 'node:path'
import { prepareTask } from './inputs'
import { RunFiles } from './output'
import { type ReviewCandidate, readReview, writeReview } from './ozon-runner'
import { SAFE_NAME, type Paths } from './paths'
import type { RunResult } from './runner'
import type { Task } from './schema'
import { SkuDatabase } from './sku-db'
import { abortableSleep } from './util'

type Options = { files: RunFiles; paths: Paths; db: SkuDatabase; signal: AbortSignal; inputs?: Record<string, string> }
function sourceFiles(paths: Paths, id: string): RunFiles {
  if (!SAFE_NAME.test(id)) throw new Error('无效的上游运行 ID')
  return new RunFiles(join(paths.runs, id))
}

export async function runSkuCheck(task: Task, opts: Options): Promise<RunResult> {
  opts.files.init()
  const spec = prepareTask(task, opts.inputs).task.skuCheck!
  const rows = sourceFiles(opts.paths, spec.source).readItems()
  const unique = new Map<string, Record<string, unknown>>()
  for (const row of rows) if (/^\d+$/.test(String(row.sku ?? ''))) unique.set(String(row.sku), row)
  const candidates: ReviewCandidate[] = []
  for (const [sku, row] of unique) {
    const listings = opts.db.find(sku) as { shop: string }[]
    if (!listings.length) continue
    candidates.push({ key: sku, sku, term: spec.shop, title: String(row.title ?? ''), url: String(row.url ?? ''), sales: null, turnover: null, isNew: false, listedAt: null, reasons: ['已上架店铺：' + listings.map((l) => l.shop).join('、')], decision: 'pending' })
  }
  if (spec.reviewMode && !['人工审核', '自动审核'].includes(spec.reviewMode)) throw new Error('审核方式只能是人工审核或自动审核')
  if (candidates.length && spec.reviewMode === '自动审核') {
    writeReview(opts.files, { status: 'done', candidates: candidates.map((c) => ({ ...c, decision: 'approved' })), updatedAt: new Date().toISOString(), action: 'skuDuplicate' })
  } else if (candidates.length) {
    writeReview(opts.files, { status: 'awaiting', candidates, updatedAt: new Date().toISOString(), action: 'skuDuplicate' })
    while (!opts.signal.aborted) {
      const state = readReview(opts.files)
      if (state && state.candidates.every((c) => c.decision !== 'pending')) break
      await abortableSleep(500, opts.signal).catch(() => undefined)
    }
  }
  if (opts.signal.aborted) return { status: 'cancelled', items: 0, pages: 0, errors: 0 }
  const state = readReview(opts.files)
  const decisions = new Map(state?.candidates.map((c) => [c.sku, c.decision]) ?? [])
  let count = 0
  for (const [sku, row] of unique) {
    if (decisions.get(sku) === 'skipped') continue
    opts.files.appendItem({ ...row, sku }); count++
  }
  if (state) writeReview(opts.files, { ...state, status: 'done', updatedAt: new Date().toISOString() })
  opts.files.finalizeCsv()
  return { status: 'succeeded', items: count, pages: 0, errors: 0 }
}

export async function runSkuRecord(task: Task, opts: Options): Promise<RunResult> {
  opts.files.init()
  const spec = prepareTask(task, opts.inputs).task.skuRecord!
  const listing = spec.listing ? sourceFiles(opts.paths, spec.listing).readItems() : []
  const products = sourceFiles(opts.paths, spec.source).readItems()
  const count = spec.listing ? opts.db.record(spec.listing, listing, products) : 0
  opts.files.appendItem({ count }); opts.files.finalizeCsv()
  return { status: 'succeeded', items: count, pages: 0, errors: 0 }
}
