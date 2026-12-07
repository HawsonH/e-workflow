import { describe, expect, it } from 'vitest'
import { formatRowsValue, parseRowsValue } from '../apps/web/src/pages/rowsValue'

describe('parseRowsValue', () => {
  it('treats an empty value as all rows', () => {
    expect(parseRowsValue(undefined)).toBe('all')
    expect(parseRowsValue('')).toBe('all')
    expect(parseRowsValue('   ')).toBe('all')
  })

  it('treats the literal "all" as all rows', () => {
    expect(parseRowsValue('all')).toBe('all')
  })

  it('reads a valid row-number array', () => {
    expect(parseRowsValue('[2,5,9]')).toEqual([2, 5, 9])
  })

  it('sorts and de-duplicates the rows', () => {
    expect(parseRowsValue('[9,2,5,2,9]')).toEqual([2, 5, 9])
  })

  it('falls back to all rows on invalid JSON', () => {
    expect(parseRowsValue('not json')).toBe('all')
  })

  it('falls back to all rows on a non-array or non-positive-integer array', () => {
    expect(parseRowsValue('{"a":1}')).toBe('all')
    expect(parseRowsValue('[0,1]')).toBe('all')
    expect(parseRowsValue('[1.5]')).toBe('all')
    expect(parseRowsValue('["2","3"]')).toBe('all')
  })

  it('keeps an empty array as an empty selection, not all rows', () => {
    expect(parseRowsValue('[]')).toEqual([])
  })
})

describe('formatRowsValue', () => {
  it('formats all rows as the literal "all"', () => {
    expect(formatRowsValue('all')).toBe('all')
  })

  it('formats rows as sorted, de-duplicated JSON', () => {
    expect(formatRowsValue([9, 2, 5, 2])).toBe('[2,5,9]')
  })

  it('formats an empty selection as "[]"', () => {
    expect(formatRowsValue([])).toBe('[]')
  })
})
