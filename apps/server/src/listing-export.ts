import { writeFileSync } from 'node:fs'
import * as XLSX from 'xlsx'
import { type Item, RunFiles } from './output'

/** Export only listings the ERP confirmed, joining the product details by SKU. */
export function exportListedProducts(files: RunFiles, listed: Item[], products: Item[]): number {
  const source = new Map(products.map((row) => [String(row.sku ?? ''), row]))
  const success = listed.filter((row) => row.status === '上架成功')
  const headings = ['SKU', '商品标题', '商品链接', '店铺', '上架状态', '上架售价（¥）', '划线价（¥）', '来源关键词或图片', 'Ozon 价格（₽）', '月销量', '评论数量', '跟卖人数', '上架时间', '筛选原因']
  const rows = success.map((row) => {
    const product = source.get(String(row.sku)) ?? {}
    return [String(row.sku ?? ''), product.title ?? '', product.url ?? '', row.shop ?? '', row.status, row.price ?? '', row.strikePrice ?? '', product.sourceRows ?? product.term ?? '', product.price ?? '', product.sales ?? '', product.reviews ?? '', product.sellerCount ?? '', product.listedAt ?? '', product.reasons ?? '']
  })
  const sheet = XLSX.utils.aoa_to_sheet([headings, ...rows])
  sheet['!cols'] = [15, 45, 60, 18, 15, 16, 16, 26, 16, 12, 12, 12, 16, 35].map((wch) => ({ wch }))
  for (let row = 0; row < rows.length; row++) {
    const url = rows[row][2]
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) sheet[`C${row + 2}`].l = { Target: url }
  }
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, sheet, '已上架商品')
  writeFileSync(files.artifactPath('downloads', '已上架商品.xlsx'), XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer)
  return rows.length
}
