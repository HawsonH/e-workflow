export type RunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'
export type NodeStatus = RunStatus | 'pending' | 'skipped'
export type EdgeWhen = 'success' | 'failure' | 'always'

/** One declared input of a task or a workflow. */
export interface InputInfo {
  name: string
  label: string | null
  /** Hover hint for this input's label, when the task declares one. */
  description: string | null
  default: string | null
  required: boolean
  /**
   * What the console offers instead of a text box. `of` names the input this one is read from:
   * a worksheet of a workbook, columns and filters of a worksheet, a warehouse of a shop.
   */
  pick?: PickKind
  of?: string
  /** Absent means text. */
  type?: InputType
  /** The values a `choice` input accepts. */
  options?: string[]
  /** Bounds and spinner step of a `number` input. */
  min?: number
  max?: number
  step?: number
}

export type PickKind = 'workbook' | 'worksheet' | 'columns' | 'column' | 'filters' | 'rows' | 'terms' | 'shop' | 'warehouse' | 'sellerShop'
export type InputType = 'text' | 'number' | 'choice' | 'boolean' | 'image'

export interface InputSpec {
  default?: string
  label?: string
  description?: string
  pick?: PickKind
  of?: string
  type?: InputType
  options?: string[]
  min?: number
  max?: number
  step?: number
}
export type InputSpecs = Record<string, InputSpec>

export interface ColumnInfo {
  name: string
  /** Rows below the header that have something in this column. */
  filled: number
  distinct: number
  /** Every value with its row count, or null when the column is free text or holds lists of words. */
  values: { value: string; count: number }[] | null
}

export interface SheetColumns {
  file: string
  sheet: string
  /** 1-based row of the header, null for an empty sheet. */
  headerRow: number | null
  columns: ColumnInfo[]
}

export interface SheetRowInfo {
  row: number
  name: string
  cost: string
  hasImage: boolean
}

export interface SheetRows {
  file: string
  sheet: string
  nameColumn: string
  costColumn: string
  imageColumn: string
  rows: SheetRowInfo[]
  truncated: boolean
}

export interface TermsPreview {
  rows: number
  terms: number
  chars: number
  limit: number
  sample: string[]
}

export interface ErpShop {
  name: string
  warehouses: string[]
}

/** The shops read off the卖家后台 switcher the last time an ozonSeller run logged in, for the `sellerShop` picker. */
export interface SellerShopCache {
  shops: string[]
  current: string | null
  updatedAt: string
}

export interface SellerShopsRefresh { runId: string }

export interface SheetFile {
  file: string
  size: number
  modifiedAt: string
}

export interface TaskInfo {
  file: string
  name: string | null
  /** Hover hint for the task's node name in the workflow canvas. */
  description: string | null
  site: string | null
  kind:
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
  valid: boolean
  errors: string[]
  modifiedAt: string
  inputs: InputInfo[]
  outputs: string[]
  /** The task has an `erpList` step: it really lists products on the ERP, which cannot be undone. */
  listing?: boolean
  /** The task file's own `headless` default, so the run dialog's checkbox can start in sync with it. */
  headless: boolean
}

export interface Run {
  id: string
  task_file: string
  task_name: string
  status: RunStatus
  trigger: string
  headless: number
  items: number
  pages: number
  errors: number
  error: string | null
  created_at: string
  started_at: string | null
  finished_at: string | null
}

export interface Schedule {
  id: number
  task_file: string
  cron: string
  enabled: number
  last_run_at: string | null
  next_run_at: string | null
}

export interface Profile {
  name: string
  savedAt: string
}

export interface SkuListing {
  sku: string; shop: string; title: string; url: string; price: string; strike_price: string
  status: string; recorded_at: string; source_run: string
  initial_stage: string | null; order_stage: string | null
}

export interface LoginStatus {
  profile: string
  label: string
  url: string
  saved: boolean
  savedAt: string | null
  tokenOk: boolean | null
  persistent?: boolean
  verifiedAt?: string | null
}

