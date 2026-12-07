import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Paths } from './paths'

/**
 * Two small JSON files shared by every `ozonSeller` run, written atomically (temp file + rename) so a crash
 * mid-write can never leave either half written:
 *   - ozon-seller-shops.json: the shop list read off the卖家后台 switcher, for the `sellerShop` picker.
 *   - ozon-seller-ledger.json: per shop+sku, the 最高价格 this runner last wrote and what it computed it from,
 *     so a repeated "两处都没有竞价" fallback takes 49% of the original price instead of compounding.
 */

export interface SellerShopCache {
  shops: string[]
  current: string | null
  updatedAt: string
}

function shopsPath(paths: Paths): string {
  return join(paths.data, 'ozon-seller-shops.json')
}

export function readSellerShops(paths: Paths): SellerShopCache | null {
  const p = shopsPath(paths)
  if (!existsSync(p)) return null
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as SellerShopCache
  } catch {
    return null
  }
}

function writeJsonAtomic(path: string, value: unknown): void {
  const tmp = `${path}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2))
  renameSync(tmp, path)
}

export function writeSellerShops(paths: Paths, shops: string[], current: string | null): void {
  writeJsonAtomic(shopsPath(paths), { shops, current, updatedAt: new Date().toISOString() })
}

export interface LedgerEntry {
  /** The 最高价格 this field held before this runner ever touched it. */
  original: number
  /** The 最高价格 this runner wrote most recently. */
  written: number
  updatedAt: string
}

type Ledger = Record<string, LedgerEntry>

function ledgerPath(paths: Paths): string {
  return join(paths.data, 'ozon-seller-ledger.json')
}

function ledgerKey(shop: string, sku: string): string {
  return `${shop}\u0000${sku}`
}

function readLedger(paths: Paths): Ledger {
  const p = ledgerPath(paths)
  if (!existsSync(p)) return {}
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as Ledger
  } catch {
    return {}
  }
}

/** The original 最高价格 to use as the fallback base: the ledger's remembered original when the field still
 *  holds the value this runner last wrote there (nobody else changed it since), else `currentMax` itself. */
export function ledgerOriginalFor(paths: Paths, shop: string, sku: string, currentMax: number): number {
  const entry = readLedger(paths)[ledgerKey(shop, sku)]
  if (entry && Math.abs(entry.written - currentMax) < 0.01) return entry.original
  return currentMax
}

/** Records what a successful write was based on: `original` is the value used as the fallback base
 *  (carried over from an earlier entry when this call itself came from the 0.49 fallback). */
export function recordLedger(paths: Paths, shop: string, sku: string, original: number, written: number): void {
  const ledger = readLedger(paths)
  ledger[ledgerKey(shop, sku)] = { original, written, updatedAt: new Date().toISOString() }
  writeJsonAtomic(ledgerPath(paths), ledger)
}
