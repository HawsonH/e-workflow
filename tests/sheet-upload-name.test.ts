import { describe, expect, it } from 'vitest'
import { sanitizedSheetName } from '../apps/web/src/pages/SheetPicker'

describe('spreadsheet upload filenames', () => {
  it('normalizes names rejected by the server or Windows', () => {
    expect(sanitizedSheetName('货盘..新版.xlsx')).toBe('货盘_新版.xlsx')
    expect(sanitizedSheetName('CON.xlsx')).toBe('_CON.xlsx')
    expect(sanitizedSheetName('~$表格.xlsx')).toBe('_$表格.xlsx')
    expect(sanitizedSheetName('a'.repeat(150) + '.xlsx').length).toBeLessThanOrEqual(120)
  })
})