export interface WorkflowNodeDef {
  id: string
  task: string
  join: 'all' | 'any'
  inputs: Record<string, string>
  /** Input names shown as controls on the node. Absent means automatic (spreadsheet choices). */
  quick?: string[]
  x: number
  y: number
}

export interface WorkflowEdgeDef {
  from: string
  to: string
  when: EdgeWhen
}

export interface WorkflowDef {
  name: string
  inputs: InputSpecs
  nodes: WorkflowNodeDef[]
  edges: WorkflowEdgeDef[]
}

export interface WorkflowInfo {
  file: string
  name: string | null
  nodes: number | null
  valid: boolean
  errors: string[]
  modifiedAt: string
  inputs: InputInfo[]
}

export interface OutputPreview {
  count: number
  fields: string[]
  rows: Record<string, string | string[] | null>[]
}

export interface NodeState {
  id: string
  task: string
  status: NodeStatus
  run_id: string | null
  items: number
  errors: number
  error: string | null
  started_at: string | null
  finished_at: string | null
  inputs: Record<string, string>
  output: OutputPreview | null
  /** Set while this node's run waits for a person to decide on candidates. */
  review?: { pending: number; total: number; deadline: string | null; kind?: 'annotate' | 'skuDuplicate' } | null
  login?: { profile: string; label: string; url: string; since: string } | null
  /** Task runs this node had before it was rerun, oldest first. */
  earlier?: string[]
}

export interface WorkflowRun {
  id: string
  workflow_file: string
  workflow_name: string
  status: RunStatus
  trigger: string
  options: { headless?: boolean; inputs?: Record<string, string> } | null
  definition: WorkflowDef
  nodes: NodeState[]
  error: string | null
  created_at: string
  started_at: string | null
  finished_at: string | null
}

export interface SessionInfo {
  id: string
  url: string
  profile: string | null
  savedAt: string | null
  saveError: string | null
}

export interface LogEntry {
  ts: number
  level: string
  message: string
}

export interface Artifact {
  kind: 'screenshots' | 'html' | 'downloads'
  name: string
}

export interface ReviewCandidate {
  key: string
  term: string
  sku: string
  title: string | null
  url: string | null
  sales: number | null
  turnover: string | null
  isNew: boolean
  listedAt: string | null
  reasons: string[]
  decision: 'pending' | 'approved' | 'skipped'
  sourceImage?: string
  imageUrl?: string | null
}

export interface ReviewState {
  status: 'collecting' | 'awaiting' | 'done'
  candidates: ReviewCandidate[]
  updatedAt: string
  deadline?: string | null
  maxPerImage?: number
  /** 'reprice' when this review belongs to an ozonSeller price change instead of an ozon favorite/collect. */
  action?: 'reprice' | 'skuDuplicate'
}

/* ---- 识图标注: a priceMatch run's rows wait on a person to pick which candidates are the same product ---- */

export interface AnnotateCandidate {
  id: string
  title: string | null
  url: string | null
  price: number | null
  sales: number | null
  sellerCount?: number | null
  listedAt?: string | null
  thumb: string | null
  imageUrl: string | null
}

export type AnnotateRowStatus = 'searching' | 'ready' | 'done' | 'no-candidates' | 'skipped' | 'failed'

export interface AnnotateRow {
  key: string
  sheet: string
  row: number
  name: string
  cost: string
  image: string
  rotation: number
  status: AnnotateRowStatus
  candidates: AnnotateCandidate[]
  error: string | null
  /** The Ozon search-by-image results page this row's candidates came from. Absent on rows recorded
   * before this field existed. */
  searchUrl?: string | null
}

export interface AnnotateParams {
  salesAbove: number
  rubToCny: number
  outlierFactor: number
  warnRatio: number
}

export type AnnotateVerdict = 'same' | 'none' | 'skip'

export interface AnnotateDecision {
  verdict: AnnotateVerdict
  cardIds: string[]
  decidedAt: string
  quotes?: Record<string, AnnotateQuote>
}
export interface AnnotateQuote { price: string; shipping: string; selected?: boolean }

