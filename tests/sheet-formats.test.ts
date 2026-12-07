import * as XLSX from 'xlsx'
import { describe, expect, it } from 'vitest'
import { openWorkbook } from '../apps/server/src/sheet-formats'
import { attrsOf } from '../apps/server/src/xlsx'

describe('spreadsheet formats', () => {
  it('reads CSV with a BOM, quoted separators, embedded newlines and blank rows', () => {
    const wb = openWorkbook('items.csv', Buffer.from('\ufeffname;price\n"a;b";2\n\n"x\ny";3'))
    expect(wb.rows('items')).toEqual([['name', 'price'], ['a;b', '2'], [''], ['x\ny', '3']])
  })
  it('reads an old Excel workbook', () => {
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['name', 'price'], ['test', 5]]), 'Items')
    const file = XLSX.write(wb, { type: 'buffer', bookType: 'xls' }) as Buffer
    expect(openWorkbook('items.xls', file).rows('Items')).toEqual([['name', 'price'], ['test', '5']])
  })
  it('rejects corrupted Excel files and accepts single-quoted XML attributes', () => {
    expect(() => openWorkbook('bad.xlsx', Buffer.from('invalid'))).toThrow()
    expect(attrsOf("name='A &amp; B' r:id=\"r1\"")).toEqual({ name: 'A & B', 'r:id': 'r1' })
  })
})
