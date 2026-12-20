import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as XLSX from 'xlsx'
import { expect, it } from 'vitest'
import { exportListedProducts } from '../apps/server/src/listing-export'
import { RunFiles } from '../apps/server/src/output'

it('exports only confirmed listings with their product information and link', () => {
  const root = mkdtempSync(join(tmpdir(), 'listing-export-'))
  try {
    const files = new RunFiles(root); files.init()
    expect(exportListedProducts(files, [{ sku: '123', status: '上架成功', shop: 'Hiiot', price: '20' }, { sku: '456', status: '未确认' }, { sku: '789', status: '演练未提交' }], [{ sku: '123', title: '测试商品', url: 'https://www.ozon.ru/product/item-123/', sales: 300 }])).toBe(1)
    const book = XLSX.read(readFileSync(files.artifactPath('downloads', '已上架商品.xlsx')), { type: 'buffer' })
    const sheet = book.Sheets['已上架商品']
    expect(XLSX.utils.sheet_to_json(sheet)).toMatchObject([{ SKU: '123', 商品标题: '测试商品', 商品链接: 'https://www.ozon.ru/product/item-123/', 店铺: 'Hiiot', 月销量: 300 }])
    expect(sheet.C2.l?.Target).toBe('https://www.ozon.ru/product/item-123/')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