export interface AnnotateState {
  platform?: 'ozon' | '1688'
  runId: string
  stage: 'running' | 'finished'
  params: AnnotateParams
  rows: AnnotateRow[]
  /** All products in this run, including ones not searched yet. Absent in older runs. */
  totalRows?: number
  updatedAt: string
  decisions: Record<string, AnnotateDecision>
  drafts?: Record<string, Record<string, AnnotateQuote>>
  finish: boolean
}

export interface AnnotateSummary {
  id: string
  task_file: string
  task_name: string
  status: RunStatus
  created_at: string
  stage: 'running' | 'finished'
  total: number
  searched: number
  ready: number
  done: number
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public details?: string[],
  ) {
    super(message)
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (res.status === 204) return undefined as T
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new ApiError(res.status, data.error ?? res.statusText, Array.isArray(data.details) ? data.details : undefined)
  return data as T
}

const q = encodeURIComponent

/** Sends raw bytes. The server reads the body as is, so this is not JSON. */
async function upload<T>(path: string, file: File): Promise<T> {
  let res: Response
  try {
    res = await fetch(path, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: file })
  } catch {
    throw new Error('上传失败：无法连接本地服务或上传中连接中断。请检查服务是否仍在运行、文件是否可访问及磁盘空间，然后重试；若仍失败，请查看项目目录的 .server.err.log。')
  }
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new ApiError(res.status, data.error ?? res.statusText, Array.isArray(data.details) ? data.details : undefined)
  return data as T
}

