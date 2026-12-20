import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Store } from '../apps/server/src/db'
import { RunFiles } from '../apps/server/src/output'
import { createPaths, ensureDirs } from '../apps/server/src/paths'
import { SkuDatabase } from '../apps/server/src/sku-db'
import { runSkuCheck, runSkuRecord } from '../apps/server/src/sku-runner'
import { readReview, submitReview } from '../apps/server/src/ozon-runner'
import { parseTask } from '../apps/server/src/schema'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

describe('SKU database', () => {
  it('automatically approves duplicate SKU checks when selected', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sku-')); roots.push(root)
    const paths = createPaths(root); ensureDirs(paths)
    const store = new Store(paths.db); const db = new SkuDatabase(store)
    try {
      db.record('old', [{ sku: '123', shop: 'old', status: '已上架' }])
      const source = new RunFiles(join(paths.runs, 'source')); source.init(); source.appendItem({ sku: '123' })
      const parsed = parseTask('name: check\nskuCheck: { source: source, shop: target, reviewMode: 自动审核 }')
      if (!parsed.ok) throw new Error(parsed.errors.join(','))
      const files = new RunFiles(join(paths.runs, 'check'))
      expect((await runSkuCheck(parsed.task, { files, paths, db, signal: new AbortController().signal })).items).toBe(1)
      expect(readReview(files)).toMatchObject({ status: 'done', candidates: [{ sku: '123', decision: 'approved' }] })
    } finally { store.close() }
  })
  it('claims and records each price stage independently per shop', () => {
    const root = mkdtempSync(join(tmpdir(), 'sku-')); roots.push(root)
    const paths = createPaths(root); ensureDirs(paths)
    const store = new Store(paths.db); const db = new SkuDatabase(store)
    try {
      expect(db.claimStage('123', 'A', 'initial', 'run1', { title: '产品' })).toBe(true)
      expect(db.claimStage('123', 'A', 'initial', 'run2')).toBe(false)
      expect(db.list('123', '')[0]).toMatchObject({ initial_stage: 'pending' })
      db.completeStage('123', 'A', 'initial', 'run1', { newMax: 10 })
      expect(db.stage('123', 'A', 'initial')).toBe('done')
      expect(db.claimStage('123', 'A', 'initial', 'run2')).toBe(false)
      expect(db.claimStage('123', 'B', 'initial', 'run2')).toBe(true)
      expect(db.claimStage('123', 'A', 'order', 'run3')).toBe(true)
      db.releaseStage('123', 'A', 'order', 'run3')
      expect(db.stage('123', 'A', 'order')).toBeNull()
      expect(db.history('123', 'A')).toHaveLength(1)
    } finally { store.close() }
  })
  it('imports only confirmed listings, preserves tombstones and saves edit history', () => {
    const root = mkdtempSync(join(tmpdir(), 'sku-')); roots.push(root)
    const paths = createPaths(root); ensureDirs(paths)
    const store = new Store(paths.db); const db = new SkuDatabase(store)
    try {
      const source = new RunFiles(join(paths.runs, 'listing')); source.init()
      source.appendItem({ sku: '123', shop: 'A', status: '上架成功', price: '10', _key: 'erp:123', _scrapedAt: '2026-01-01T00:00:00Z' })
      source.appendItem({ sku: '456', shop: 'A', status: '未确认', _key: 'erp:456' })
      expect(db.importHistory(paths)).toBe(1)
      expect(db.importHistory(paths)).toBe(0)
      expect(db.find('123')).toHaveLength(1)
      expect(db.find('456')).toHaveLength(0)
      expect(db.update('123', 'A', { newShop: 'A', title: '商品', url: '', price: '11', strikePrice: '' })).toBe(true)
      expect(db.list('商品', '')).toHaveLength(1)
      expect(db.remove('123', 'A')).toBe(true)
      expect(db.importHistory(paths)).toBe(0)
      expect(db.find('123')).toHaveLength(0)
    } finally { store.close() }
  })

  it('asks about duplicates across shops and records only approved confirmed results', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sku-')); roots.push(root)
    const paths = createPaths(root); ensureDirs(paths)
    const store = new Store(paths.db); const db = new SkuDatabase(store)
    try {
      db.record('old', [{ sku: '123', shop: 'old shop', status: '已上架' }])
      const source = new RunFiles(join(paths.runs, 'source')); source.init()
      source.appendItem({ sku: '123', title: 'old', url: 'https://example.com' }); source.appendItem({ sku: '456', title: 'new' })
      const parsed = parseTask('name: check\nskuCheck: { source: source, shop: new-shop }')
      if (!parsed.ok) throw new Error(parsed.errors.join(','))
      const checked = new RunFiles(join(paths.runs, 'check'))
      const promise = runSkuCheck(parsed.task, { files: checked, paths, db, signal: new AbortController().signal })
      expect(readReview(checked)?.candidates[0].reasons[0]).toContain('old shop')
      submitReview(checked, { '123': 'skipped' })
      expect((await promise).items).toBe(1)
      expect(checked.readItems().map((r) => r.sku)).toEqual(['456'])
      const listing = new RunFiles(join(paths.runs, 'listing')); listing.init()
      listing.appendItem({ sku: '456', shop: 'new-shop', status: '上架成功', price: '20' })
      listing.appendItem({ sku: '789', shop: 'new-shop', status: '上架失败' })
      const record = parseTask('name: record\nskuRecord: { listing: listing, source: check }')
      if (!record.ok) throw new Error(record.errors.join(','))
      await runSkuRecord(record.task, { files: new RunFiles(join(paths.runs, 'record')), paths, db, signal: new AbortController().signal })
      expect(db.list('456', '')[0]).toMatchObject({ title: 'new', price: '20' })
      expect(db.find('789')).toHaveLength(0)
    } finally { store.close() }
  })

  it('clears the local cache without importing runs that existed before the reset', () => {
    const root = mkdtempSync(join(tmpdir(), 'sku-')); roots.push(root)
    const paths = createPaths(root); ensureDirs(paths)
    const store = new Store(paths.db); const db = new SkuDatabase(store)
    try {
      const source = new RunFiles(join(paths.runs, 'listing')); source.init()
      source.appendItem({ sku: '123', shop: 'A', status: '上架成功', _key: 'erp:123' })
      expect(db.importHistory(paths)).toBe(1)
      expect(db.clear()).toMatchObject({ products: 1, listings: 1, events: 1 })
      expect(db.list('', '')).toHaveLength(0)
      expect(db.importHistory(paths)).toBe(0)
    } finally { store.close() }
  })
})
