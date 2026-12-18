import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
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
      CREATE TABLE IF NOT EXISTS sku_stages (sku TEXT NOT NULL, shop TEXT NOT NULL, stage TEXT NOT NULL, state TEXT NOT NULL, at TEXT NOT NULL, run_id TEXT NOT NULL, data TEXT NOT NULL DEFAULT '{}', PRIMARY KEY(sku, shop, stage));
    `)
  }

  find(sku: string) {
    return this.store.db.prepare("SELECT sku,shop,price,strike_price,status,recorded_at,source_run FROM sku_listings WHERE sku=? AND deleted=0 ORDER BY shop").all(sku)
  }

  history(sku: string, shop: string) {
    return this.store.db.prepare('SELECT action,data,at FROM sku_events WHERE sku=? AND shop=? ORDER BY at DESC, id DESC').all(sku, shop)
  }

  list(query: string, shop: string) {
    return this.store.db.prepare(`SELECT l.*, p.title, p.url,
      (SELECT state FROM sku_stages s WHERE s.sku=l.sku AND s.shop=l.shop AND s.stage='initial') AS initial_stage,
      (SELECT state FROM sku_stages s WHERE s.sku=l.sku AND s.shop=l.shop AND s.stage='order') AS order_stage
      FROM sku_listings l JOIN sku_products p ON p.sku=l.sku
      WHERE l.deleted=0 AND (l.sku LIKE ? OR p.title LIKE ?) AND l.shop LIKE ? ORDER BY l.recorded_at DESC LIMIT 500`)
      .all('%' + query + '%', '%' + query + '%', '%' + shop + '%')
  }

  /** Clear only the local SKU cache. Online ERP favorites/listings and run artifacts are untouched. */
  clear(): { products: number; listings: number; events: number } {
    const db = this.store.db
    const counts = Object.fromEntries(['sku_products', 'sku_listings', 'sku_events'].map((table) => [table, Number((db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count)])) as Record<string, number>
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec('DELETE FROM sku_events; DELETE FROM sku_stages; DELETE FROM sku_listings; DELETE FROM sku_products;')
      db.prepare("INSERT INTO sku_meta (key,value) VALUES ('historyCutoffMs',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(Date.now()))
      db.exec('COMMIT')
    } catch (e) { db.exec('ROLLBACK'); throw e }
    return { products: counts.sku_products, listings: counts.sku_listings, events: counts.sku_events }
  }

  stage(sku: string, shop: string, stage: 'initial' | 'order'): string | null {
    return (this.store.db.prepare('SELECT state FROM sku_stages WHERE sku=? AND shop=? AND stage=?').get(sku, shop, stage) as { state: string } | undefined)?.state ?? null
  }

  claimStage(sku: string, shop: string, stage: 'initial' | 'order', runId: string, data: Record<string, unknown> = {}, repeat = false): boolean {
    const db = this.store.db, at = new Date().toISOString()
    db.exec('BEGIN IMMEDIATE')
    try {
      const deleted = db.prepare('SELECT deleted FROM sku_listings WHERE sku=? AND shop=?').get(sku, shop) as { deleted: number } | undefined
      if (deleted?.deleted) { db.exec('COMMIT'); return false }
      const previous = repeat ? db.prepare("SELECT at,run_id,data FROM sku_stages WHERE sku=? AND shop=? AND stage=? AND state='done'").get(sku, shop, stage) : undefined
      const payload = previous ? { ...data, previousStage: previous } : data
      const result = db.prepare("INSERT INTO sku_stages(sku,shop,stage,state,at,run_id,data) VALUES (?,?,?,'pending',?,?,?) ON CONFLICT(sku,shop,stage) DO UPDATE SET state='pending',at=excluded.at,run_id=excluded.run_id,data=excluded.data WHERE sku_stages.state='done' AND ?=1").run(sku, shop, stage, at, runId, JSON.stringify(payload), repeat ? 1 : 0)
      if (result.changes) {
        db.prepare("INSERT OR IGNORE INTO sku_products(sku,title,url,updated_at) VALUES (?,?,?,?)").run(sku, String(data.title ?? ''), String(data.url ?? ''), at)
        db.prepare("INSERT OR IGNORE INTO sku_listings(sku,shop,status,recorded_at,source_run) VALUES (?,?,'上架状态待核对',?,?)").run(sku, shop, at, runId)
      }
      db.exec('COMMIT')
      return Boolean(result.changes)
    } catch (e) { db.exec('ROLLBACK'); throw e }
  }

  releaseStage(sku: string, shop: string, stage: 'initial' | 'order', runId: string): void {
    const row = this.store.db.prepare("SELECT data FROM sku_stages WHERE sku=? AND shop=? AND stage=? AND state='pending' AND run_id=?").get(sku, shop, stage, runId) as { data: string } | undefined
    const previous = row ? (JSON.parse(row.data) as { previousStage?: { at: string; run_id: string; data: string } }).previousStage : undefined
    if (previous) {
      this.store.db.prepare("UPDATE sku_stages SET state='done',at=?,run_id=?,data=? WHERE sku=? AND shop=? AND stage=? AND state='pending' AND run_id=?").run(previous.at, previous.run_id, previous.data, sku, shop, stage, runId)
      return
    }
    this.store.db.prepare("DELETE FROM sku_stages WHERE sku=? AND shop=? AND stage=? AND state='pending' AND run_id=?").run(sku, shop, stage, runId)
  }

  completeStage(sku: string, shop: string, stage: 'initial' | 'order', runId: string, data: Record<string, unknown>, at = new Date().toISOString()): void {
    const db = this.store.db
    db.exec('BEGIN IMMEDIATE')
    try {
      const changed = db.prepare("UPDATE sku_stages SET state='done',at=?,data=? WHERE sku=? AND shop=? AND stage=? AND state='pending' AND run_id=?").run(at, JSON.stringify(data), sku, shop, stage, runId)
      if (!changed.changes) throw new Error('改价状态已变化，无法记录完成')
      db.prepare("INSERT OR IGNORE INTO sku_products (sku,title,url,updated_at) VALUES (?,?,?,?)").run(sku, String(data.title ?? ''), String(data.url ?? ''), at)
      db.prepare("INSERT OR IGNORE INTO sku_listings (sku,shop,status,recorded_at,source_run) VALUES (?,?,'上架状态待核对',?,?)").run(sku, shop, at, runId)
      db.prepare('INSERT OR IGNORE INTO sku_events (sku,shop,action,data,at) VALUES (?,?,?,?,?)').run(sku, shop, stage === 'initial' ? 'initial_reprice' : 'order_reprice', JSON.stringify({ runId, ...data }), at)
      db.exec('COMMIT')
    } catch (e) { db.exec('ROLLBACK'); throw e }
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
      const items = files.readItems()
      const rows = items.filter((r) => String(r._key ?? '').startsWith('erp:'))
      if (rows.length) count += this.record(dir.name, rows)
      for (const row of items.filter((r) => r.outcome === '已写入')) {
        const sku = String(row.sku ?? ''), shop = String(row.shop ?? '')
        if (!/^\d+$/.test(sku) || !shop) continue
        const at = String(row._scrapedAt ?? new Date().toISOString())
        if (cutoff && Date.parse(at) <= cutoff) continue
        if (this.claimStage(sku, shop, 'initial', dir.name, row)) this.completeStage(sku, shop, 'initial', dir.name, row, at)
      }
    }
    const ledgerPath = join(paths.data, 'ozon-seller-ledger.json')
    if (existsSync(ledgerPath)) {
      try {
        const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8')) as Record<string, { updatedAt?: string; original?: number; written?: number }>
        for (const [key, entry] of Object.entries(ledger)) {
          const [shop, sku] = key.split('\u0000')
          if (!shop || !/^\d+$/.test(sku ?? '') || !entry.updatedAt || !Number.isFinite(Date.parse(entry.updatedAt)) || (cutoff && Date.parse(entry.updatedAt) <= cutoff)) continue
          if (this.claimStage(sku, shop, 'initial', 'legacy-ledger', entry)) this.completeStage(sku, shop, 'initial', 'legacy-ledger', entry, entry.updatedAt)
        }
      } catch { /* An unreadable old ledger is not evidence of a successful change. */ }
    }
    return count
  }

  update(sku: string, shop: string, input: { newShop: string; title: string; url: string; price: string; strikePrice: string }) {
    const db = this.store.db, at = new Date().toISOString()
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = db.prepare('UPDATE sku_listings SET shop=?,price=?,strike_price=? WHERE sku=? AND shop=? AND deleted=0').run(input.newShop, input.price, input.strikePrice, sku, shop)
      if (!result.changes) { db.exec('ROLLBACK'); return false }
      if (shop !== input.newShop) db.prepare('UPDATE sku_stages SET shop=? WHERE sku=? AND shop=?').run(input.newShop, sku, shop)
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
