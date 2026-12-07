import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { Store } from './db'
import { RunFiles } from './output'
import type { Paths } from './paths'

export class SkuDatabase {
  constructor(private store: Store) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS sku_products (sku TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', url TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sku_listings (sku TEXT NOT NULL, shop TEXT NOT NULL, price TEXT NOT NULL DEFAULT '', strike_price TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, recorded_at TEXT NOT NULL, source_run TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (sku, shop));
      CREATE TABLE IF NOT EXISTS sku_events (id INTEGER PRIMARY KEY, sku TEXT NOT NULL, shop TEXT NOT NULL, action TEXT NOT NULL, data TEXT NOT NULL, at TEXT NOT NULL, UNIQUE (sku, shop, action, data));
      CREATE TABLE IF NOT EXISTS sku_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `)
  }

  find(sku: string) {
    return this.store.db.prepare("SELECT sku,shop,price,strike_price,status,recorded_at,source_run FROM sku_listings WHERE sku=? AND deleted=0 ORDER BY shop").all(sku)
  }

  history(sku: string, shop: string) {
    return this.store.db.prepare('SELECT action,data,at FROM sku_events WHERE sku=? AND shop=? ORDER BY at DESC, id DESC').all(sku, shop)
  }

  list(query: string, shop: string) {
    return this.store.db.prepare(`SELECT l.*, p.title, p.url FROM sku_listings l JOIN sku_products p ON p.sku=l.sku
      WHERE l.deleted=0 AND (l.sku LIKE ? OR p.title LIKE ?) AND l.shop LIKE ? ORDER BY l.recorded_at DESC LIMIT 500`)
      .all('%' + query + '%', '%' + query + '%', '%' + shop + '%')
  }

  /** Clear only the local SKU cache. Online ERP favorites/listings and run artifacts are untouched. */
  clear(): { products: number; listings: number; events: number } {
    const db = this.store.db
    const counts = Object.fromEntries(['sku_products', 'sku_listings', 'sku_events'].map((table) => [table, Number((db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count)])) as Record<string, number>
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec('DELETE FROM sku_events; DELETE FROM sku_listings; DELETE FROM sku_products;')
      db.prepare("INSERT INTO sku_meta (key,value) VALUES ('historyCutoffMs',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(Date.now()))
      db.exec('COMMIT')
    } catch (e) { db.exec('ROLLBACK'); throw e }
    return { products: counts.sku_products, listings: counts.sku_listings, events: counts.sku_events }
  }

  record(runId: string, rows: Record<string, unknown>[], products: Record<string, unknown>[] = []): number {
    const db = this.store.db
    let count = 0
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const row of rows) {
        const sku = String(row.sku ?? '').trim(), shop = String(row.shop ?? '').trim()
        if (!/^\d+$/.test(sku) || !shop || !['上架成功', '已上架'].includes(String(row.status))) continue
        const details = products.find((p) => String(p.sku ?? '') === sku)
        const existingEvent = db.prepare("SELECT 1 FROM sku_events WHERE sku=? AND shop=? AND action='import' AND json_extract(data,'$.runId')=?").get(sku, shop, runId)
        if (existingEvent) continue
        const at = String(row._scrapedAt ?? new Date().toISOString())
        db.prepare(`INSERT INTO sku_products (sku,title,url,updated_at) VALUES (?,?,?,?) ON CONFLICT(sku) DO UPDATE SET title=CASE WHEN excluded.title<>'' THEN excluded.title ELSE title END,url=CASE WHEN excluded.url<>'' THEN excluded.url ELSE url END,updated_at=excluded.updated_at`)
          .run(sku, String(details?.title ?? ''), String(details?.url ?? ''), at)
        const data = JSON.stringify({ runId, sku, shop, status: row.status, price: row.price ?? '', strikePrice: row.strikePrice ?? '' })
        const event = db.prepare("INSERT OR IGNORE INTO sku_events (sku,shop,action,data,at) VALUES (?,?, 'import',?,?)").run(sku, shop, data, at)
        if (!event.changes) continue
        db.prepare(`INSERT INTO sku_listings (sku,shop,price,strike_price,status,recorded_at,source_run) VALUES (?,?,?,?,?,?,?)
          ON CONFLICT(sku,shop) DO UPDATE SET price=CASE WHEN excluded.price<>'' THEN excluded.price ELSE price END,strike_price=CASE WHEN excluded.strike_price<>'' THEN excluded.strike_price ELSE strike_price END,status=excluded.status,recorded_at=excluded.recorded_at,source_run=excluded.source_run WHERE deleted=0 AND excluded.recorded_at>=recorded_at`)
          .run(sku, shop, String(row.price ?? ''), String(row.strikePrice ?? ''), String(row.status), at, runId)
        count++
      }
      db.exec('COMMIT')
    } catch (e) { db.exec('ROLLBACK'); throw e }
    return count
  }

  importHistory(paths: Paths): number {
    let count = 0
    const cutoff = Number((this.store.db.prepare("SELECT value FROM sku_meta WHERE key='historyCutoffMs'").get() as { value?: string } | undefined)?.value ?? '0')
    if (!existsSync(paths.runs)) return count
    for (const dir of readdirSync(paths.runs, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue
      const path = join(paths.runs, dir.name)
      if (cutoff > 0 && statSync(path).mtimeMs <= cutoff) continue
      const files = new RunFiles(path)
      const rows = files.readItems().filter((r) => String(r._key ?? '').startsWith('erp:'))
      if (rows.length) count += this.record(dir.name, rows)
    }
    return count
  }

  update(sku: string, shop: string, input: { newShop: string; title: string; url: string; price: string; strikePrice: string }) {
    const db = this.store.db, at = new Date().toISOString()
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = db.prepare('UPDATE sku_listings SET shop=?,price=?,strike_price=? WHERE sku=? AND shop=? AND deleted=0').run(input.newShop, input.price, input.strikePrice, sku, shop)
      if (!result.changes) { db.exec('ROLLBACK'); return false }
      if (shop !== input.newShop) db.prepare("INSERT OR IGNORE INTO sku_listings (sku,shop,status,recorded_at,source_run,deleted) VALUES (?,?,'已删除',?,'',1)").run(sku, shop, at)
      db.prepare('UPDATE sku_products SET title=?,url=?,updated_at=? WHERE sku=?').run(input.title, input.url, at, sku)
      db.prepare("INSERT INTO sku_events (sku,shop,action,data,at) VALUES (?,?,'edit',?,?)").run(sku, shop, JSON.stringify({ ...input, at }), at)
      db.exec('COMMIT'); return true
    } catch (e) { db.exec('ROLLBACK'); throw e }
  }

  remove(sku: string, shop: string): boolean {
    const db = this.store.db, at = new Date().toISOString()
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = db.prepare('UPDATE sku_listings SET deleted=1 WHERE sku=? AND shop=? AND deleted=0').run(sku, shop)
      if (result.changes) db.prepare("INSERT INTO sku_events (sku,shop,action,data,at) VALUES (?,?,'delete',?,?)").run(sku, shop, JSON.stringify({ at }), at)
      db.exec('COMMIT'); return Boolean(result.changes)
    } catch (e) { db.exec('ROLLBACK'); throw e }
  }
}