/** Like `upload`, but POSTs: the server picks the stored name itself, so two drops named the same way never collide. */
async function uploadNamed<T>(path: string, file: File): Promise<T> {
  const res = await fetch(`${path}?name=${encodeURIComponent(file.name)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: await file.arrayBuffer(),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new ApiError(res.status, data.error ?? res.statusText, Array.isArray(data.details) ? data.details : undefined)
  return data as T
}

export const api = {
  tasks: () => call<TaskInfo[]>('GET', '/api/tasks'),
  task: (file: string) => call<{ file: string; content: string }>('GET', `/api/tasks/${q(file)}`),
  saveTask: (file: string, content: string) => call<{ saved: boolean }>('PUT', `/api/tasks/${q(file)}`, { content }),
  deleteTask: (file: string) => call<void>('DELETE', `/api/tasks/${q(file)}`),
  validate: (content: string) =>
    call<{ valid: boolean; errors: string[]; kind?: TaskInfo['kind']; inputs?: InputInfo[] }>('POST', '/api/validate', { content }),

  sheets: () => call<SheetFile[]>('GET', '/api/sheets'),
  worksheets: (file: string) => call<{ file: string; worksheets: string[] }>('GET', `/api/sheets/${q(file)}/worksheets`),
  sheetColumns: (file: string, sheet: string) => call<SheetColumns>('GET', `/api/sheets/${q(file)}/columns?sheet=${q(sheet)}`),
  sheetRows: (file: string, sheet: string, cols?: { name?: string; cost?: string; image?: string; imageOnly?: boolean }) =>
    call<SheetRows>(
      'GET',
      `/api/sheets/${q(file)}/rows?sheet=${q(sheet)}` +
        (cols?.name ? `&name=${q(cols.name)}` : '') +
        (cols?.cost ? `&cost=${q(cols.cost)}` : '') +
        (cols?.image ? `&image=${q(cols.image)}` : '') + (cols?.imageOnly ? '&imageOnly=1' : ''),
    ),
  sheetPreview: (o: { file: string; sheet: string; columns: string[]; where: Record<string, string[]> }) =>
    call<TermsPreview>('POST', '/api/sheets/preview', o),
  sheetTerms: (o: { file: string; sheet: string; columns: string[] }) =>
    call<{ terms: string[] }>('POST', '/api/sheets/terms', o),
  uploadSheet: (name: string, file: File) => upload<{ file: string; worksheets: string[] }>(`/api/sheets/${q(name)}`, file),
  deleteSheet: (file: string) => call<void>('DELETE', `/api/sheets/${q(file)}`),

  uploadImage: (file: File) => uploadNamed<{ file: string; path: string }>('/api/images', file),

  erpShops: () => call<{ shops: ErpShop[] }>('GET', '/api/erp/shops').then((r) => r.shops),
  skus: (search: string, shop: string) => call<SkuListing[]>('GET', '/api/skus?q=' + q(search) + '&shop=' + q(shop)),
  skuHistory: (sku: string, shop: string) => call<{ action: string; data: string; at: string }[]>('GET', '/api/skus/' + q(sku) + '/history?shop=' + q(shop)),
  updateSku: (sku: string, data: { shop: string; newShop: string; title: string; url: string; price: string; strikePrice: string }) => call<{ ok: boolean }>('PUT', '/api/skus/' + q(sku), data),
  deleteSku: (sku: string, shop: string) => call<{ ok: boolean }>('DELETE', '/api/skus/' + q(sku) + '?shop=' + q(shop)),
  clearSkus: () => call<{ ok: boolean; cleared: { products: number; listings: number; events: number } }>('POST', '/api/skus/clear'),

  sellerShops: () => call<SellerShopCache | null>('GET', '/api/ozon-seller/shops'),
  refreshSellerShops: () => call<SellerShopsRefresh>('POST', '/api/ozon-seller/shops/refresh'),
  focusLiveWindow: (id: string) => call<void>('POST', `/api/live/${q(id)}/focus`),

  runs: (limit = 200) => call<Run[]>('GET', `/api/runs?limit=${limit}`),
  run: (id: string) => call<Run>('GET', `/api/runs/${q(id)}`),
  startRun: (o: { file: string; headless?: boolean; maxPages?: number; maxItems?: number; inputs?: Record<string, string> }) =>
    call<Run>('POST', '/api/runs', o),
  cancelRun: (id: string) => call<Run>('POST', `/api/runs/${q(id)}/cancel`),
  resumeRun: (id: string) => call<Run>('POST', `/api/runs/${q(id)}/resume`),
  deleteRun: (id: string) => call<void>('DELETE', `/api/runs/${q(id)}`),
  items: (id: string, offset = 0, limit = 200) =>
    call<{ total: number; offset: number; items: Record<string, unknown>[] }>('GET', `/api/runs/${q(id)}/items?offset=${offset}&limit=${limit}`),
  logs: (id: string) => call<LogEntry[]>('GET', `/api/runs/${q(id)}/logs`),
  artifacts: (id: string) => call<Artifact[]>('GET', `/api/runs/${q(id)}/artifacts`),
  artifactUrl: (id: string, a: Artifact) => `/api/runs/${q(id)}/artifacts/${a.kind}/${q(a.name)}`,
  downloadUrl: (id: string, format: 'csv' | 'jsonl') => `/api/runs/${q(id)}/download?format=${format}`,
  openFolder: (id: string, file?: string) => call<{ ok: true; dir: string; selected: string | null }>('POST', `/api/runs/${q(id)}/open-folder`, { file }),
  review: (id: string) => call<ReviewState | null>('GET', `/api/runs/${q(id)}/review`),
  submitReview: (id: string, decisions: Record<string, 'approved' | 'skipped'>) =>
    call<ReviewState>('POST', `/api/runs/${q(id)}/review`, { decisions }),

  annotateList: () => call<AnnotateSummary[]>('GET', '/api/annotate'),
  saveAnnotateDraft: (id: string, row: string, quotes: Record<string, AnnotateQuote>) =>
    call<{ ok: true }>('POST', '/api/annotate/' + q(id) + '/draft', { row, quotes }),
  annotate: (id: string) => call<AnnotateState>('GET', `/api/annotate/${q(id)}`),
  decideAnnotate: (id: string, row: string, verdict: AnnotateVerdict, cardIds?: string[]) =>
    call<{ ok: true }>('POST', `/api/annotate/${q(id)}/decide`, { row, verdict, cardIds }),
  finishAnnotate: (id: string) => call<{ ok: true }>('POST', `/api/annotate/${q(id)}/finish`),

  schedules: () => call<Schedule[]>('GET', '/api/schedules'),
  createSchedule: (file: string, cron: string) => call<Schedule>('POST', '/api/schedules', { file, cron }),
  patchSchedule: (id: number, p: { cron?: string; enabled?: boolean }) => call<Schedule>('PATCH', `/api/schedules/${id}`, p),
  deleteSchedule: (id: number) => call<void>('DELETE', `/api/schedules/${id}`),

  workflows: () => call<WorkflowInfo[]>('GET', '/api/workflows'),
  workflow: (file: string) => call<{ file: string; workflow: WorkflowDef }>('GET', `/api/workflows/${q(file)}`),
  saveWorkflow: (file: string, workflow: WorkflowDef) => call<{ saved: boolean }>('PUT', `/api/workflows/${q(file)}`, { workflow }),
  deleteWorkflow: (file: string) => call<void>('DELETE', `/api/workflows/${q(file)}`),
  validateWorkflow: (workflow: WorkflowDef) =>
    call<{ valid: boolean; errors: string[] }>('POST', '/api/workflows/validate', { workflow }),
  workflowRuns: (file?: string, limit = 30) =>
    call<WorkflowRun[]>('GET', `/api/workflow-runs?limit=${limit}${file ? `&workflow=${q(file)}` : ''}`),
  workflowRun: (id: string) => call<WorkflowRun>('GET', `/api/workflow-runs/${q(id)}`),
  startWorkflowRun: (o: { file: string; headless?: boolean; inputs?: Record<string, string> }) =>
    call<WorkflowRun>('POST', '/api/workflow-runs', o),
  cancelWorkflowRun: (id: string) => call<WorkflowRun>('POST', `/api/workflow-runs/${q(id)}/cancel`),
  rerunWorkflowNode: (id: string, node: string, downstream = false) =>
    call<WorkflowRun>('POST', `/api/workflow-runs/${q(id)}/nodes/${q(node)}/rerun`, { downstream }),
  deleteWorkflowRun: (id: string) => call<void>('DELETE', `/api/workflow-runs/${q(id)}`),

  profiles: () => call<Profile[]>('GET', '/api/profiles'),
  logins: () => call<{ sites: LoginStatus[]; ali1688VerifiedAt: string | null }>('GET', '/api/logins'),
  check1688Login: () => call<{ authenticated: boolean; reason: string | null }>('GET', '/api/logins/ali1688'),
  deleteProfile: (name: string) => call<void>('DELETE', `/api/profiles/${q(name)}`),
  sessions: () => call<SessionInfo[]>('GET', '/api/sessions'),
  open1688Login: () => call<SessionInfo>('POST', '/api/sessions/ali1688', {}),
  openLotmiSellerLogin: () => call<SessionInfo>('POST', '/api/sessions/lotmi-seller', {}),
  openSession: (o: { url: string; profile?: string; headless?: boolean }) => call<SessionInfo>('POST', '/api/sessions', o),
  saveSession: (id: string, profile: string) => call<{ profile: string }>('POST', `/api/sessions/${q(id)}/save`, { profile }),
  closeSession: (id: string) => call<void>('DELETE', `/api/sessions/${q(id)}`),
}

export const liveUrl = (id: string) => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/live/${encodeURIComponent(id)}`

export const isActive = (s: RunStatus) => s === 'queued' || s === 'running'

export function fmtTime(iso: string | null): string {
  if (!iso) return '-'
  const d = new Date(iso)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

export function fmtDuration(from: string | null, to: string | null): string {
  if (!from) return '-'
  const ms = (to ? new Date(to).getTime() : Date.now()) - new Date(from).getTime()
  const s = Math.max(0, Math.round(ms / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`
}
