import { existsSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Paths, safeFile, TASK_FILE } from './paths'
import { describeInputs, type InputInfo } from './inputs'
import { type Collect, parseTask, type Task } from './schema'
import { HttpError } from './util'

export type TaskKind =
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

/** Which runner a task goes to. The schema keeps these blocks mutually exclusive, so at most one is set. */
export function kindOf(task: Task): TaskKind {
  if (task.sheet) return 'sheet'
  if (task.ozon) return 'ozon'
  if (task.ozonImage) return 'ozonImage'
  if (task.pluginCall) return 'pluginCall'
  if (task.sheetImages) return 'sheetImages'
  if (task.priceMatch) return 'priceMatch'
  if (task.ali1688PriceMatch) return 'ali1688PriceMatch'
  if (task.sheetMerge) return 'sheetMerge'
  if (task.skuCheck) return 'skuCheck'
  if (task.skuRecord) return 'skuRecord'
  if (task.ali1688Image) return 'ali1688Image'
  if (task.ali1688Detail) return 'ali1688Detail'
  if (task.ozonSeller) return 'ozonSeller'
  if (task.pricing) return 'pricing'
  if (task.lotmiOrders) return 'lotmiOrders'
  if (task.orderCost) return 'orderCost'
  return 'browser'
}

export interface TaskInfo {
  file: string
  name: string | null
  /** Shown as a hover hint on the task's node name in the workflow canvas. */
  description: string | null
  site: string | null
  /** `sheet` tasks read a spreadsheet and never open a browser. `ozon` tasks drive the Ozon search + favorite/collect flow. `pluginCall` tasks call functions of the dbe plugin. */
  kind: TaskKind
  valid: boolean
  errors: string[]
  modifiedAt: string
  /** Declared inputs, so a caller knows what a run can be given. */
  inputs: InputInfo[]
  /** Field names the task writes for each item, which later workflow nodes can reference. */
  outputs: string[]
  /** True when the task has an `erpList` step, which really lists products on the ERP and cannot be undone. */
  listing: boolean
  /** The task file's own `headless` default (true when the file doesn't set it or is invalid), so the run dialog can start with a matching checkbox state. */
  headless: boolean
}

function outputFields(task: Task): string[] {
  if (task.lotmiOrders || task.orderCost) return ['posting', 'sku', 'settle', 'weight', 'cost', 'status', 'reason']
  if (task.skuCheck) return ['sku', 'title', 'url']
  if (task.skuRecord) return ['count']
  if (task.ali1688PriceMatch) return ['名称', '进货价', '分表', '行号', '同款数', '成本价', '平均价¥', '同款商品明细', '同款链接', '搜索链接', '状态', '提示']
  if (task.sheetMerge) return ['file', 'outputFile', 'rows']
  if (task.sheet) return ['terms', 'count', 'rows']
  if (task.ozon) return ['term', 'sku', 'title', 'url', 'sales', 'turnover', 'isNew', 'reasons', 'favorited', 'collected', 'reviewed']
  if (task.ozonImage) return ['url', 'imageId', 'imageSrc', 'source', 'input']
  if (task.pluginCall) return ['call', 'ok', 'error', 'count', 'result']
  if (task.sheetImages) return ['sheet', 'row', 'name', 'cost', 'image', 'rotation', 'rowsFile']
  if (task.ali1688Image) return ['url', 'imageId', 'source', 'input']
  if (task.ali1688Detail) {
    return ['url', 'offerId', 'title', 'priceTiers', 'moq', 'sales', 'shopName', 'shopUrl', 'mainImage', 'skuProps', 'skus', 'source']
  }
  if (task.ozonSeller) {
    return [
      'shop',
      'sku',
      'title',
      'priceIndex',
      'ozonPrice',
      'otherPrice',
      'rule',
      'rate',
      'oldMax',
      'oldPromo',
      'newMax',
      'newPromo',
      'outcome',
      'url',
      'round',
      'error',
    ]
  }
  if (task.priceMatch) {
    return [
      '名称',
      '进货价',
      '同款数',
      '剔除数',
      '最低价₽',
      '销量前三价₽',
      '平均价₽',
      '最低价¥',
      '销量前三价¥',
      '销量前三月销量',
      '销量前三链接',
      '同款商品明细',
      '平均价¥',
      '同款价格₽',
      '提示',
      '状态',
      '分表',
      '行号',
      '同款链接',
      '搜索链接',
    ]
  }
  if (task.pricing) {
    return [
      '产品成本',
      '单品重量',
      '结算价',
      '渠道',
      '档位',
      '固定头程费',
      '每克尾程价',
      '头尾程总费用',
      '基础成本',
      '佣金',
      '货损',
      '利润',
      '现毛利率',
      '应得毛利率',
      '销售价',
      '保底价',
    ]
  }
  const collects: Collect[] = []
  if (task.collect) collects.push(task.collect)
  for (const s of task.steps) if (s.action === 'collect') collects.push(s.args)
  const names = new Set<string>()
  for (const c of collects) {
    for (const k of Object.keys(c.fields)) names.add(k)
    for (const k of Object.keys(c.detail?.fields ?? {})) names.add(k)
  }
  return [...names]
}

export class TaskLibrary {
  constructor(private paths: Paths) {}

  private pathOf(file: string): string {
    return safeFile(this.paths.tasks, file, TASK_FILE)
  }

  list(): TaskInfo[] {
    if (!existsSync(this.paths.tasks)) return []
    return readdirSync(this.paths.tasks)
      .filter((f) => TASK_FILE.test(f))
      .sort()
      .map((file) => {
        const full = join(this.paths.tasks, file)
        const text = readFileSync(full, 'utf8')
        const r = parseTask(text)
        return {
          file,
          name: r.ok ? r.task.name : null,
          description: r.ok ? (r.task.description ?? null) : null,
          site: r.ok ? (r.task.site ?? null) : null,
          kind: r.ok ? kindOf(r.task) : 'browser',
          valid: r.ok,
          errors: r.ok ? [] : r.errors,
          modifiedAt: new Date(statSync(full).mtimeMs).toISOString(),
          inputs: r.ok ? describeInputs(r.task.inputs) : [],
          outputs: r.ok ? outputFields(r.task) : [],
          listing: r.ok && r.task.steps.some((s) => s.action === 'erpList'),
          headless: r.ok ? r.task.headless : true,
        }
      })
  }

  read(file: string): string {
    const p = this.pathOf(file)
    if (!existsSync(p)) throw new HttpError(404, `task not found: ${file}`)
    return readFileSync(p, 'utf8')
  }

  load(file: string): Task {
    const r = parseTask(this.read(file))
    if (!r.ok) throw new HttpError(422, `task ${file} is invalid`, r.errors)
    return r.task
  }

  /** Atomic replace so a crash cannot leave half a YAML file. */
  write(file: string, text: string): void {
    const p = this.pathOf(file)
    const tmp = `${p}.tmp`
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, p)
  }

  remove(file: string): void {
    const p = this.pathOf(file)
    if (!existsSync(p)) throw new HttpError(404, `task not found: ${file}`)
    unlinkSync(p)
  }

  exists(file: string): boolean {
    return existsSync(this.pathOf(file))
  }
}
