import { join } from 'node:path'
import { erpTokenFromState } from './ozon-runner'
import type { Paths } from './paths'
import { errMsg, HttpError } from './util'

/**
 * Reads from the 毛子ERP API with the token of the saved login (profiles/maozierp.json):
 *  - the shops of the account, so the console can offer them as a list instead of asking for a typed name;
 *  - the listing records ("上架记录"), so a listing run can check that the ERP really took the products.
 * The token stays in this file: it is not logged and not part of any response.
 */

/** The saved login the ERP nodes use. */
export const ERP_PROFILE = 'maozierp'
const ERP_ORIGIN = 'https://ozon.maozierp.com'
const DEFAULT_API = 'https://api.maozierp.com'
const TIMEOUT_MS = 15_000

export interface ErpShop {
  name: string
  /** Names offered by the listing dialog's warehouse drop-down, besides "不选择仓库". */
  warehouses: string[]
}

/** One row of the ERP's listing records. */
export interface ImportLog {
  id: number
  sku: string
  /** Numeric status, 1 on every successful record seen so far. */
  status: number
  /** "all_imported" once every product of the record is on Ozon. */
  importStatus: string
  shopName: string
  price: number | null
  oldPrice: number | null
  createTime: string
  errorMsg: string
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

/** Read each call, so a test (or a different ERP address) can change it without a restart. */
const apiBase = () => (process.env.WEBSPIDER_ERP_API?.trim() || DEFAULT_API).replace(/\/+$/, '')

function shopsOf(body: unknown): ErpShop[] {
  const list = isObject(body) && isObject(body.data) ? body.data.data : undefined
  if (!Array.isArray(list)) throw new HttpError(502, '毛子ERP返回的店铺数据格式不对')
  const shops: ErpShop[] = []
  for (const s of list) {
    if (!isObject(s) || typeof s.name !== 'string' || s.name.trim() === '') continue
    const warehouses = Array.isArray(s.warehouse)
      ? s.warehouse.flatMap((w) => (isObject(w) && typeof w.name === 'string' && w.name.trim() !== '' ? [w.name] : []))
      : []
    shops.push({ name: s.name, warehouses: [...new Set(warehouses)] })
  }
  return shops
}

/** GET a path of the ERP API. `what` names the data in the timeout message ("店铺", "上架记录"). */
async function erpGet(paths: Paths, pathAndQuery: string, what: string): Promise<unknown> {
  const token = erpTokenFromState(join(paths.profiles, `${ERP_PROFILE}.json`))
  if (!token) {
    throw new HttpError(409, `还没有毛子ERP的登录态：先在“任务”页点“登录站点”，登录 ${ERP_ORIGIN} 后保存为 ${ERP_PROFILE}`)
  }
  let res: Response
  try {
    res = await fetch(`${apiBase()}${pathAndQuery}`, {
      headers: { authorization: `Bearer ${token}`, client: 'pc', origin: ERP_ORIGIN, accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (e) {
    const timedOut = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')
    // The message of a fetch failure never holds the request headers, so the token cannot leak through it.
    throw new HttpError(502, timedOut ? `读取毛子ERP${what}超时，请稍后重试` : `连不上毛子ERP：${errMsg(e)}`)
  }
  const body: unknown = await res.json().catch(() => null)
  const expired = res.status === 401 || res.status === 403 || (isObject(body) && body.code === -1)
  if (expired) throw new HttpError(409, `毛子ERP登录已过期，请重新登录：在“任务”页点“登录站点”，登录后保存为 ${ERP_PROFILE}`)
  if (!res.ok) throw new HttpError(502, `毛子ERP返回了 HTTP ${res.status}`)
  return body
}

export async function fetchErpShops(paths: Paths): Promise<ErpShop[]> {
  return shopsOf(await erpGet(paths, '/api.shop/lists?page=1&page_size=1000&scene=erp', '店铺'))
}

const pad2 = (n: number) => String(n).padStart(2, '0')
const dateOf = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
const asNumber = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  return Number.isFinite(n) ? n : null
}

function logsOf(body: unknown): ImportLog[] {
  const list = isObject(body) && isObject(body.data) ? body.data.data : undefined
  if (!Array.isArray(list)) throw new HttpError(502, '毛子ERP返回的上架记录格式不对')
  const logs: ImportLog[] = []
  for (const r of list) {
    if (!isObject(r)) continue
    const id = asNumber(r.id)
    if (id === null || r.sku == null) continue
    logs.push({
      id,
      sku: String(r.sku),
      status: asNumber(r.status) ?? 0,
      importStatus: typeof r.import_status === 'string' ? r.import_status : '',
      shopName: typeof r.shop_name === 'string' ? r.shop_name : '',
      price: asNumber(r.price),
      oldPrice: asNumber(r.old_price),
      createTime: typeof r.create_time === 'string' ? r.create_time : '',
      errorMsg: typeof r.error_msg === 'string' ? r.error_msg : '',
    })
  }
  return logs
}

/**
 * The listing records of one SKU from yesterday to tomorrow (the day on each side covers time zone differences).
 * Newest first is not promised: compare `id`, which only grows.
 */
export async function fetchImportLogs(paths: Paths, sku: string, now: Date = new Date()): Promise<ImportLog[]> {
  const day = 86_400_000
  const q = new URLSearchParams({
    page: '1',
    page_size: '20',
    offer_id: '',
    sku,
    start_date: dateOf(new Date(now.getTime() - day)),
    end_date: dateOf(new Date(now.getTime() + day)),
  })
  return logsOf(await erpGet(paths, `/api.product.import_logs/index?${q.toString()}`, '上架记录'))
}
